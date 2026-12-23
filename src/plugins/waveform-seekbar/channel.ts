/** IPC channel: renderer asks the main process for a song's audio. */
export const SOURCE_CHANNEL = 'waveform-seekbar:source';
/** IPC channel: a song asked for already should be loaded next. */
export const PRIORITY_CHANNEL = 'waveform-seekbar:priority';
/** IPC channel: new pieces of the song loading (`CaptureProgress`). */
export const PROGRESS_CHANNEL = 'waveform-seekbar:progress';
