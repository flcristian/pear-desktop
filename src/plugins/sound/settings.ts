/** The sound panel's settings, and its EQ presets. */

/** The graphic EQ's bands (Hz). */
export const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
/** Most a band or knob (gain, low, mid, high) moves, in dB. */
export const MAX_DB = 12;

/** The DJ filter knob: off in the middle (within this much of it). */
export const FILTER_DEAD_ZONE = 0.02;

/** Longest fade, in seconds. */
export const MAX_FADE = 10;

/** One sound: the mixer's knobs and the graphic EQ. */
export interface Sound {
  /** Gains, in dB: gain (preamp), low, mid, high; the graphic EQ's bands. */
  preamp: number;
  bass: number;
  mid: number;
  treble: number;
  bands: number[];
  /**
   * DJ filter, -1 to 1: left of the middle cuts the highs (low-pass),
   * right of it cuts the lows (high-pass); the middle is off.
   */
  filter: number;
}

/** Auto DJ's single moves, going into a new phrase. */
export const AUTO_DJ_SINGLE_MOVES = [
  'low-pass-dip',
  'low-pass-sweep',
  'high-pass-build',
  'bass-cut',
  'echo-throw',
  'reverb-wash',
  'trance-gate',
  'flanger',
  'noise-riser',
] as const;
/** …and its combos (several at once). */
export const AUTO_DJ_COMBOS = [
  'big-build',
  'breakdown',
  'gate-build',
  'echo-freeze',
] as const;
export const AUTO_DJ_MOVES = [...AUTO_DJ_SINGLE_MOVES, ...AUTO_DJ_COMBOS];
export type Move =
  | (typeof AUTO_DJ_SINGLE_MOVES)[number]
  | (typeof AUTO_DJ_COMBOS)[number];

/** The moves there were before the list was saved with `autoDjKnown`. */
const FIRST_MOVES: Move[] = [
  'low-pass-dip',
  'low-pass-sweep',
  'high-pass-build',
  'bass-cut',
  'echo-throw',
  'reverb-wash',
];

/** The two sounds, side by side; one of them is heard. */
export type Side = 'a' | 'b';
export const SIDES: Side[] = ['a', 'b'];

export interface SoundSettings {
  /** Whether it's applied at all (instant). */
  on: boolean;
  /** Shift+Backspace: both sides on / off, fading in / out. */
  engaged: boolean;
  /** The side that's heard (picked with the mouse). */
  live: Side;
  a: Sound;
  b: Sound;
  /**
   * Each speaker's own sound, on top of the one heard (by speaker id; the
   * app's own output: 'main').
   */
  speakers: Record<string, Sound>;
  /** Fades, in seconds: engaging, disengaging, switching sides. */
  fadeIn: number;
  fadeOut: number;
  fadeSwitch: number;
  /** Auto DJ: mixes the songs, balances the sound, does DJ moves. */
  autoDj: boolean;
  /** Its moves that it may do, and how often (0 to 1: share of phrases). */
  autoDjMoves: Move[];
  /** The moves there were when it was saved (newer ones start on). */
  autoDjKnown: Move[];
  autoDjAmount: number;
  /** Whether it balances the low / high end per song. */
  autoDjEq: boolean;
  /** Only the queued songs (not autoplay's suggestions). */
  autoDjQueueOnly: boolean;
  /** Auto DJ moves the best-matching song up next (off: the queue's order). */
  autoDjPicksNext: boolean;
  /** Play from this playlist (none: the queue). */
  autoDjPlaylist?: { id: string; title: string };
}

/** Saved settings' shape (older ones had one sound, at the top level). */
export const SETTINGS_VERSION = 2;

export const flatSound = (): Sound => ({
  preamp: 0,
  bass: 0,
  mid: 0,
  treble: 0,
  bands: BANDS.map(() => 0),
  filter: 0,
});

export const DEFAULT_SOUND: SoundSettings = {
  on: false,
  engaged: true,
  live: 'a',
  a: flatSound(),
  b: flatSound(),
  speakers: {},
  fadeIn: 4,
  fadeOut: 3,
  fadeSwitch: 2.5,
  autoDj: true,
  autoDjMoves: [...AUTO_DJ_MOVES],
  autoDjKnown: [...AUTO_DJ_MOVES],
  autoDjAmount: 1,
  autoDjEq: true,
  autoDjQueueOnly: true,
  autoDjPicksNext: true,
};

/** Whether it changes nothing (so it's left out of the sound entirely). */
export const isFlat = (sound: Sound) =>
  sound.preamp === 0 &&
  sound.bass === 0 &&
  sound.mid === 0 &&
  sound.treble === 0 &&
  sound.bands.every((gain) => gain === 0) &&
  Math.abs(sound.filter) < FILTER_DEAD_ZONE;

/** The sound that's heard, if any. */
export const heardSound = (settings: SoundSettings) =>
  settings.on && settings.engaged ? settings[settings.live] : undefined;

const number = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const fade = (value: unknown) =>
  Math.min(MAX_FADE, Math.max(0, number(value, 1)));

const loadSound = (saved: unknown): Sound => {
  const sound = (saved ?? {}) as Partial<Record<keyof Sound, unknown>>;
  const bands = Array.isArray(sound.bands) ? (sound.bands as unknown[]) : [];
  return {
    preamp: number(sound.preamp, 0),
    bass: number(sound.bass, 0),
    mid: number(sound.mid, 0),
    treble: number(sound.treble, 0),
    bands: BANDS.map((_, i) => number(bands[i], 0)),
    filter: number(sound.filter, 0),
  };
};

/**
 * Settings from the saved config. An older single sound becomes side A
 * (side B starts flat).
 */
const playlistOf = (value: unknown) => {
  const playlist = value as { id?: unknown; title?: unknown } | undefined;
  return typeof playlist?.id === 'string' && playlist.id
    ? {
        id: playlist.id,
        title: typeof playlist.title === 'string' ? playlist.title : playlist.id,
      }
    : undefined;
};

export const loadSettings = (saved: unknown): SoundSettings => {
  const settings = (saved ?? {}) as Record<string, unknown>;
  // The moves there were when saved: newer ones start on.
  const known: unknown[] = Array.isArray(settings.autoDjKnown)
    ? settings.autoDjKnown
    : FIRST_MOVES;
  const current = settings.version === SETTINGS_VERSION;
  return {
    on: (settings.on ?? DEFAULT_SOUND.on) !== false,
    engaged: settings.engaged !== false,
    live: settings.live === 'b' ? 'b' : 'a',
    a: loadSound(current ? settings.a : settings),
    b: loadSound(current ? settings.b : undefined),
    speakers: Object.fromEntries(
      Object.entries(
        typeof settings.speakers === 'object' && settings.speakers
          ? (settings.speakers as Record<string, unknown>)
          : {},
      ).map(([id, sound]) => [id, loadSound(sound)]),
    ),
    fadeIn: fade(settings.fadeIn ?? DEFAULT_SOUND.fadeIn),
    fadeOut: fade(settings.fadeOut ?? DEFAULT_SOUND.fadeOut),
    fadeSwitch: fade(settings.fadeSwitch ?? DEFAULT_SOUND.fadeSwitch),
    autoDj: (settings.autoDj ?? DEFAULT_SOUND.autoDj) === true,
    autoDjMoves: Array.isArray(settings.autoDjMoves)
      ? AUTO_DJ_MOVES.filter(
          (move) =>
            (settings.autoDjMoves as unknown[]).includes(move) ||
            !known.includes(move),
        )
      : [...AUTO_DJ_MOVES],
    autoDjKnown: [...AUTO_DJ_MOVES],
    autoDjAmount: Math.min(1, Math.max(0, number(settings.autoDjAmount, DEFAULT_SOUND.autoDjAmount))),
    autoDjEq: settings.autoDjEq !== false,
    autoDjQueueOnly:
      (settings.autoDjQueueOnly ?? DEFAULT_SOUND.autoDjQueueOnly) === true,
    autoDjPicksNext: settings.autoDjPicksNext !== false,
    autoDjPlaylist: playlistOf(settings.autoDjPlaylist),
  };
};

/** Presets: the graphic EQ's bands (dB), 31 Hz to 16 kHz. */
export const PRESETS = {
  'flat': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'bass-boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'bass-cut': [-6, -5, -4, -2, 0, 0, 0, 0, 0, 0],
  'treble-boost': [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
  'treble-cut': [0, 0, 0, 0, 0, 0, -2, -4, -5, -6],
  'vocal': [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  'rock': [4, 3, 2, 0, -1, -1, 1, 2, 3, 4],
  'pop': [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
  'electronic': [5, 4, 1, 0, -2, 1, 0, 1, 4, 5],
  'hip-hop': [5, 4, 1, 2, -1, -1, 1, 0, 1, 2],
  'jazz': [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  'classical': [4, 3, 2, 1, -1, -1, 0, 2, 3, 4],
  'acoustic': [3, 3, 2, 1, 1, 1, 2, 2, 2, 1],
} satisfies Record<string, number[]>;

export type Preset = keyof typeof PRESETS;

/** The preset these bands are, if any. */
export const presetOf = (bands: number[]) =>
  (Object.keys(PRESETS) as Preset[]).find((preset) =>
    PRESETS[preset].every((gain, i) => gain === bands[i]),
  );
