/**
 * Lets our plugins expose features to each other in the renderer
 * (e.g. the MCP bridge calling "Play from…" or crossfade settings)
 * without going through the UI.
 */
import type {
  SeamlessCrossfadeConfig,
  TransitionStyle,
} from '@/plugins/seamless-crossfade/settings';
import type { Tempo } from '@/plugins/waveform-seekbar/tempo';

/** Part of a song to play, in song seconds; no `end`: until the end. */
export interface SongInterval {
  start: number;
  end?: number;
}

export type QueuePosition = 'next' | 'end';

/** A song as Auto DJ's view shows it. */
export interface AutoDjSong {
  videoId: string;
  title?: string;
  bpm?: number;
  /** Camelot code and name, e.g. "8A" / "Am". */
  camelot?: string;
  key?: string;
}

/** What Auto DJ's song side is doing. */
export interface AutoDjStatus {
  playing?: AutoDjSong & {
    /** Song seconds: now, and the part that plays. */
    time: number;
    duration: number;
    start: number;
    end?: number;
    /** When the mix into the next song starts. */
    mixAt?: number;
  };
  next?: AutoDjSong & {
    /** The transition into it (style, seconds), if one was picked. */
    transition?: { style: string; length: number };
    /** That transition was chosen by hand (not Auto DJ's pick). */
    chosen?: boolean;
    /** Where it starts playing (song seconds). */
    startAt?: number;
    /** It's the song before, coming back (a later part of it). */
    back?: boolean;
  };
}

/** An upcoming song whose tempo matches the playing one's. */
export interface AutoDjMatch extends AutoDjSong {
  /** How far its tempo is (log2 of the ratio; half / double time too). */
  gap: number;
  /** Its key fits the playing song's (or a key isn't known). */
  keyFits: boolean;
  /** It's the next song already. */
  next: boolean;
  /** Its cover (URL). */
  thumbnail?: string;
  /** Going back and forth with it can be started now. */
  canBack: boolean;
  /** From the playlist playing (nothing queued matches), not the queue. */
}

/** Auto DJ's options for the songs. */
export interface AutoDjOptions {
  /** Now and then go back to the song before (A → B → A). */
  backAndForth: boolean;
  /** Only the queued songs: autoplay's suggestions aren't mixed or added. */
  queueOnly: boolean;
  /**
   * Play from this playlist: each next song is its best-matching song not
   * played yet (unless one was picked by hand). None: the queue.
   */
}

export interface UpcomingTransition {
  incoming: string;
  style: TransitionStyle;
  length: number;
  at: number;
  takeover?: number;
}

export interface RunningTransition {
  style: TransitionStyle;
  length: number;
  startedAt: number;
  outgoing: string;
  incoming?: string;
  takeover?: number;
}

export interface DjFeatures {
  /** Play `videoId` now (crossfading), optionally only a part of it. */
  play: (videoId: string, interval: SongInterval) => void;
  /** Add `videoId` to the queue, optionally only a part of it. */
  enqueue: (
    videoId: string,
    interval: SongInterval,
    position: QueuePosition,
  ) => void;
  /** The part of the playing song that plays (start/end in seconds). */
  currentPart: () =>
    | { videoId: string; start: number; end?: number }
    | undefined;
  /**
   * How long before the playing song's end the transition to the next one
   * starts (seconds; undefined if it doesn't happen automatically).
   */
  transitionLead: () => number | undefined;
  /**
   * The automatic transition coming up: into which song, its style and
   * length (s), where it starts (the playing song's seconds) and when the
   * incoming song takes over (seconds into it; none: no clear moment).
   */
  upcomingTransition: () => UpcomingTransition | undefined;
  /** The transition under way (`startedAt`: `performance.now()`). */
  runningTransition: () => RunningTransition | undefined;
  /**
   * Mix into `videoId` with this style (its usual length); none: Auto DJ
   * picks again. Whether it applies (not once the mix is under way).
   */
  chooseTransition: (
    videoId: string,
    style: TransitionStyle | undefined,
  ) => boolean;
  /** Move where the playing song ends; `undefined`: until its end. */
  setPartEnd: (end: number | undefined) => void;
  getCrossfadeConfig: () => SeamlessCrossfadeConfig;
  /** Auto DJ's song side: best parts, early mix-outs, best next song. */
  setAutoDj: (on: boolean) => void;
  autoDjRunning: () => boolean;
  autoDjStatus: () => AutoDjStatus;
  setAutoDjOptions: (options: AutoDjOptions) => void;
  /** Upcoming songs that match the playing one, best first. */
  autoDjMatches: () => AutoDjMatch[];
  /** Mix into this song after the playing one. */
  autoDjPlayNext: (videoId: string) => void;
  /** Go back and forth with this song (playing → it → back). */
  autoDjBackWith: (videoId: string) => void;
  /** Take every song after the playing one out of the queue. */
  clearQueue: () => void;
  /** Put a playlist's songs (not played yet) in the queue after the playing one. */
  loadPlaylist: (playlistId: string) => Promise<void> | undefined;
  /** A song's tempo, under any of its versions' ids. */
  tempoOf: (videoId: string) => Tempo | undefined;
  setCrossfadeConfig: (changes: Partial<SeamlessCrossfadeConfig>) => void;
}

let features: DjFeatures | undefined;

export const registerDjFeatures = (value: DjFeatures | undefined) => {
  features = value;
};

export const getDjFeatures = () => features;

/** Auto DJ's log: what it decided, newest last. */
export interface AutoDjEvent {
  at: number;
  text: string;
}

const LOG_SIZE = 50;
const log: AutoDjEvent[] = [];
const logListeners = new Set<(event: AutoDjEvent) => void>();

export const logAutoDj = (text: string) => {
  const event = { at: Date.now(), text };
  log.push(event);
  if (log.length > LOG_SIZE) log.shift();
  for (const listener of logListeners) listener(event);
};

export const autoDjLog = () => [...log];

export const onAutoDjLog = (listener: (event: AutoDjEvent) => void) => {
  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
};

/**
 * Tempos this close (a ratio; half / double time too) mix for Auto DJ:
 * next songs, going back and forth, the songs it suggests.
 */
export const MATCH_TEMPO = 0.08;

/** Whether two Camelot keys mix (same, relative major / minor, a fifth). */
export const camelotFit = (a: string, b: string) => {
  const number = (code: string) => Number.parseInt(code, 10);
  const distance = Math.abs(number(a) - number(b)) % 12;
  if (distance === 0) return true;
  return a.slice(-1) === b.slice(-1) && (distance === 1 || distance === 11);
};

/**
 * How well a song fits after the playing one: `great` (tempo and key),
 * `tempo` (tempo only, the keys clash), or not at all. An unknown key
 * counts as fitting.
 */
export const songFit = (
  playing: { bpm?: number; camelot?: string },
  song: { bpm?: number; camelot?: string },
): 'great' | 'tempo' | undefined => {
  if (!playing.bpm || !song.bpm) return undefined;
  const gap = Math.min(
    ...[0.5, 1, 2].map((factor) =>
      Math.abs(Math.log2((song.bpm! * factor) / playing.bpm!)),
    ),
  );
  if (gap > Math.log2(1 + MATCH_TEMPO)) return undefined;
  return !playing.camelot || !song.camelot || camelotFit(playing.camelot, song.camelot)
    ? 'great'
    : 'tempo';
};

/** Song seconds as m:ss. */
export const clockTime = (seconds: number) => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};
