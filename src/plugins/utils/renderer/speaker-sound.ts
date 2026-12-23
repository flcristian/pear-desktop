/**
 * Each speaker's own sound, on top of everyone's: the sound panel sets it
 * (a tab per speaker that plays), Extra speakers applies it, on the app's
 * own output and on each extra speaker. Extra speakers says which ones
 * play.
 */

/**
 * A speaker's own sound: gains in dB (gain, low, mid, high, the bands),
 * and its filter, if on (cutting the highs or the lows, from `hz`).
 */
export interface SpeakerEq {
  preamp: number;
  bass: number;
  mid: number;
  treble: number;
  bands: number[];
  filter?: { type: 'low-pass' | 'high-pass'; hz: number };
}

/** A speaker that plays the app's sound now. */
export interface ActiveSpeaker {
  /** Its device id (the app's own output: `MAIN_SPEAKER`). */
  id: string;
  label: string;
}

/** The app's own output (whichever device that is). */
export const MAIN_SPEAKER = 'main';

/** The graphic EQ's bands (Hz), as the sound panel's. */
const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BASS_HZ = 100;
const MID_HZ = 1000;
const MID_Q = 0.7;
const TREBLE_HZ = 8000;
const BAND_Q = 1.41;
/** The filter, when off: lets everything by. */
const OPEN_HIGH_PASS = 10;
const OPEN_LOW_PASS = 22_000;
const FILTER_Q = 1.2;
const LIMIT_THRESHOLD = -1;
const LIMIT_RATIO = 20;

const fromDb = (db: number) => 10 ** (db / 20);

/** Whether it changes nothing (so it's left out entirely). */
export const isFlatEq = (eq: SpeakerEq | undefined) =>
  !eq ||
  (eq.preamp === 0 &&
    eq.bass === 0 &&
    eq.mid === 0 &&
    eq.treble === 0 &&
    eq.bands.every((gain) => gain === 0) &&
    !eq.filter);

let active: ActiveSpeaker[] = [];
const activeListeners = new Set<(speakers: ActiveSpeaker[]) => void>();
let eqs: Record<string, SpeakerEq> = {};
const eqListeners = new Set<(eqs: Record<string, SpeakerEq>) => void>();

/** Extra speakers: these play now (none: only the app's own output). */
export const setActiveSpeakers = (speakers: ActiveSpeaker[]) => {
  const same =
    speakers.length === active.length &&
    speakers.every(
      (speaker, i) =>
        speaker.id === active[i].id && speaker.label === active[i].label,
    );
  if (same) return;
  active = speakers;
  for (const listener of activeListeners) listener(active);
};

/** Called with the speakers playing, now and on every change. */
export const onActiveSpeakers = (
  listener: (speakers: ActiveSpeaker[]) => void,
) => {
  activeListeners.add(listener);
  listener(active);
  return () => {
    activeListeners.delete(listener);
  };
};

/** The sound panel: each speaker's own sound (by id). */
export const setSpeakerEqs = (next: Record<string, SpeakerEq>) => {
  eqs = next;
  for (const listener of eqListeners) listener(eqs);
};

/** Called with every speaker's own sound, now and on every change. */
export const onSpeakerEqs = (
  listener: (eqs: Record<string, SpeakerEq>) => void,
) => {
  eqListeners.add(listener);
  listener(eqs);
  return () => {
    eqListeners.delete(listener);
  };
};

/**
 * A speaker's own sound as audio nodes: gain, low, mid, high, the graphic
 * EQ, the filter, then a limiter (boosts never clip).
 */
export class EqStage {
  readonly input: GainNode;
  readonly output: GainNode;
  private readonly bass: BiquadFilterNode;
  private readonly mid: BiquadFilterNode;
  private readonly treble: BiquadFilterNode;
  private readonly bands: BiquadFilterNode[];
  private readonly highPass: BiquadFilterNode;
  private readonly lowPass: BiquadFilterNode;
  private readonly limiter: DynamicsCompressorNode;

  constructor(private readonly context: BaseAudioContext) {
    const filter = (type: BiquadFilterType, frequency: number, q?: number) => {
      const node = context.createBiquadFilter();
      node.type = type;
      node.frequency.value = frequency;
      if (q !== undefined) node.Q.value = q;
      return node;
    };
    this.input = context.createGain();
    this.bass = filter('lowshelf', BASS_HZ);
    this.mid = filter('peaking', MID_HZ, MID_Q);
    this.bands = BANDS.map((hz) => filter('peaking', hz, BAND_Q));
    this.treble = filter('highshelf', TREBLE_HZ);
    this.highPass = filter('highpass', OPEN_HIGH_PASS, FILTER_Q);
    this.lowPass = filter('lowpass', OPEN_LOW_PASS, FILTER_Q);
    this.limiter = context.createDynamicsCompressor();
    this.limiter.threshold.value = LIMIT_THRESHOLD;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = LIMIT_RATIO;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.1;
    // The compressor adds "makeup" gain; take it back out.
    this.output = context.createGain();
    this.output.gain.value = fromDb(
      0.6 * (LIMIT_THRESHOLD - (LIMIT_THRESHOLD / LIMIT_RATIO)),
    );
    let last: AudioNode = this.input.connect(this.bass).connect(this.mid);
    for (const band of this.bands) last = last.connect(band);
    last
      .connect(this.treble)
      .connect(this.highPass)
      .connect(this.lowPass)
      .connect(this.limiter)
      .connect(this.output);
  }

  /** Sound like this (quickly, without clicks). */
  set(eq: SpeakerEq) {
    const now = this.context.currentTime;
    const to = (param: AudioParam, value: number) => {
      param.cancelScheduledValues(now);
      param.setTargetAtTime(value, now, 0.02);
    };
    to(this.input.gain, fromDb(eq.preamp));
    to(this.bass.gain, eq.bass);
    to(this.mid.gain, eq.mid);
    to(this.treble.gain, eq.treble);
    this.bands.forEach((band, i) => to(band.gain, eq.bands[i] ?? 0));
    const { filter } = eq;
    to(
      this.highPass.frequency,
      filter?.type === 'high-pass' ? filter.hz : OPEN_HIGH_PASS,
    );
    to(
      this.lowPass.frequency,
      filter?.type === 'low-pass' ? filter.hz : OPEN_LOW_PASS,
    );
  }

  disconnect() {
    this.input.disconnect();
    this.output.disconnect();
  }
}
