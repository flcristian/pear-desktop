import { assembleAudio } from './assemble';
import {
  type CapturedAudio,
  type CapturedPiece,
  Rank,
  type RankValue,
} from './capture';
import { measureLoudness, rememberLoudness } from './loudness';
import { analyzeTempo, rememberTempo, tempoCache } from './tempo';
import { measureVocals, rememberVocals } from './vocals';

/** Number of bars computed per song (resampled to the canvas width). */
export const PEAK_COUNT = 1000;
/** Decoding at a low rate keeps memory small; peaks don't need more. */
const DECODE_RATE = 8000;

export interface AudioSource {
  url: string;
  /** Song duration in seconds, from the `dur` URL parameter. */
  duration: number;
  /** Full file size in bytes, from the `clen` URL parameter. */
  size: number;
}

/**
 * Remembers the audio stream URLs the player requests. Each URL carries the
 * song's duration and file size, enough to download the whole file once.
 */
export class AudioSources {
  private readonly sources: AudioSource[] = [];
  private observer?: PerformanceObserver;

  start() {
    this.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) this.add(entry.name);
    });
    // `buffered` also delivers requests made before the plugin started.
    this.observer.observe({ type: 'resource', buffered: true });
  }

  stop() {
    this.observer?.disconnect();
  }

  private add(name: string) {
    if (!name.includes('videoplayback') || !name.includes('mime=audio')) {
      return;
    }
    const source = AudioSources.fromUrl(name);
    if (!source) return;
    this.sources.push(source);
    if (this.sources.length > 50) this.sources.shift();
  }

  /** Build a source from a stream URL (it carries `dur` and `clen`). */
  static fromUrl(name: string): AudioSource | undefined {
    const url = new URL(name);
    const duration = Number(url.searchParams.get('dur'));
    const size = Number(url.searchParams.get('clen'));
    if (!(duration > 0 && size > 0)) return undefined;
    return { url: name, duration, size };
  }

  /** The most recent stream whose duration matches the song's. */
  find(songLength: number): AudioSource | undefined {
    for (let i = this.sources.length - 1; i >= 0; i--) {
      const source = this.sources[i];
      if (Math.abs(source.duration - songLength) <= 1) return source;
    }
    return undefined;
  }
}

/**
 * Waveforms of recently played songs, by video id. Shared, so other
 * features (e.g. "Play from…") can show a song's waveform.
 */
export const peaksCache = new Map<string, Float32Array>();
const CACHE_SIZE = 30;

export const rememberPeaks = (videoId: string, peaks: Float32Array) => {
  peaksCache.delete(videoId);
  peaksCache.set(videoId, peaks);
  if (peaksCache.size > CACHE_SIZE) {
    peaksCache.delete(peaksCache.keys().next().value!);
  }
};

/** Download the whole audio file in a single request. */
const download = async (source: AudioSource) => {
  const url = new URL(source.url);
  url.searchParams.set('range', `0-${source.size - 1}`);
  // Plain media response instead of the player's framed (UMP) format.
  url.searchParams.delete('ump');
  url.searchParams.delete('rn');
  const response = await fetch(url, {
    method: 'POST',
    body: 'x\u0000',
    credentials: 'include',
  });
  if (!response.ok) throw new Error(`audio download: ${response.status}`);
  return response.arrayBuffer();
};

/** Height of the quietest bars, so they stay visible. */
const MIN_LEVEL = 0.12;

/**
 * Loudness (0–1) along the whole song, `PEAK_COUNT` values; with `length`
 * (s) longer than the audio (a song still loading), the bars past it are
 * 0.
 *
 * Uses RMS (average energy) instead of sample peaks: mastered music peaks
 * near full scale almost everywhere, so peaks look flat. The values are
 * then mapped on a dB scale relative to the song's own loudness range, so
 * quiet and loud sections of the same song are clearly different.
 */
const levelsOf = (audio: AudioBuffer, length = audio.duration) => {
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
    audio.getChannelData(i),
  );
  const levels = new Float32Array(PEAK_COUNT);
  const perPeak = (length * audio.sampleRate) / PEAK_COUNT;
  // The bars the audio covers.
  const covered = Math.min(
    PEAK_COUNT,
    Math.floor((audio.length / perPeak) + 1e-6),
  );
  if (covered < 1) return levels;
  for (let i = 0; i < covered; i++) {
    const from = Math.floor(i * perPeak);
    const to = Math.min(audio.length, Math.floor((i + 1) * perPeak));
    let sum = 0;
    for (const channel of channels) {
      for (let s = from; s < to; s++) sum += channel[s] * channel[s];
    }
    const count = Math.max(1, (to - from) * channels.length);
    const meanSquare = sum / count;
    const db = 10 * Math.log10(meanSquare + 1e-12);
    levels[i] = db;
  }
  // Stretch this song's own loudness range (ignoring the quietest 10% and
  // the loudest 1%) over the full height, so differences stay visible
  // even in songs that are loud all the way through.
  const sorted = levels.slice(0, covered).sort();
  const low = sorted[Math.floor(covered * 0.1)];
  const high = sorted[Math.floor(covered * 0.99)];
  const span = Math.max(1, high - low);
  for (let i = 0; i < covered; i++) {
    const relative = Math.min(1, Math.max(0, (levels[i] - low) / span));
    const scaled = (1 - MIN_LEVEL) * relative;
    levels[i] = MIN_LEVEL + scaled;
  }
  return levels;
};

const decode = (data: ArrayBuffer) =>
  new OfflineAudioContext(1, 1, DECODE_RATE).decodeAudioData(data);

/** A song's waveform (and tempo, loudness, vocals) from its stream URL. */
export const computePeaks = async (source: AudioSource, videoId?: string) =>
  analyse(await download(source), videoId);

/** The waveform (and tempo, loudness, vocals) of a whole audio file. */
const analyse = async (data: ArrayBuffer, videoId?: string) => {
  const audio = await decode(data);
  // Its beats and loudness too, for crossfades (same decode).
  if (videoId) {
    rememberTempo(videoId, (await analyzeTempo(audio)) ?? null);
    rememberLoudness(videoId, measureLoudness(audio));
    rememberVocals(videoId, await measureVocals(audio));
  }
  return levelsOf(audio);
};

/**
 * The waveform so far of a song still loading (`length`: the whole
 * song's, in seconds), or none yet.
 */
export const partialPeaks = async (
  pieces: CapturedPiece[],
  length: number,
) => {
  const file = assembleAudio(pieces);
  if (!file) return undefined;
  return levelsOf(await decode(file.buffer), length);
};

/** Gets the audio of any song (via the main process), this soon. */
type Resolver = (videoId: string, rank: RankValue) => Promise<CapturedAudio | null>;
let resolveAudio: Resolver | undefined;
/** Wants a song asked for already this soon. */
let hurry: ((videoId: string, rank: RankValue) => void) | undefined;
const pending = new Map<string, Promise<Float32Array | undefined>>();

export const setAudioResolver = (
  resolver: Resolver | undefined,
  prioritise?: (videoId: string, rank: RankValue) => void,
) => {
  resolveAudio = resolver;
  hurry = prioritise;
};

/**
 * The waveform of any song: from the cache, or by having a hidden muted
 * player load it (`rank`: how soon, see `Rank`). `undefined` when it
 * can't be found.
 */
export const loadPeaks = (videoId: string, rank: RankValue = Rank.Later) => {
  const cached = peaksCache.get(videoId);
  if (cached) return Promise.resolve(cached);
  const running = pending.get(videoId);
  if (running) {
    if (rank < Rank.Later) hurry?.(videoId, rank);
    return running;
  }
  if (!resolveAudio) return Promise.resolve(undefined);

  const job = resolveAudio(videoId, rank)
    .then(async (captured) => {
      const file = captured ? assembleAudio(captured.pieces) : undefined;
      if (!file) return undefined;
      const peaks = await analyse(file.buffer, videoId);
      rememberPeaks(videoId, peaks);
      return peaks;
    })
    .catch((err) => {
      console.warn('[waveform-seekbar]', err);
      return undefined;
    })
    .finally(() => pending.delete(videoId));
  pending.set(videoId, job);
  return job;
};

/**
 * The tempo of any song (analysed with its waveform). `undefined` if it
 * can't be loaded or has no clear beat.
 */
export const loadTempo = async (videoId: string) => {
  if (tempoCache.has(videoId)) return tempoCache.get(videoId) ?? undefined;
  // Its waveform was kept but not its tempo: analyse it again.
  if (peaksCache.has(videoId) && !pending.has(videoId)) {
    peaksCache.delete(videoId);
  }
  await loadPeaks(videoId);
  return tempoCache.get(videoId) ?? undefined;
};
