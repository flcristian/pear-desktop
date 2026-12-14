import { queueDrag } from '@/plugins/utils/renderer/queue-drag';
/**
 * DJ shuffle: while a shuffled run plays, its songs are analysed in the
 * background, and as each song starts, the analysed song that mixes best
 * with it (tempo, key, energy) is moved up to play next.
 */
import { loadTempo } from '@/plugins/waveform-seekbar/peaks';
import {
  keysFit,
  type Tempo,
  tempoCache,
} from '@/plugins/waveform-seekbar/tempo';

import { moveToNext, sameSong, upcomingSongs, versionsOf } from './queue';
import {
  STYLE_LENGTHS,
  type TransitionOverride,
  type TransitionStyle,
} from './settings';

import type { MusicPlayer } from '@/types/music-player';

/** How long to wait (ms) when no song needs analysing. */
const IDLE_WAIT = 5000;
/** How often the playing song is checked, in ms. */
const CHECK_EVERY = 2000;
/** The next song isn't changed this close (s) to the playing one's end. */
const SETTLED = 40;
/** A tempo this far off (ratio, either way) counts as one point… */
const TEMPO_STEP = 0.06;
/** …a key clash as this many, and energy this many times apart as one. */
const KEY_CLASH = 1;
const ENERGY_STEP = 1.5;
const ENERGY_WEIGHT = 0.5;

const tempoOf = (videoId: string) => {
  for (const id of versionsOf(videoId)) {
    const tempo = tempoCache.get(id);
    if (tempo) return tempo;
  }
  return undefined;
};

/** How busy a song is: its average onset strength. */
const energyOf = (tempo: Tempo) => {
  let sum = 0;
  for (const value of tempo.envelope) sum += value;
  return sum / Math.max(1, tempo.envelope.length);
};

/** Tempos this close (ratio, with half/double time) can be beat-matched. */
const MATCHABLE = 0.06;
/** Energy this many times lower / higher counts as calmer / livelier. */
const CALMER = 0.7;
const LIVELIER = 1.3;

/** How far apart two tempos are (log2 ratio, half/double time allowed). */
export const tempoGap = (playing: Tempo, next: Tempo) =>
  Math.min(
    ...[0.5, 1, 2].map((factor) =>
      Math.abs(Math.log2((next.bpm * factor) / playing.bpm)),
    ),
  );

/**
 * Whether two songs can be beat-matched: tempos within `tolerance` (a
 * ratio; half / double time too).
 */
export const tempoMatches = (
  playing: Tempo,
  next: Tempo,
  tolerance = MATCHABLE,
) => tempoGap(playing, next) <= Math.log2(1 + tolerance);

/**
 * How many beats a style lasts between two songs: long blends when their
 * tempos match, short ones when they don't (none: the style's shortest).
 */
const beatsFor = (
  style: TransitionStyle,
  matchable: boolean,
  keysMix: boolean,
): number | undefined => {
  switch (style) {
    case 'bass-swap':
      return matchable && keysMix ? 32 : 16;
    case 'fade':
      return matchable ? (keysMix ? 32 : 16) : 8;
    case 'filter':
      return matchable ? 16 : 8;
    case 'loop-out':
      return matchable ? 16 : 8;
    case 'echo-out':
      return 8;
    case 'fireworks':
      return 8;
    case 'tape-stop':
      return 2;
    case 'filter-stop':
    case 'stop-filter':
      return undefined;
  }
};

/**
 * Between songs that don't beat-match and are about as lively: these take
 * turns (a new pair never gets the style the pair before got).
 */
const FALLBACK_STYLES: TransitionStyle[] = [
  'echo-out',
  'filter',
  'fade',
  'tape-stop',
];
/** Tape stop as one of them: long enough to hear it wind down. */
const FALLBACK_TAPE_BEATS = 4;
/** Each pair's pick, kept: it's asked for again and again (the view…). */
const fallbackPicks = new WeakMap<Tempo, WeakMap<Tempo, TransitionStyle>>();
let lastFallback = -1;

const fallbackStyle = (playing: Tempo, next: Tempo) => {
  let picks = fallbackPicks.get(playing);
  if (!picks) {
    picks = new WeakMap();
    fallbackPicks.set(playing, picks);
  }
  let style = picks.get(next);
  if (!style) {
    lastFallback = (lastFallback + 1) % FALLBACK_STYLES.length;
    style = FALLBACK_STYLES[lastFallback];
    picks.set(next, style);
  }
  return style;
};

/**
 * The transition that suits going from `playing` to `next`; with `style`,
 * only its length is picked (the style was chosen by hand).
 */
export const transitionBetween = (
  playing: Tempo,
  next: Tempo,
  chosen?: TransitionStyle,
): TransitionOverride => {
  const matchable = tempoGap(playing, next) <= Math.log2(1 + MATCHABLE);
  const keysMix =
    !playing.key || !next.key || keysFit(playing.key, next.key);
  const energy = (energyOf(next) || 1e-9) / (energyOf(playing) || 1e-9);
  let style: TransitionStyle;
  if (chosen) style = chosen;
  // Beat-matched: a long bass-swap blend, or a filter blend that hides
  // clashing keys.
  else if (matchable) style = keysMix ? 'bass-swap' : 'filter';
  else if (energy < CALMER) style = 'echo-out';
  else if (energy > LIVELIER) style = 'filter-stop';
  else style = fallbackStyle(playing, next);
  const beats =
    !chosen && style === 'tape-stop' && !matchable
      ? FALLBACK_TAPE_BEATS
      : beatsFor(style, matchable, keysMix);
  const range = STYLE_LENGTHS[style];
  const seconds = beats === undefined ? range.min : (beats * 60) / playing.bpm;
  return {
    style,
    length: Math.min(range.max, Math.max(range.min, seconds)),
  };
};

/** How badly `next` follows `playing` (0: perfectly). */
const mismatch = (playing: Tempo, next: Tempo) => {
  // Half or double time mixes too.
  const tempo = tempoGap(playing, next);
  const key =
    playing.key && next.key
      ? keysFit(playing.key, next.key)
        ? 0
        : KEY_CLASH
      : KEY_CLASH / 2;
  const energy = Math.abs(
    Math.log((energyOf(next) || 1e-9) / (energyOf(playing) || 1e-9)),
  );
  return (
    (tempo / Math.log2(1 + TEMPO_STEP)) +
    key +
    (ENERGY_WEIGHT * (energy / Math.log(ENERGY_STEP)))
  );
};

export class DjShuffle {
  private songs = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  /** The playing song already given a next song. */
  private arranged?: string;
  /** Songs whose next song is already chosen (Auto DJ going back). */
  private readonly held = new Set<string>();
  private run = 0;
  /** Songs never to pick (Auto DJ: those that played already). */
  skip: (videoId: string) => boolean = () => false;
  /**
   * Whether it moves the best match up the queue. Off (Auto DJ): the queue
   * keeps its order, it only picks the transition into the next song.
   */
  reorder = true;

  constructor(
    private readonly api: MusicPlayer,
    /** Where the playing song ends (s), if a part of it plays. */
    private readonly partEnd: (videoId: string) => number | undefined,
    /** Use this transition into this song (unless the user chose one). */
    private readonly suggest: (
      videoId: string,
      transition: TransitionOverride,
    ) => void,
  ) {}

  /** Arrange these songs (already queued, shuffled) as they play. */
  start(videoIds: string[]) {
    this.stop();
    const run = ++this.run;
    this.songs = new Set(videoIds);
    this.timer = setInterval(() => this.check(), CHECK_EVERY);
    this.analyse(run).catch(() => {});
  }

  /** Auto DJ: arrange these songs too (starting a run if none is on). */
  include(videoIds: string[]) {
    if (this.timer === undefined) {
      this.start(videoIds);
      return;
    }
    const before = this.songs.size;
    for (const id of videoIds) this.songs.add(id);
    // New songs to consider for the playing one.
    if (this.songs.size !== before) this.arranged = undefined;
  }

  /** Leave this song's next song alone while it plays (again: release). */
  hold(videoId: string) {
    this.held.add(videoId);
    // The song before comes back after it: it gets a next song again then.
    this.arranged = undefined;
  }

  release(videoId: string) {
    this.held.delete(videoId);
  }

  stop() {
    this.held.clear();
    this.run++;
    clearInterval(this.timer);
    this.timer = undefined;
    this.songs.clear();
    this.arranged = undefined;
  }

  /** Analyse the run's songs, next ones first, one at a time. */
  private async analyse(run: number) {
    for (;;) {
      if (run !== this.run) return;
      const next = upcomingSongs(this.api.getVideoData()?.video_id)
        .filter((ids) => ids.some((id) => this.songs.has(id)))
        .find((ids) => !ids.some((id) => tempoCache.has(id)));
      if (!next) {
        // All analysed (or still being queued): look again in a while.
        await new Promise((resolve) => setTimeout(resolve, IDLE_WAIT));
        continue;
      }
      await loadTempo(next[0]).catch(() => undefined);
      // Couldn't analyse it: don't try again.
      if (!tempoCache.has(next[0])) tempoCache.set(next[0], null);
      this.arranged = undefined;
    }
  }

  /** Give the playing song the best-mixing next song (until settled). */
  private check() {
    const playing = this.api.getVideoData()?.video_id;
    // (Not while a queue row is held: moves would make it land wrong.)
    if (!playing || queueDrag()) return;
    if (!versionsOf(playing).some((id) => this.songs.has(id))) {
      // Something else plays now: the run is over.
      const left = upcomingSongs(this.api.getVideoData()?.video_id).some((ids) =>
        ids.some((id) => this.songs.has(id)),
      );
      if (!left) this.stop();
      return;
    }
    if (this.arranged === playing) return;
    if (versionsOf(playing).some((id) => this.held.has(id))) return;
    const end = this.partEnd(playing) ?? this.api.getDuration();
    if (end - this.api.getCurrentTime() < SETTLED) return;
    const current = tempoOf(playing);
    if (!current) return;
    let best: { id: string; score: number } | undefined;
    const upcoming = upcomingSongs(this.api.getVideoData()?.video_id);
    for (const ids of this.reorder ? upcoming : upcoming.slice(0, 1)) {
      const id = ids.find((version) => this.songs.has(version));
      if (!id || (this.reorder && ids.some((version) => this.skip(version)))) {
        continue;
      }
      const tempo = tempoOf(id);
      if (!tempo) continue;
      const score = mismatch(current, tempo);
      if (!best || score < best.score) best = { id, score };
    }
    if (!best) return;
    // Autoplay's songs can't be moved: only the one coming up anyway.
    const next = upcomingSongs(playing)[0]?.[0];
    const placed =
      moveToNext(best.id, playing) || (!!next && sameSong(next, best.id));
    const chosen = tempoOf(best.id);
    if (placed && chosen) {
      this.suggest(best.id, transitionBetween(current, chosen));
    }
    // Settled once every remaining song was considered.
    const unanalysed = upcomingSongs(this.api.getVideoData()?.video_id).some(
      (ids) =>
        ids.some((id) => this.songs.has(id)) &&
        !ids.some((id) => tempoCache.has(id)),
    );
    if (!unanalysed) this.arranged = playing;
  }
}
