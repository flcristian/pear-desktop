/** How one extra speaker plays the app's sound. */
export interface SpeakerSettings {
  /** Its name when last seen (to find it again if its id changes). */
  label: string;
  /** Plays the app's sound. */
  on: boolean;
  /** Held back by this long, in ms (when not synced automatically). */
  delay: number;
  /** Synced automatically: played this much later (ms, may be negative). */
  offset?: number;
  /** In percent. */
  volume: number;
  /** Grouped with the others that sound together: they move together. */
  synced?: boolean;
}

export interface ExtraSpeakersConfig {
  enabled: boolean;
  /** Line the speakers up from how late each one plays (measured). */
  autoSync: boolean;
  /** The app's own output held back by this long, in ms (not synced). */
  mainDelay: number;
  /** Synced: the app's own output played this much later (ms). */
  mainOffset: number;
  /** The app's own output is in the group that moves together. */
  mainSynced: boolean;
  /** By device id. */
  speakers: Record<string, SpeakerSettings>;
  /**
   * How late each speaker itself plays, as the mic heard it (ms, by device
   * id; the app's own output too). Not there: as the speaker reports it.
   */
  heard: Record<string, number>;
}

export const defaultConfig: ExtraSpeakersConfig = {
  enabled: true,
  autoSync: true,
  mainDelay: 0,
  mainOffset: 0,
  mainSynced: false,
  speakers: {},
  heard: {},
};

/** The longest any speaker can be held back, in ms. */
export const MAX_DELAY = 3000;
/** Synced: the most a speaker can be moved by hand, either way, in ms. */
export const MAX_OFFSET = 500;

export const newSpeaker = (label: string): SpeakerSettings => ({
  label,
  on: false,
  delay: 0,
  offset: 0,
  volume: 100,
});

/** The menu asks the window to open (or close) the panel. */
export const OPEN_CHANNEL = 'extra-speakers:open';
/** Opens and closes the panel. */
export const SHORTCUT = 'CmdOrCtrl+Shift+B';
