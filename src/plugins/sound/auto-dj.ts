/**
 * Auto DJ (the sound): while it's on, songs are mixed by the crossfade
 * plugin (best parts, best-matching next song, its transitions), and here:
 * - the low and high end are balanced per song: the music is measured as
 *   it plays, and a song light on bass (or dull, or harsh) is corrected
 *   towards a typical club mix;
 * - now and then, going into a new phrase, a DJ move (filters, a bass cut,
 *   echo, reverb, a gate, a flanger, a noise riser, a beat of silence) or a combo of several, shaped by the
 *   music: a big change at the phrase start gets a longer, deeper build, a
 *   punchy return and the big combos; a small one a short, light move that
 *   eases back.
 * It sits on the master bus before the sound panel's own sound, and ends
 * in a limiter (its boosts never clip).
 */
import { t } from '@/i18n';
import {
  clockTime,
  getDjFeatures,
  logAutoDj,
} from '@/plugins/utils/renderer/dj-registry';
import {
  masterInput,
  onMasterBus,
  setMasterInsert,
} from '@/plugins/utils/renderer/master-bus';
import { BLOCK_SECONDS, loudnessCache } from '@/plugins/waveform-seekbar/loudness';
import {
  BAR,
  FPS,
  marksBetween,
  PHRASE,
  type Tempo,
  tempoCache,
} from '@/plugins/waveform-seekbar/tempo';

import { AUTO_DJ_MOVES, type Move, type SoundSettings } from './settings';

import type { TransitionStyle } from '@/plugins/seamless-crossfade/settings';
import type { MusicPlayer } from '@/types/music-player';

export type { Move } from './settings';

const BASS_HZ = 100;
const TREBLE_HZ = 8000;
/** The bass cut move: everything under this goes. */
const KILL_HZ = 250;
/** Gentle: little resonance, so sweeps stay smooth. */
const FILTER_Q = 0.9;
/** (A little lower: with a slower attack, peaks get a moment past it.) */
const LIMIT_THRESHOLD = -2;
const LIMIT_RATIO = 20;
const LIMIT_KNEE = 3;
const LIMIT_ATTACK = 0.008;
const LIMIT_RELEASE = 0.25;

/**
 * Measured bands (Hz), and where a typical club mix has them (dB per
 * octave, against the mids).
 */
const LOW: [number, number] = [40, 160];
const MID: [number, number] = [250, 2000];
const HIGH: [number, number] = [4000, 14_000];
const TARGET_LOW = 5;
const TARGET_HIGH = -9;
/**
 * Most it boosts / cuts, in dB (the bass boost counts what the sound
 * panel's heard side already adds to the lows).
 */
const MAX_BASS_BOOST = 5;
const MAX_TREBLE_BOOST = 4;
const MAX_CUT = 6;
/** Only this share of the gap to the target is made up (never overdone). */
const CORRECTION = 0.7;
/**
 * The song's energy is averaged over about this long (s), so its loud parts
 * count most; passages this much (dB) under its loud level (breakdowns,
 * intros) aren't measured at all.
 */
const MEASURE_SECONDS = 15;
const GATE = 10;
/** How fast (dB/s) the loud level remembered falls back. */
const LOUD_DECAY = 0.5;
/** Seconds of music measured before it corrects anything. */
const MIN_MEASURED = 6;
const EQ_GLIDE = 3;
/** Quieter than this (dB) is silence: not measured. */
const SILENCE = -75;
/** Measured this long (s) on a song, its correction is logged. */
const SETTLED = 12;

const TICK = 500;
/** No move this soon (s) into a song's part, or this close to its end. */
const MOVE_AFTER_START = 20;
const MOVE_BEFORE_END = 12;
/** Played time drifting this far (s) from the plan: the move is called off. */
const DRIFT = 0.4;
/** How long (s) the sound takes back to neutral when it is. */
const RELEASE = 0.6;
/** Fading the whole thing out when turned off. */
const ENGAGE = 1;

/** The reverb: a made-up room this long (s). */
const REVERB_SECONDS = 2.8;

/** What a move's layers do. */
export type Effect =
  | 'highPass'
  | 'lowPass'
  | 'kill'
  | 'boost'
  | 'echo'
  | 'reverb'
  | 'flanger'
  | 'riser'
  | 'steam'
  | 'gate'
  | 'mute';

/**
 * One layer of a move: what it does, how far (light to deep: Hz for the
 * filters, dB for the bass cut / boost, a level for the sends, the gate's
 * floor), over which beats before the phrase start (`span`: its last beats
 * only, `stopBefore`: it's done this many beats early) and how long it
 * rings on after (beats).
 */
interface Layer {
  effect: Effect;
  light: number;
  deep: number;
  span?: number;
  stopBefore?: number;
  ring?: number;
  /** The bass cut: fading out over the whole build (not its first beat). */
  slow?: boolean;
  /**
   * The bass boost: `light` / `deep` are the total lift wanted (counting the
   * auto EQ's and the sound panel's), not added on top.
   */
  total?: boolean;
  /** Beats it takes back after the phrase start (default: the move's). */
  back?: number;
  /**
   * The gate: pumping (each step dips smoothly and swells back, sneaking in
   * over its first stretch) instead of chopping on and off.
   */
  soft?: boolean;
}

/**
 * Where the music goes at a phrase start: into a bigger part (a chorus, a
 * drop), a calmer one (a breakdown, a verse), or more of the same.
 */
export type Direction = 'up' | 'down' | 'same';

/**
 * Each move: its layers, the builds it may take into the phrase start
 * (beats), how long it takes back after it (beats: punchy on a big change,
 * smooth on a small one), how often it's picked, the phrase starts it fits,
 * and whether it's only for a big rise (a build to nothing sounds wrong).
 */
interface Recipe {
  layers: Layer[];
  builds: number[];
  punchy: number;
  smooth: number;
  weight: number;
  fits: Direction[];
  big?: boolean;
}

const single = (
  layer: Layer,
  rest: Omit<Recipe, 'layers'>,
): Recipe => ({ layers: [layer], ...rest });

const RECIPES: Record<Move, Recipe> = {
  'low-pass-dip': single(
    { effect: 'lowPass', light: 1400, deep: 450 },
    { builds: [4, 8, 8, 16], punchy: 2, smooth: 8, weight: 2, fits: ['same', 'down'] },
  ),
  // The top closes slowly while the bass lifts a little (the kick comes
  // through the muffle).
  'low-pass-sweep': {
    layers: [
      { effect: 'lowPass', light: 900, deep: 250 },
      { effect: 'boost', light: 2, deep: 3 },
    ],
    builds: [8, 16, 16, 32],
    punchy: 4,
    smooth: 16,
    weight: 2,
    fits: ['down'],
  },
  'high-pass-build': single(
    { effect: 'highPass', light: 300, deep: 1100 },
    { builds: [8, 16, 16, 32], punchy: 0.5, smooth: 8, weight: 1, fits: ['up'] },
  ),
  'bass-cut': single(
    { effect: 'kill', light: -14, deep: -28 },
    { builds: [2, 4, 4, 8], punchy: 0.1, smooth: 2, weight: 1, fits: ['up'] },
  ),
  'echo-throw': single(
    { effect: 'echo', light: 0.45, deep: 0.85, ring: 8 },
    { builds: [1, 2, 2, 4], punchy: 0.1, smooth: 1, weight: 1, fits: ['same', 'down'] },
  ),
  // The room is normalized (quiet): the music is sent in well over unity.
  'reverb-wash': single(
    { effect: 'reverb', light: 0.9, deep: 2.2, ring: 4 },
    { builds: [4, 8, 8, 16], punchy: 0.1, smooth: 2, weight: 1, fits: ['down'] },
  ),
  'trance-gate': single(
    { effect: 'gate', light: 0.45, deep: 0.05 },
    { builds: [4, 8, 8, 16], punchy: 0.1, smooth: 0.5, weight: 1, fits: ['up'] },
  ),
  'flanger': single(
    { effect: 'flanger', light: 0.35, deep: 0.7 },
    { builds: [8, 16, 16, 32], punchy: 2, smooth: 8, weight: 1, fits: ['same'] },
  ),
  // Noise rising, the bass pumped up hard under it; the drop hits with it,
  // and it eases back over 2 bars.
  'noise-riser': {
    layers: [
      { effect: 'riser', light: 0.05, deep: 0.12 },
      { effect: 'boost', light: 7, deep: 8, total: true, back: 8 },
    ],
    builds: [8, 16, 16, 32],
    punchy: 0.1,
    smooth: 0.25,
    weight: 1,
    fits: ['up'],
  },
  // The pressure builds: the bass drains away and the top closes a little
  // while a hiss of steam (and a quiet riser) rises, then the drop slams
  // back in, bass and all.
  'big-build': {
    layers: [
      { effect: 'kill', light: -12, deep: -24, slow: true },
      { effect: 'steam', light: 0.12, deep: 0.22 },
      { effect: 'lowPass', light: 5000, deep: 2500 },
      { effect: 'riser', light: 0.025, deep: 0.05 },
    ],
    builds: [8, 16, 16, 32],
    punchy: 0.25,
    smooth: 2,
    weight: 2,
    fits: ['up'],
    big: true,
  },
  // Into something calmer: the filter closes, one last echo rings out.
  'breakdown': {
    layers: [
      { effect: 'lowPass', light: 900, deep: 300 },
      { effect: 'echo', light: 0.5, deep: 0.85, span: 1, ring: 8 },
    ],
    builds: [4, 8, 8, 16],
    punchy: 2,
    smooth: 8,
    weight: 2,
    fits: ['down'],
  },
  'gate-build': {
    layers: [
      { effect: 'highPass', light: 250, deep: 800 },
      { effect: 'gate', light: 0.4, deep: 0.15, span: 8, soft: true },
    ],
    builds: [8, 16, 16],
    punchy: 0.5,
    smooth: 4,
    weight: 1,
    fits: ['up'],
  },
  // An echo thrown, the music gone for its last beat (the echoes ring on
  // alone), then back in.
  'echo-freeze': {
    layers: [
      { effect: 'echo', light: 0.55, deep: 0.85, ring: 8 },
      { effect: 'mute', light: 0, deep: 0, span: 1 },
    ],
    builds: [1, 2, 2],
    punchy: 0.1,
    smooth: 0.5,
    weight: 1,
    fits: ['up'],
    big: true,
  },
};

/** What a move's layers do (for the view). */
export const moveLayers = (move: Move) =>
  RECIPES[move].layers.map((layer) => layer.effect);

/** Gliding effects: where each rests (filters open, no cut, no send). */
type Glided =
  | 'highPass'
  | 'lowPass'
  | 'kill'
  | 'boost'
  | 'echo'
  | 'reverb'
  | 'flanger';
const REST: Record<Glided, number> = {
  highPass: 30,
  lowPass: 20_000,
  kill: 0,
  boost: 0,
  echo: 0,
  reverb: 0,
  flanger: 0,
};
const GLIDED = new Set<Effect>(Object.keys(REST) as Glided[]);
/**
 * The moves' bass boost: how much louder the bass gets than the rest
 * (dB; never more than this in all). Only part of it lifts the bass (a
 * shelf under BOOST_HZ), the rest takes everything above TILT_HZ down, so
 * the bass stands out without its peaks growing much (big bass peaks are
 * what make the limiter crunch).
 */
const BOOST_HZ = 110;
const TILT_HZ = 250;
const MAX_LIFT = 8;
/** The share of the boost that lifts the bass (the rest lowers the rest). */
const BOOST_LIFTS = 0.4;
const LOG_EFFECTS = new Set<Effect>(['highPass', 'lowPass']);
/** The noise riser's band: from, and up to (light, deep). */
const RISER_FROM = 400;
const RISER_TO: [number, number] = [5000, 10_000];
/**
 * Steam: bright white noise (a high-pass on it, rising from / up to, Hz),
 * like a pressure valve hissing harder.
 */
const STEAM_FROM = 1500;
const STEAM_TO: [number, number] = [4000, 7000];
/** The flanger's delay (s): around this, swept this far. */
const FLANGER_DELAY = 0.004;
const FLANGER_SWEEP = 0.003;
/**
 * The shortest gate chop (s): faster than this flutters
 * (sounds like a glitch, not a rhythm). Fast songs chop in longer notes.
 */
const MIN_CHOP = 0.14;

/** The longest note (beats: 1, 1/2, 1/4) still this long or longer. */
const chopBeats = (beat: number, smallest = 0.25, shortest = MIN_CHOP) => {
  let note = 1;
  while (note / 2 >= smallest && (note / 2) * beat >= shortest) note /= 2;
  return note;
};
/** Pumping is smooth: it can go this fast (s) without fluttering. */
const MIN_PUMP = 0.085;

/**
 * A pumping gate's step (s) at `time` into it (`seconds` long): every beat,
 * then every half beat, then every quarter (as fast as the tempo allows),
 * each stage starting on a whole beat; the first takes about half of it.
 */
const pumpStep = (beat: number, seconds: number) => {
  const finest = chopBeats(beat, 0.25, MIN_PUMP);
  const notes: number[] = [];
  for (let note = 1; note >= finest; note /= 2) notes.push(note);
  const beats = Math.round(seconds / beat);
  const shares = notes.length === 1 ? [1] : notes.length === 2 ? [0.6, 1] : [0.5, 0.8, 1];
  const ends = shares.map((share) => Math.round(share * beats) * beat);
  return (time: number) => {
    const stage = ends.findIndex((end) => time < end - 1e-6);
    const index = stage === -1 ? notes.length - 1 : stage;
    return { step: notes[index] * beat, from: index ? ends[index - 1] : 0 };
  };
};

/**
 * How far behind the audio being processed the speakers are (s). The
 * player's time is what's heard (Chromium counts this delay in), so a move
 * timed by it is scheduled this much earlier on the audio clock (about
 * 0.2 s with Bluetooth headphones).
 */
const heardDelay = (context: BaseAudioContext) => {
  const audio = context as Partial<AudioContext>;
  return (audio.baseLatency ?? 0) + (audio.outputLatency ?? 0);
};

/** How a move goes this time, worked out from the music. */
export interface MovePlan {
  move: Move;
  /** Beats: building, and coming back. */
  build: number;
  back: number;
  /** 0 (light) to 1 (deep). */
  depth: number;
  /** How big the change at the phrase start is (0 to 1). */
  impact: number;
  direction: Direction;
}

/** What the sound side is doing, for the Auto DJ view. */
export interface AutoDjSoundStatus {
  on: boolean;
  eq: boolean;
  /** The low / high end correction now, in dB. */
  bass: number;
  treble: number;
  /** Measured, against the mids (dB per octave), and the targets. */
  lowVsMid?: number;
  highVsMid?: number;
  targetLow: number;
  targetHigh: number;
  /** The move coming up or under way (song seconds), and how it goes. */
  move?: MovePlan & { from: number; at: number; end: number };
  /** A move asked for, waiting for its phrase. */
  cued?: Move;
  /** Where the playing song is in its phrase. */
  phrase?: {
    bpm: number;
    /** Song time the phrase started (if clear), and the beat in it (0–31). */
    start?: number;
    beat?: number;
    beatLength: number;
    /** No clear phrases: every 8 bars from clear bar starts. */
    guessed?: boolean;
  };
}

const logKey = (name: string) => `plugins.sound.auto-dj.log.${name}`;
export const moveName = (move: Move) =>
  t(`plugins.sound.auto-dj.moves.${move}`);

/** Beats as words: "2 bars", "1 beat", "instantly". */
export const beatsText = (beats: number) => {
  const unit = (name: string, count: number) =>
    t(`plugins.sound.auto-dj.units.${count === 1 ? name : `${name}s`}`, {
      count: String(Number.isInteger(count) ? count : count.toFixed(1)),
    });
  if (beats >= 4 && beats % 4 === 0) return unit('bar', beats / 4);
  if (beats >= 0.5) return unit('beat', Math.round(beats * 2) / 2);
  return t('plugins.sound.auto-dj.units.instant');
};

export const directionText = (direction: Direction) =>
  t(`plugins.sound.auto-dj.directions.${direction}`);

export const effectName = (effect: Effect) =>
  t(`plugins.sound.auto-dj.effects.${effect}`);

export const depthText = (depth: number) =>
  t(
    `plugins.sound.auto-dj.depth.${
      depth < 0.34 ? 'light' : depth < 0.67 ? 'medium' : 'deep'
    }`,
  );

/** Slow at both ends. */
const ease = (share: number) => 0.5 - (0.5 * Math.cos(Math.PI * share));
const CURVE_POINTS = 96;

/**
 * Glide `param` from `from` to `to`, easing in and out (on a log scale for
 * frequencies, so it sounds even).
 */
const glide = (
  param: AudioParam,
  from: number,
  to: number,
  start: number,
  seconds: number,
  log: boolean,
) => {
  const values = new Float32Array(CURVE_POINTS);
  for (let i = 0; i < CURVE_POINTS; i++) {
    const share = ease(i / (CURVE_POINTS - 1));
    values[i] = log
      ? from * ((to / from) ** share)
      : from + ((to - from) * share);
  }
  param.setValueCurveAtTime(values, start, Math.max(0.02, seconds));
};

interface Nodes {
  context: BaseAudioContext;
  analyser: AnalyserNode;
  input: GainNode;
  bass: BiquadFilterNode;
  treble: BiquadFilterNode;
  kill: BiquadFilterNode;
  boost: BiquadFilterNode;
  /** With the boost: everything above the bass, taken down. */
  tilt: BiquadFilterNode;
  highPass: BiquadFilterNode;
  lowPass: BiquadFilterNode;
  echoSend: GainNode;
  echoDelay: DelayNode;
  echoFeedback: GainNode;
  reverbSend: GainNode;
  flangerWet: GainNode;
  flangerLfo: OscillatorNode;
  riserGain: GainNode;
  riserFilter: BiquadFilterNode;
  steamGain: GainNode;
  steamFilter: BiquadFilterNode;
  gate: GainNode;
  mute: GainNode;
  output: GainNode;
}

interface Planned extends MovePlan {
  videoId: string;
  /** Song times: it starts building, the phrase start, it's over. */
  from: number;
  at: number;
  end: number;
  /** Song time and audio clock when it was planned (to spot a seek). */
  songTime: number;
  clock: number;
  rate: number;
  /** A move into a transition: timed on the audio clock. */
  mix?: MixTiming;
}

interface MixTiming {
  /** Audio clock: it starts building, the takeover, it's over. */
  from: number;
  drop: number;
  end: number;
  /** The transition it's in, once under way (`performance.now()`). */
  startedAt?: number;
}

const fromDb = (db: number) => 10 ** (db / 10);
const toDb = (power: number) => 10 * Math.log10(Math.max(power, 1e-20));
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const between = (from: number, to: number, share: number, log: boolean) =>
  log ? from * ((to / from) ** share) : from + ((to - from) * share);

/**
 * Stop where it is now (cancelling any glide, even one under way), to go
 * on from there.
 */
const hold = (param: AudioParam, now: number) => {
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(now);
    return;
  }
  const value = param.value;
  param.cancelScheduledValues(now);
  param.setValueAtTime(value, now);
};

/** Index of the first beat at or after `time`. */
const beatIndex = (beats: Float32Array, time: number) => {
  let low = 0;
  let high = beats.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (beats[middle] < time) low = middle + 1;
    else high = middle;
  }
  return low;
};

const averageOf = (values: Float32Array, from: number, to: number) => {
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, from); i < Math.min(values.length, to); i++) {
    sum += values[i];
    count++;
  }
  return count ? sum / count : 0;
};

/** A song's average section change (to compare one phrase start with). */
const sectionMeans = new WeakMap<Tempo, number>();
const sectionMean = (tempo: Tempo) => {
  let mean = sectionMeans.get(tempo);
  if (mean === undefined) {
    mean = averageOf(tempo.sectionChange, 0, tempo.sectionChange.length);
    sectionMeans.set(tempo, mean);
  }
  return mean;
};

/** Beats compared on each side of a phrase start. */
const SIDE = 16;
/**
 * How much the energy must change (on a log scale: 1 is about twice the
 * kick / onsets, or 3 dB louder) to count as going up / down.
 */
const RISE = 0.3;

export interface PhraseRead {
  direction: Direction;
  /** How big the change is (0 to 1; at most 0.4 when it's the same). */
  impact: number;
  /** The energy change measured (log scale, + up). */
  energy: number;
}

const ratio = (after: number, before: number) =>
  Math.log2((after + 1e-6) / (before + 1e-6));

/**
 * Where the music goes at the phrase start at song time `at`: the 4 bars
 * after it against the 4 bars before (kick strength, how busy the beat is,
 * and loudness when known), and how much the sound changes there.
 */
const readPhrase = (
  tempo: Tempo,
  at: number,
  loudness?: Float32Array | null,
): PhraseRead => {
  const index = beatIndex(tempo.beats, at - 0.05);
  const change =
    (tempo.sectionChange[index] ?? 0) / (sectionMean(tempo) || 1e-9);
  const size = clamp((change - 0.8) / 1.6, 0, 1);
  if (index < SIDE / 2 || index + (SIDE / 2) > tempo.beats.length) {
    return { direction: 'same', impact: size * 0.4, energy: 0 };
  }
  const seconds = (SIDE * 60) / tempo.bpm;
  const terms = [
    ratio(
      averageOf(tempo.kick, index, index + SIDE),
      averageOf(tempo.kick, index - SIDE, index),
    ),
  ];
  const frame = (time: number) => Math.round(time * FPS);
  terms.push(
    ratio(
      averageOf(tempo.envelope, frame(at), frame(at + seconds)),
      averageOf(tempo.envelope, frame(at - seconds), frame(at)),
    ),
  );
  if (loudness) {
    const block = (time: number) => Math.floor(time / BLOCK_SECONDS);
    const before = averageOf(loudness, block(at - seconds), block(at));
    const after = averageOf(loudness, block(at), block(at + seconds));
    if (before > 0 && after > 0) terms.push((10 * Math.log10(after / before)) / 3);
  }
  const energy =
    terms.reduce((sum, term) => sum + clamp(term, -2, 2), 0) / terms.length;
  const direction: Direction =
    energy > RISE ? 'up' : energy < -RISE ? 'down' : 'same';
  const impact =
    direction === 'same'
      ? size * 0.4
      : clamp(((Math.abs(energy) - RISE) / 1.2) + (size * 0.4), 0, 1);
  return { direction, impact, energy };
};

/** A song's tempo (whichever of its versions' ids it's known under). */
const tempoFor = (videoId: string) =>
  getDjFeatures()?.tempoOf(videoId) ?? tempoCache.get(videoId) ?? undefined;

/**
 * Phrase starts between `from` and `to` (song seconds). Where the song's
 * phrases are unclear: clear bar starts, every 8 bars; failing those, every
 * 32 beats (`guessed`).
 */
const phraseStarts = (tempo: Tempo, from: number, to: number) => {
  const marks = marksBetween(tempo, from, to, PHRASE);
  if (marks.length) return { marks, guessed: false };
  const every8Bars = (mark: number) =>
    Math.floor(beatIndex(tempo.beats, mark - 0.01) / BAR) % (PHRASE / BAR) ===
    0;
  const bars = marksBetween(tempo, from, to, BAR).filter(every8Bars);
  if (bars.length) return { marks: bars, guessed: true };
  // Not even clear bars: the beat grid, every 32 beats.
  const beats = marksBetween(tempo, from, to, 1).filter(
    (mark) => beatIndex(tempo.beats, mark - 0.01) % PHRASE === 0,
  );
  return { marks: beats, guessed: true };
};

const jitter = (amount: number) => (Math.random() * 2 - 1) * amount;

/** How this move goes into this phrase start. */
const planMove = (move: Move, tempo: Tempo, read: PhraseRead): MovePlan => {
  const shape = RECIPES[move];
  const { impact, direction } = read;
  // Long builds drag in slow songs: their longest option is left out.
  const options = tempo.bpm < 100 ? shape.builds.slice(0, -1) : shape.builds;
  const index = Math.round(
    clamp((impact * (options.length - 1)) + jitter(0.7), 0, options.length - 1),
  );
  const depth = clamp(impact + jitter(0.2), 0, 1);
  // A move into a drop gives it back quickly (from the punchy half, never
  // stretched): a slow return cuts into the drop.
  const punch = clamp(impact + jitter(0.15), 0, 1);
  const raw = shape.big
    ? between(shape.smooth, shape.punchy, 0.5 + (punch / 2), true) *
      (1 - Math.abs(jitter(0.2)))
    : between(shape.smooth, shape.punchy, punch, true) * (1 + jitter(0.2));
  // Whole beats (quarter beats when it's that quick).
  const back = raw >= 1 ? Math.round(raw) : Math.max(0.1, Math.round(raw * 4) / 4);
  return { move, build: options[index], back, depth, impact, direction };
};

/**
 * Transition effects: planned this long (s) before the incoming song takes
 * over, at most.
 */
const MIX_AHEAD = 40;
/** Stopped this long (s) during a transition's effect: it's paused. */
const MIX_PAUSE = 0.8;

/**
 * The effects that suit each transition (by weight), and how often one is
 * done (times the moves' amount). Never one doing what the transition
 * already does (no echo on an echo out, no filter on a filter blend), and
 * nothing rhythmic where the takeover isn't on the beat:
 * - a clean beat-matched blend mostly stays clean: now and then the bass
 *   cut or a high-pass into the bass swap;
 * - a blend whose keys clash: washed in reverb, or an echo thrown, so the
 *   clash blurs;
 * - into a livelier song: a build (or a riser) that drops into it;
 * - into a calmer song: a reverb tail as the echoes ring out;
 * - a tape stop: an echo thrown as it brakes, or a gate into it.
 */
const MIX_MOVES: Partial<
  Record<TransitionStyle, { chance: number; moves: [Move, number][] }>
> = {
  'bass-swap': { chance: 0.35, moves: [['bass-cut', 2], ['high-pass-build', 1]] },
  'filter': { chance: 0.7, moves: [['reverb-wash', 2], ['echo-throw', 1]] },
  'filter-stop': { chance: 0.9, moves: [['big-build', 2], ['noise-riser', 2]] },
  'echo-out': { chance: 0.6, moves: [['reverb-wash', 1]] },
  'tape-stop': { chance: 0.6, moves: [['echo-throw', 1], ['trance-gate', 1]] },
};

/** The shortest build (beats) a transition effect is still worth doing. */
const MIX_SHORTEST: Record<Move, number> = {
  'low-pass-dip': 2,
  'low-pass-sweep': 4,
  'high-pass-build': 4,
  'bass-cut': 1,
  'echo-throw': 1,
  'reverb-wash': 2,
  'trance-gate': 4,
  'flanger': 4,
  'noise-riser': 4,
  'big-build': 8,
  'breakdown': 2,
  'gate-build': 8,
  'echo-freeze': 1,
};

/** How busy a song is: its average onset strength. */
const busyness = (tempo: Tempo) => {
  let sum = 0;
  for (const value of tempo.envelope) sum += value;
  return sum / Math.max(1, tempo.envelope.length);
};

/** Where the music goes from one song into the next (its energy). */
const mixRead = (from: Tempo, to?: Tempo): PhraseRead => {
  if (!to) return { direction: 'same', impact: 0.4, energy: 0 };
  const energy = Math.log2((busyness(to) + 1e-9) / (busyness(from) + 1e-9));
  const direction: Direction =
    energy > 0.2 ? 'up' : energy < -0.2 ? 'down' : 'same';
  return {
    direction,
    impact: clamp(0.35 + (Math.abs(energy) * 0.8), 0, 1),
    energy,
  };
};

export class AutoDjSound {
  private nodes?: Nodes;
  private unlisten?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private removeTimer?: ReturnType<typeof setTimeout>;
  private api?: MusicPlayer;
  private on = false;
  private spectrum?: Float32Array<ArrayBuffer>;
  /** Averaged band energy (per octave), once measured. */
  private low?: number;
  private mid?: number;
  private high?: number;
  /** The song's loud level (dB, mids), for the gate. */
  private loud = -Infinity;
  /** What the sound panel's heard side adds to the lows (dB, ≥ 0). */
  private userLows = 0;
  private planned?: Planned;
  /** The transition (its songs) whose effect was decided. */
  private mixPair?: string;
  /** The transition under way that was looked at. */
  private mixStarted?: number;
  /** When the music stopped while a transition's effect was on. */
  private mixPaused?: number;
  /** A move asked for, done at the next phrase it fits. */
  private cued?: Move;
  /** Song time before which no new move starts. */
  private quietUntil = 0;
  private lastVideo?: string;
  /** Seconds measured on the playing song (its correction logged once). */
  private measured = 0;
  private moves: Move[] = [...AUTO_DJ_MOVES];
  /** The last move done (not picked twice in a row, if it can help it). */
  private lastMove?: Move;
  private amount = 0.45;
  private eq = true;
  private queueOnly = false;
  private picksNext = true;
  /** The song-side options last given (sent again if they change). */
  private sentOptions?: string;

  start() {
    this.unlisten = onMasterBus((context) => {
      this.nodes = this.build(context);
      if (this.on) this.engage();
    });
  }

  stop() {
    this.set(false);
    this.unlisten?.();
    clearTimeout(this.removeTimer);
    setMasterInsert(undefined, 'auto-dj');
    if (this.nodes) {
      try {
        masterInput(this.nodes.context).disconnect(this.nodes.analyser);
      } catch {}
    }
    this.nodes = undefined;
  }

  /** Its options: the moves it may do, how often, and the auto EQ. */
  configure(settings: SoundSettings) {
    this.moves = settings.autoDjMoves;
    this.amount = settings.autoDjAmount;
    this.queueOnly = settings.autoDjQueueOnly;
    this.picksNext = settings.autoDjPicksNext;
    const eq = settings.autoDjEq;
    if (eq === this.eq) return;
    this.eq = eq;
    const nodes = this.nodes;
    if (!eq && nodes) {
      const now = nodes.context.currentTime;
      nodes.bass.gain.setTargetAtTime(0, now, EQ_GLIDE / 3);
      nodes.treble.gain.setTargetAtTime(0, now, EQ_GLIDE / 3);
    }
  }

  /**
   * How much the sound panel's heard side lifts the lows (dB): Auto DJ's
   * bass boost leaves room for it.
   */
  setUserLows(db: number) {
    this.userLows = Math.max(0, db);
  }

  setApi(api: MusicPlayer) {
    this.api = api;
  }

  /** Do this move at the next phrase it fits (again: never mind). */
  cue(move: Move) {
    this.cued = this.cued === move ? undefined : move;
  }

  /** Turn Auto DJ on / off (songs and sound). */
  set(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    if (on) {
      this.timer = setInterval(() => this.tick(), TICK);
      this.engage();
      this.tick();
    } else {
      clearInterval(this.timer);
      this.timer = undefined;
      this.cued = undefined;
      getDjFeatures()?.setAutoDj(false);
      this.disengage();
    }
  }

  private engage() {
    const nodes = this.nodes;
    if (!nodes) return;
    clearTimeout(this.removeTimer);
    // Neutral when it goes in, so nothing changes until it measures.
    setMasterInsert({ input: nodes.input, output: nodes.output }, 'auto-dj');
    this.low = this.mid = this.high = undefined;
    this.loud = -Infinity;
    this.measured = 0;
  }

  /** Everything back to neutral, then off the bus. */
  private disengage() {
    const nodes = this.nodes;
    this.planned = undefined;
    if (!nodes) return;
    const now = nodes.context.currentTime;
    for (const [param, value] of this.neutral(nodes, true)) {
      hold(param, now);
      param.setTargetAtTime(value, now, ENGAGE / 4);
    }
    clearTimeout(this.removeTimer);
    // After the echoes and reverb have rung out.
    this.removeTimer = setTimeout(() => {
      if (!this.on) setMasterInsert(undefined, 'auto-dj');
    }, (REVERB_SECONDS + ENGAGE) * 1000);
  }

  private neutral(nodes: Nodes, eq: boolean): [AudioParam, number][] {
    return [
      ...(eq
        ? ([
            [nodes.bass.gain, 0],
            [nodes.treble.gain, 0],
          ] as [AudioParam, number][])
        : []),
      [nodes.kill.gain, REST.kill],
      [nodes.boost.gain, REST.boost],
      [nodes.tilt.gain, 0],
      [nodes.highPass.frequency, REST.highPass],
      [nodes.lowPass.frequency, REST.lowPass],
      [nodes.echoSend.gain, REST.echo],
      [nodes.reverbSend.gain, REST.reverb],
      [nodes.flangerWet.gain, REST.flanger],
      [nodes.riserGain.gain, 0],
      [nodes.steamGain.gain, 0],
      [nodes.gate.gain, 1],
      [nodes.mute.gain, 1],
    ];
  }

  private tick() {
    if (!this.on) return;
    // The songs: the crossfade plugin (once it's up; again if restarted).
    const features = getDjFeatures();
    if (features && !features.autoDjRunning()) {
      features.setAutoDj(true);
      this.sentOptions = undefined;
    }
    const options = { queueOnly: this.queueOnly, picksNext: this.picksNext };
    if (features && JSON.stringify(options) !== this.sentOptions) {
      features.setAutoDjOptions(options);
      this.sentOptions = JSON.stringify(options);
    }
    const nodes = this.nodes;
    const api = this.api;
    if (!nodes || !api) return;
    const video = document.querySelector('video');
    const playing = !!video && !video.paused;
    if (playing) this.measure(nodes);
    this.watchMove(nodes, api, playing);
  }

  /** Measure the music, and glide the low / high end towards the target. */
  private measure(nodes: Nodes) {
    const { analyser, context } = nodes;
    const bins = analyser.frequencyBinCount;
    this.spectrum ??= new Float32Array(new ArrayBuffer(bins * 4));
    analyser.getFloatFrequencyData(this.spectrum);
    const spectrum = this.spectrum;
    const hzPerBin = context.sampleRate / 2 / bins;
    const band = ([from, to]: [number, number]) => {
      let power = 0;
      const first = Math.max(1, Math.round(from / hzPerBin));
      const last = Math.min(bins - 1, Math.round(to / hzPerBin));
      for (let i = first; i <= last; i++) power += fromDb(spectrum[i]);
      return toDb(power / Math.log2(to / from));
    };
    const mid = band(MID);
    if (mid < SILENCE) return;
    const step = TICK / 1000;
    this.loud = Math.max(mid, this.loud - (LOUD_DECAY * step));
    // A breakdown or a quiet intro says little about the song's balance.
    if (mid < this.loud - GATE) return;
    const share = step / MEASURE_SECONDS;
    const average = (old: number | undefined, value: number) =>
      old === undefined ? value : old + ((value - old) * share);
    // Energy, not dB: the loud moments weigh the most.
    this.low = average(this.low, fromDb(band(LOW)));
    this.mid = average(this.mid, fromDb(mid));
    this.high = average(this.high, fromDb(band(HIGH)));
    const before = this.measured;
    this.measured += step;
    if (this.measured < MIN_MEASURED || !this.eq) return;
    const lowVsMid = toDb(this.low) - toDb(this.mid);
    const highVsMid = toDb(this.high) - toDb(this.mid);
    const bass = clamp(
      CORRECTION * (TARGET_LOW - lowVsMid),
      -MAX_CUT,
      Math.max(0, MAX_BASS_BOOST - this.userLows),
    );
    const treble = clamp(
      CORRECTION * (TARGET_HIGH - highVsMid),
      -MAX_CUT,
      MAX_TREBLE_BOOST,
    );
    const now = context.currentTime;
    nodes.bass.gain.setTargetAtTime(bass, now, EQ_GLIDE);
    nodes.treble.gain.setTargetAtTime(treble, now, EQ_GLIDE);
    if (before < SETTLED && this.measured >= SETTLED) {
      const db = (value: number) =>
        `${value >= 0 ? '+' : ''}${value.toFixed(1)} dB`;
      logAutoDj(
        t(logKey('balance'), {
          title: this.api?.getVideoData()?.title ?? '',
          bass: db(bass),
          treble: db(treble),
        }),
      );
    }
  }

  /** What it's doing now, for the Auto DJ view. */
  status(): AutoDjSoundStatus {
    const nodes = this.nodes;
    const planned = this.planned;
    return {
      on: this.on,
      eq: this.eq,
      bass: nodes?.bass.gain.value ?? 0,
      treble: nodes?.treble.gain.value ?? 0,
      lowVsMid:
        this.low !== undefined && this.mid !== undefined
          ? toDb(this.low) - toDb(this.mid)
          : undefined,
      highVsMid:
        this.high !== undefined && this.mid !== undefined
          ? toDb(this.high) - toDb(this.mid)
          : undefined,
      targetLow: TARGET_LOW,
      targetHigh: TARGET_HIGH,
      move: planned
        ? {
            move: planned.move,
            build: planned.build,
            back: planned.back,
            depth: planned.depth,
            impact: planned.impact,
            direction: planned.direction,
            ...this.moveTimes(planned),
          }
        : undefined,
      cued: this.cued,
      phrase: this.phrase(),
    };
  }

  /**
   * A move's song times. A transition's: on the song playing now (the
   * incoming one, once it's under way).
   */
  private moveTimes(planned: Planned) {
    const { mix } = planned;
    const nodes = this.nodes;
    if (!mix || !nodes || !this.api) {
      return { from: planned.from, at: planned.at, end: planned.end };
    }
    const now = nodes.context.currentTime;
    const time = this.api.getCurrentTime();
    const rate = document.querySelector('video')?.playbackRate || 1;
    const song = (clock: number) => time + ((clock - now) * rate);
    return { from: song(mix.from), at: song(mix.drop), end: song(mix.end) };
  }

  /** Where the playing song is in its phrase (its tempo, if known). */
  private phrase(): AutoDjSoundStatus['phrase'] {
    const api = this.api;
    const videoId = api?.getVideoData()?.video_id;
    const tempo = videoId ? tempoFor(videoId) : undefined;
    if (!api || !tempo) return undefined;
    const time = api.getCurrentTime();
    const beatLength = 60 / tempo.bpm;
    const { marks, guessed } = phraseStarts(
      tempo,
      time - (PHRASE * beatLength) - 1,
      time + 0.02,
    );
    const start = marks.at(-1);
    if (start === undefined) return { bpm: tempo.bpm, beatLength };
    const beat =
      beatIndex(tempo.beats, time + 0.02) - beatIndex(tempo.beats, start) - 1;
    return {
      bpm: tempo.bpm,
      start,
      beat: clamp(beat, 0, PHRASE - 1),
      beatLength,
      guessed,
    };
  }

  /** The music as it comes in (before any EQ), for a spectrum. */
  get analyser() {
    return this.nodes?.analyser;
  }

  /**
   * What Auto DJ does to the sound now, in dB, at these frequencies (its
   * EQ and the moves' filters together).
   */
  response(frequencies: Float32Array<ArrayBuffer>) {
    const nodes = this.nodes;
    const total = new Float32Array(frequencies.length);
    if (!nodes || !this.on) return total;
    const magnitude = new Float32Array(frequencies.length);
    const phase = new Float32Array(frequencies.length);
    for (const node of [
      nodes.bass,
      nodes.treble,
      nodes.kill,
      nodes.boost,
      nodes.tilt,
      nodes.highPass,
      nodes.lowPass,
    ]) {
      node.getFrequencyResponse(frequencies, magnitude, phase);
      for (let i = 0; i < total.length; i++) {
        total[i] += 20 * Math.log10(Math.max(magnitude[i], 1e-6));
      }
    }
    return total;
  }

  /**
   * How much of each added sound is in now (0 to 1), for the view: echo,
   * reverb, flanger, riser.
   */
  sends(): Partial<Record<Effect, number>> {
    const nodes = this.nodes;
    if (!nodes) return {};
    return {
      echo: nodes.echoSend.gain.value,
      // Sent in at up to about 2.2: shown on the same scale.
      reverb: Math.min(1, nodes.reverbSend.gain.value / 2.2),
      flanger: nodes.flangerWet.gain.value,
      // Its loudest is about 0.12: shown on the same scale as the others.
      riser: Math.min(1, nodes.riserGain.gain.value * 8),
      steam: Math.min(1, nodes.steamGain.gain.value * 4.5),
    };
  }

  /**
   * A move it may do into this phrase start: one that fits where the music
   * goes there, picked by weight (a move for big rises rarely on a smaller
   * one, the last move done less often); a cued one first.
   */
  private pickMove(read: PhraseRead): Move | undefined {
    if (this.cued) return this.cued;
    const moves = this.moves.filter((move) =>
      RECIPES[move].fits.includes(read.direction),
    );
    const weight = (move: Move) => {
      const recipe = RECIPES[move];
      return (
        recipe.weight *
        (recipe.big && read.impact < 0.5 ? 0.15 : 1) *
        (move === this.lastMove ? 0.25 : 1)
      );
    };
    const total = moves.reduce((sum, move) => sum + weight(move), 0);
    let roll = Math.random() * total;
    for (const move of moves) {
      roll -= weight(move);
      if (roll < 0) return move;
    }
    return undefined;
  }

  /** Plan a move into the next phrase, or call off one gone wrong. */
  private watchMove(nodes: Nodes, api: MusicPlayer, playing: boolean) {
    const videoId = api.getVideoData()?.video_id;
    const time = api.getCurrentTime();
    if (videoId !== this.lastVideo) {
      // A new song: re-measure it from scratch, and let it settle first.
      this.lastVideo = videoId;
      this.low = this.mid = this.high = undefined;
      this.loud = -Infinity;
      this.measured = 0;
      this.quietUntil = 0;
    }
    const planned = this.planned;
    if (planned?.mix) {
      this.watchMix(nodes, planned, planned.mix, videoId, time, playing);
      return;
    }
    if (planned) {
      const done = planned.videoId === videoId && time > planned.end;
      const expected =
        planned.songTime +
        ((nodes.context.currentTime - planned.clock) * planned.rate);
      const drifted =
        !playing ||
        planned.videoId !== videoId ||
        Math.abs(time - expected) > DRIFT;
      if (done) {
        this.planned = undefined;
      } else if (drifted) {
        this.callOff(nodes);
      }
      return;
    }
    if (!playing || !videoId) return;
    // Into the next song first (nothing else while songs mix).
    if (this.planMix(nodes, videoId, time)) return;
    const tempo = tempoFor(videoId);
    if (!tempo) return;
    const features = getDjFeatures();
    const part = features?.currentPart();
    const start = part?.videoId === videoId ? part.start : 0;
    const end =
      (part?.videoId === videoId ? part.end : undefined) ?? api.getDuration();
    const lead = features?.transitionLead() ?? 0;
    const beat = 60 / tempo.bpm;
    const phrase = PHRASE * beat;
    // The next phrase start it has room to build into (asked for: the very
    // next one, with a shorter build if need be).
    let plan: MovePlan | undefined;
    let at: number | undefined;
    let cued = false;
    const loudness = loudnessCache.get(videoId);
    for (const mark of phraseStarts(tempo, time, time + (2 * phrase)).marks) {
      const read = readPhrase(tempo, mark, loudness);
      const move = this.pickMove(read);
      if (!move) continue;
      cued = move === this.cued;
      const candidate = planMove(move, tempo, read);
      if (cued) {
        const room = Math.floor(((mark - time - 1) / beat) * 2) / 2;
        const fits = RECIPES[move].builds.filter((build) => build <= room);
        if (!fits.length) continue;
        candidate.build = Math.min(candidate.build, Math.max(...fits));
      } else if (mark - (candidate.build * beat) < time + 1) {
        continue;
      }
      plan = candidate;
      at = mark;
      break;
    }
    if (!plan || at === undefined) return;
    const move = plan.move;
    const rings = RECIPES[move].layers.map((layer) =>
      Math.max(layer.ring ?? 0, layer.back ?? 0),
    );
    const tail = Math.max(plan.back, ...rings) * beat;
    if (!cued) {
      if (at < this.quietUntil) return;
      if (at - (plan.build * beat) < start + MOVE_AFTER_START) return;
      if (at + tail > end - lead - MOVE_BEFORE_END) return;
      // Not every phrase (where nothing changes, half as often).
      this.quietUntil = at + phrase;
      const chance = this.amount * (plan.direction === 'same' ? 0.5 : 1);
      if (Math.random() > chance) return;
    }
    this.cued = undefined;
    this.lastMove = move;
    const rate = document.querySelector('video')?.playbackRate || 1;
    this.play(nodes, plan, tempo, at, time, rate);
    logAutoDj(
      t(logKey('move'), {
        move: moveName(move),
        time: clockTime(at),
        build: beatsText(plan.build),
        back: beatsText(plan.back),
        depth: depthText(plan.depth),
        direction: directionText(plan.direction),
      }),
    );
    this.planned = {
      ...plan,
      videoId,
      from: at - (plan.build * beat),
      at,
      end: at + tail,
      songTime: time,
      clock: nodes.context.currentTime,
      rate,
    };
  }

  /**
   * Give the transition into the next song an effect (now and then, one
   * that suits it), timed to land as the incoming song takes over: ahead
   * of an automatic transition, or as soon as one starts (Next, Play
   * now…). True while a transition runs or its effect is decided (no
   * other moves then).
   */
  private planMix(nodes: Nodes, videoId: string, time: number) {
    const features = getDjFeatures();
    if (!features) return false;
    const now = nodes.context.currentTime;
    const running = features.runningTransition();
    if (!running && this.mixStarted !== undefined) {
      // The last transition is over: the next one is decided afresh.
      this.mixStarted = undefined;
      this.mixPair = undefined;
    }
    if (running) {
      if (running.startedAt === this.mixStarted) return true;
      this.mixStarted = running.startedAt;
      // Already decided ahead (it went to plan, or was called off).
      const pair = `${running.outgoing}>${running.incoming}`;
      if (pair === this.mixPair) return true;
      this.mixPair = pair;
      const tempo = tempoFor(running.outgoing);
      if (!tempo || running.takeover === undefined) return true;
      const drop =
        now +
        ((running.startedAt - performance.now()) / 1000) +
        running.takeover -
        heardDelay(nodes.context);
      const rate = document.querySelector('video')?.playbackRate || 1;
      this.mixMove(nodes, running, tempo, rate, drop, videoId, time, running.startedAt);
      return true;
    }
    const next = features.upcomingTransition();
    if (!next || next.takeover === undefined) return false;
    const pair = `${videoId}>${next.incoming}`;
    if (pair === this.mixPair) return false;
    const rate = document.querySelector('video')?.playbackRate || 1;
    const until = ((next.at - time) / rate) + next.takeover;
    if (until > MIX_AHEAD || next.at < time) return false;
    this.mixPair = pair;
    const tempo = tempoFor(videoId);
    if (!tempo) return false;
    const drop = now + until - heardDelay(nodes.context);
    return this.mixMove(
      nodes,
      { ...next, outgoing: videoId },
      tempo,
      rate,
      drop,
      videoId,
      time,
    );
  }

  /** Maybe do an effect into this transition, landing at `drop`. */
  private mixMove(
    nodes: Nodes,
    mix: { style: TransitionStyle; outgoing: string; incoming?: string },
    tempo: Tempo,
    rate: number,
    drop: number,
    videoId: string,
    time: number,
    startedAt?: number,
  ) {
    const choice = MIX_MOVES[mix.style];
    const moves = choice?.moves.filter(([move]) => this.moves.includes(move));
    if (!choice || !moves?.length) return false;
    if (Math.random() > choice.chance * this.amount) return false;
    const weight = ([move, value]: [Move, number]) =>
      value * (move === this.lastMove ? 0.25 : 1);
    let roll = Math.random() * moves.reduce((sum, item) => sum + weight(item), 0);
    let move: Move | undefined;
    for (const item of moves) {
      roll -= weight(item);
      if (roll < 0) {
        move = item[0];
        break;
      }
    }
    if (!move) return false;
    const now = nodes.context.currentTime;
    const beat = 60 / tempo.bpm / rate;
    const incoming = mix.incoming ? tempoFor(mix.incoming) : undefined;
    const plan = planMove(move, tempo, mixRead(tempo, incoming));
    // As long a build as there's room for before the takeover.
    const room = Math.floor(((drop - now - 0.3) / beat) * 2) / 2;
    const fits = RECIPES[move].builds.filter((build) => build <= room);
    if (fits.length) plan.build = Math.min(plan.build, Math.max(...fits));
    else if (room >= MIX_SHORTEST[move]) plan.build = Math.floor(room);
    else return false;
    this.lastMove = move;
    this.mixPaused = undefined;
    this.playAt(nodes, plan, tempo, beat, drop);
    const rings = RECIPES[move].layers.map((layer) =>
      Math.max(layer.ring ?? 0, layer.back ?? 0),
    );
    const tail = Math.max(plan.back, ...rings) * beat;
    logAutoDj(
      t(logKey('mix-move'), {
        move: moveName(move),
        style: t(`plugins.seamless-crossfade.settings.style.${mix.style}`),
        build: beatsText(plan.build),
        back: beatsText(plan.back),
        depth: depthText(plan.depth),
      }),
    );
    const at = time + ((drop - now) * rate);
    this.planned = {
      ...plan,
      videoId,
      from: at - (plan.build * beat * rate),
      at,
      end: at + (tail * rate),
      songTime: time,
      clock: now,
      rate,
      mix: {
        from: drop - (plan.build * beat),
        drop,
        end: drop + tail,
        startedAt,
      },
    };
    return true;
  }

  /**
   * A transition's effect under way: over once rung out; called off if
   * the music stops, the transition doesn't come when planned (a seek,
   * another song played) or stops before its takeover.
   */
  private watchMix(
    nodes: Nodes,
    planned: Planned,
    mix: MixTiming,
    videoId: string | undefined,
    time: number,
    playing: boolean,
  ) {
    const now = nodes.context.currentTime;
    if (now > mix.end) {
      this.planned = undefined;
      return;
    }
    // (The player stops a moment as it changes songs: only a real pause.)
    if (!playing) {
      this.mixPaused ??= now;
      if (now - this.mixPaused > MIX_PAUSE) this.callOff(nodes);
      return;
    }
    this.mixPaused = undefined;
    const running = getDjFeatures()?.runningTransition();
    if (running && running.startedAt !== mix.startedAt) {
      // Planned ahead: the transition has come; is it on time?
      const takeover =
        running.takeover === undefined
          ? undefined
          : now +
            ((running.startedAt - performance.now()) / 1000) +
            running.takeover -
            heardDelay(nodes.context);
      const late = takeover === undefined || Math.abs(takeover - mix.drop) > DRIFT;
      if (mix.startedAt !== undefined || late) {
        this.callOff(nodes);
        return;
      }
      mix.startedAt = running.startedAt;
      // (It took the transition's turn.)
      this.mixStarted = running.startedAt;
      return;
    }
    if (running) return;
    if (mix.startedAt !== undefined) {
      // The transition is over: stopped short of its takeover, called off.
      if (now < mix.drop - 0.1) this.callOff(nodes);
      return;
    }
    // Before it: still on the song, as planned.
    const expected = planned.songTime + ((now - planned.clock) * planned.rate);
    if (planned.videoId !== videoId || Math.abs(time - expected) > DRIFT) {
      this.callOff(nodes);
    }
  }

  /** Schedule a move into the phrase starting at song time `at`. */
  private play(
    nodes: Nodes,
    plan: MovePlan,
    tempo: Tempo,
    at: number,
    time: number,
    rate: number,
  ) {
    const now = nodes.context.currentTime;
    const drop = now + ((at - time) / rate) - heardDelay(nodes.context);
    this.playAt(nodes, plan, tempo, 60 / tempo.bpm / rate, drop);
  }

  /**
   * Schedule a move landing at `drop` (audio clock), `beat` seconds a
   * beat.
   */
  private playAt(
    nodes: Nodes,
    plan: MovePlan,
    tempo: Tempo,
    beat: number,
    drop: number,
  ) {
    const now = nodes.context.currentTime;
    for (const layer of RECIPES[plan.move].layers) {
      const spanBeats = Math.min(layer.span ?? plan.build, plan.build);
      const start = Math.max(now + 0.01, drop - (spanBeats * beat));
      const end = drop - ((layer.stopBefore ?? 0) * beat);
      if (end <= start) continue;
      const log = LOG_EFFECTS.has(layer.effect);
      let to = between(layer.light, layer.deep, plan.depth, log);
      if (layer.effect === 'boost') {
        // What the auto EQ and the sound panel already lift the lows by.
        const lifted = Math.max(0, nodes.bass.gain.value) + this.userLows;
        to = clamp(layer.total ? to - lifted : to, 0, MAX_LIFT - lifted);
      }
      const back = (layer.back ?? plan.back) * beat;
      if (GLIDED.has(layer.effect)) {
        const effect = layer.effect as Glided;
        const rest = REST[effect];
        const param = {
          highPass: nodes.highPass.frequency,
          lowPass: nodes.lowPass.frequency,
          kill: nodes.kill.gain,
          boost: nodes.boost.gain,
          echo: nodes.echoSend.gain,
          reverb: nodes.reverbSend.gain,
          flanger: nodes.flangerWet.gain,
        }[effect];
        hold(param, now);
        if (effect === 'echo') {
          // Dotted eighths at dance tempos, eighths when slower; a big
          // moment echoes on longer.
          const delay = (tempo.bpm >= 110 ? 0.75 : 0.5) * beat;
          hold(nodes.echoDelay.delayTime, now);
          nodes.echoDelay.delayTime.setValueAtTime(delay, now);
          hold(nodes.echoFeedback.gain, now);
          nodes.echoFeedback.gain.setValueAtTime(
            0.35 + (0.25 * plan.impact),
            now,
          );
        }
        if (effect === 'flanger') {
          // One sweep every 2 bars.
          nodes.flangerLfo.frequency.setValueAtTime(1 / (8 * beat), now);
        }
        // The bass cut fades out over its first beat, then waits.
        const fade =
          effect === 'kill' && !layer.slow
            ? Math.min(end - start, beat)
            : end - start;
        if (effect === 'boost') {
          const lift = to * BOOST_LIFTS;
          const lower = -to * (1 - BOOST_LIFTS);
          hold(nodes.tilt.gain, now);
          glide(param, rest, lift, start, fade, log);
          glide(param, lift, rest, end + 0.002, back, log);
          glide(nodes.tilt.gain, 0, lower, start, fade, log);
          glide(nodes.tilt.gain, lower, 0, end + 0.002, back, log);
          continue;
        }
        glide(param, rest, to, start, fade, log);
        // Just after the first glide (glides can't overlap).
        glide(param, to, rest, end + 0.002, back, log);
        continue;
      }
      switch (layer.effect) {
        case 'riser': {
          // Noise rising in pitch and level, cut at the phrase start.
          const gain = nodes.riserGain.gain;
          const band = nodes.riserFilter.frequency;
          hold(gain, now);
          hold(band, now);
          const top = between(RISER_TO[0], RISER_TO[1], plan.depth, true);
          glide(band, RISER_FROM, top, start, end - start, true);
          const values = new Float32Array(CURVE_POINTS);
          for (let i = 0; i < CURVE_POINTS; i++) {
            values[i] = to * ((i / (CURVE_POINTS - 1)) ** 2);
          }
          gain.setValueCurveAtTime(values, start, end - start);
          glide(gain, to, 0, end + 0.002, Math.min(back, 0.08), false);
          break;
        }
        case 'steam': {
          // Hiss getting louder and brighter, cut at the phrase start (its
          // reverb tail rings on a moment).
          const gain = nodes.steamGain.gain;
          const cutoff = nodes.steamFilter.frequency;
          hold(gain, now);
          hold(cutoff, now);
          const top = between(STEAM_TO[0], STEAM_TO[1], plan.depth, true);
          glide(cutoff, STEAM_FROM, top, start, end - start, true);
          const values = new Float32Array(CURVE_POINTS);
          for (let i = 0; i < CURVE_POINTS; i++) {
            values[i] = to * ((i / (CURVE_POINTS - 1)) ** 1.5);
          }
          gain.setValueCurveAtTime(values, start, end - start);
          glide(gain, to, 0, end + 0.002, 0.05, false);
          break;
        }
        case 'gate': {
          // Chopped in its shortest note for the tempo (sixteenths when
          // slow, eighths or beats when fast), twice that for its first
          // half; the floor is how far each chop goes down. Each edge is
          // ~6 ms (no clicks).
          // Soft: each step ducks on its beat (cosine, at least 15 ms) and
          // swells back over the rest, the dips growing over its first 30%,
          // the steps getting quicker (beats, halves, quarters).
          const gain = nodes.gate.gain;
          hold(gain, now);
          const seconds = end - start;
          const fine = chopBeats(beat) * beat;
          const pump = pumpStep(beat, seconds);
          const points = Math.max(16, Math.round(seconds * 500));
          const values = new Float32Array(points);
          const edge = 0.006;
          for (let i = 0; i < points; i++) {
            const time = (i / (points - 1)) * seconds;
            let step = time < seconds / 2 ? fine * 2 : fine;
            let into = time % step;
            let level: number;
            let depth = 1;
            if (layer.soft) {
              const stage = pump(time);
              step = stage.step;
              into = (time - stage.from) % step;
              const share = into / step;
              const duck = Math.min(0.4, Math.max(0.12, 0.015 / step));
              level =
                share < duck
                  ? 0.5 + (0.5 * Math.cos((Math.PI * share) / duck))
                  : ease(Math.min(1, (share - duck) / (0.9 - duck)));
              depth = Math.min(1, time / (seconds * 0.3));
            } else {
              const open = step * 0.6;
              level =
                into < edge
                  ? into / edge
                  : into < open
                    ? 1
                    : into < open + edge
                      ? 1 - ((into - open) / edge)
                      : 0;
            }
            values[i] = 1 - ((1 - to) * depth * (1 - level));
          }
          gain.setValueCurveAtTime(values, start, seconds);
          if (layer.soft) gain.linearRampToValueAtTime(1, end + 0.03);
          else gain.setValueAtTime(1, end + 0.002);
          break;
        }
        case 'mute': {
          const gain = nodes.mute.gain;
          hold(gain, now);
          gain.setValueAtTime(1, start);
          gain.linearRampToValueAtTime(0, start + 0.012);
          gain.setValueAtTime(0, Math.max(start + 0.013, end - 0.004));
          gain.linearRampToValueAtTime(1, end + 0.004);
          break;
        }
      }
    }
  }

  /** Back to neutral now (the song was paused, sought or changed). */
  private callOff(nodes: Nodes) {
    if (this.planned) {
      logAutoDj(t(logKey('called-off'), { move: moveName(this.planned.move) }));
    }
    this.planned = undefined;
    const now = nodes.context.currentTime;
    for (const [param, value] of this.neutral(nodes, false)) {
      hold(param, now);
      param.setTargetAtTime(value, now, RELEASE / 3);
    }
  }

  private build(context: BaseAudioContext): Nodes {
    const filter = (type: BiquadFilterType, frequency: number, q?: number) => {
      const node = context.createBiquadFilter();
      node.type = type;
      node.frequency.value = frequency;
      if (q !== undefined) node.Q.value = q;
      return node;
    };
    const gain = (value: number) => {
      const node = context.createGain();
      node.gain.value = value;
      return node;
    };
    const analyser = context.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0.8;
    // It measures the songs as they are, before any EQ.
    masterInput(context).connect(analyser);
    const input = gain(1);
    const bass = filter('lowshelf', BASS_HZ);
    const treble = filter('highshelf', TREBLE_HZ);
    const kill = filter('lowshelf', KILL_HZ);
    const boost = filter('lowshelf', BOOST_HZ);
    const tilt = filter('highshelf', TILT_HZ);
    const highPass = filter('highpass', REST.highPass, FILTER_Q);
    const lowPass = filter('lowpass', REST.lowPass, FILTER_Q);
    const sum = gain(1);
    input.connect(bass).connect(treble).connect(kill).connect(boost);
    boost.connect(tilt).connect(highPass);
    // The gate and the silence act on the music itself: the echo, reverb
    // (sent before them) ring on through.
    const gate = gain(1);
    const mute = gain(1);
    highPass.connect(lowPass).connect(gate).connect(mute).connect(sum);

    // Echo: a send into a delay that feeds back through a band-pass, so the
    // repeats thin out as they fade.
    const echoSend = gain(0);
    const echoDelay = context.createDelay(2);
    const echoFeedback = gain(0.45);
    const echoLow = filter('highpass', 250);
    const echoHigh = filter('lowpass', 5000);
    lowPass.connect(echoSend).connect(echoDelay);
    echoDelay.connect(echoHigh).connect(echoLow).connect(echoFeedback);
    echoFeedback.connect(echoDelay);
    echoLow.connect(sum);

    // Reverb: a send into a made-up room (decaying noise), its lows cut.
    const reverbSend = gain(0);
    const convolver = context.createConvolver();
    const length = Math.round(REVERB_SECONDS * context.sampleRate);
    const room = context.createBuffer(2, length, context.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      const data = room.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * ((1 - (i / length)) ** 3);
      }
    }
    convolver.buffer = room;
    const reverbLow = filter('highpass', 200);
    lowPass.connect(reverbSend).connect(convolver).connect(reverbLow).connect(sum);

    // Flanger: the music mixed with a copy delayed a few ms, the delay
    // swept slowly (its comb sweeps up and down), fed back a little.
    const flangerDelay = context.createDelay(0.05);
    flangerDelay.delayTime.value = FLANGER_DELAY;
    const flangerLfo = context.createOscillator();
    flangerLfo.frequency.value = 0.25;
    const flangerDepth = gain(FLANGER_SWEEP);
    flangerLfo.connect(flangerDepth).connect(flangerDelay.delayTime);
    flangerLfo.start();
    const flangerFeedback = gain(0.5);
    const flangerWet = gain(0);
    mute.connect(flangerDelay);
    flangerDelay.connect(flangerFeedback).connect(flangerDelay);
    flangerDelay.connect(flangerWet).connect(sum);

    // Noise riser: white noise through a band-pass that's swept up.
    const noise = context.createBuffer(2, context.sampleRate * 2, context.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      const data = noise.getChannelData(channel);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    const noiseSource = context.createBufferSource();
    noiseSource.buffer = noise;
    noiseSource.loop = true;
    noiseSource.start();
    const riserFilter = filter('bandpass', RISER_FROM, 1.2);
    const riserGain = gain(0);
    noiseSource.connect(riserFilter).connect(riserGain).connect(sum);
    riserGain.connect(convolver);
    // Steam: the same noise, its lows and mids cut.
    const steamFilter = filter('highpass', STEAM_FROM, 0.7);
    const steamGain = gain(0);
    noiseSource.connect(steamFilter).connect(steamGain).connect(sum);
    steamGain.connect(convolver);

    // A limiter last: the boosts and sends never clip.
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = LIMIT_THRESHOLD;
    limiter.ratio.value = LIMIT_RATIO;
    // Not too quick: catching bass peaks within a fraction of their wave
    // bends the wave itself (it crunches). A soft knee eases it in.
    limiter.knee.value = LIMIT_KNEE;
    limiter.attack.value = LIMIT_ATTACK;
    limiter.release.value = LIMIT_RELEASE;
    // The compressor adds "makeup" gain; take it back out.
    const output = gain(
      10 ** ((0.6 * (LIMIT_THRESHOLD - (LIMIT_THRESHOLD / LIMIT_RATIO))) / 20),
    );
    sum.connect(limiter).connect(output);
    const nodes: Nodes = {
      context,
      analyser,
      input,
      bass,
      treble,
      kill,
      boost,
      tilt,
      highPass,
      lowPass,
      echoSend,
      echoDelay,
      echoFeedback,
      reverbSend,
      flangerWet,
      flangerLfo,
      riserGain,
      riserFilter,
      steamGain,
      steamFilter,
      gate,
      mute,
      output,
    };
    return nodes;
  }
}
