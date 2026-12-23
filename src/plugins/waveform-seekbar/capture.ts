/**
 * YouTube streams songs in pieces now (SABR): the stream URLs no longer say
 * a song's length or size, so a song can't be downloaded whole. Instead the
 * hidden window's player loads it, and we keep the audio it hands to its
 * SourceBuffer. Scripts for that window (run with `executeJavaScript`).
 */

/** A piece of audio a player appended (`init`: a stream starts with it). */
export interface CapturedPiece {
  bytes: Uint8Array;
  init: boolean;
}

/** The audio a player loaded for one song, in the order it came. */
export interface CapturedAudio {
  pieces: CapturedPiece[];
}

/** New pieces of the song being loaded (sent as they come). */
export interface CaptureProgress {
  videoId: string;
  pieces: CapturedPiece[];
}

/**
 * One stream per start of the audio (an init segment, then everything
 * after it, split anywhere). Usually one; more when the player started
 * over (e.g. another quality). Pieces before the first init are another
 * song's.
 */
export const streamsOf = (pieces: CapturedPiece[]) => {
  const streams: Uint8Array[][] = [];
  for (const piece of pieces) {
    if (piece.init) streams.push([piece.bytes]);
    else streams.at(-1)?.push(piece.bytes);
  }
  return streams.map((parts) => {
    const joined = new Uint8Array(
      parts.reduce((sum, part) => sum + part.length, 0),
    );
    let at = 0;
    for (const part of parts) {
      joined.set(part, at);
      at += part.length;
    }
    return joined;
  });
};

/**
 * Keeps every piece of audio the page's players append. Run on each page
 * load (again: nothing happens).
 */
export const CAPTURE_HOOK = `(() => {
  if (window.__ytmrCapture) return;
  const isInit = (b) =>
    (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) ||
    (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70);
  const hasAudio = (b) => {
    const text = new TextDecoder('latin1').decode(b.subarray(0, 4096));
    return text.includes('A_OPUS') || text.includes('A_VORBIS') || text.includes('soun');
  };
  const capture = (window.__ytmrCapture = { pieces: [], kinds: new WeakMap(), song: null, cancel: false });
  const append = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    try {
      const bytes = data instanceof ArrayBuffer
        ? new Uint8Array(data.slice(0))
        : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      const init = isInit(bytes);
      if (init) capture.kinds.set(this, hasAudio(bytes) ? 'audio' : 'video');
      if (capture.kinds.get(this) === 'audio') capture.pieces.push({ bytes, init });
    } catch {}
    return append.call(this, data);
  };
})()`;

/**
 * Has the player load all of `videoId` (muted), jumping ahead as soon as
 * it has a stretch so it loads the next one, and resolves with its audio
 * (`CapturedAudio`), null, or 'cancelled' (`CANCEL_CAPTURE`).
 */
export const captureAudio = (videoId: string, timeoutMs: number) => `(async (id, timeout) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const capture = window.__ytmrCapture;
  const api = () => document.querySelector('#movie_player');
  for (let i = 0; i < 300 && !api()?.getVideoData; i++) await wait(100);
  const player = api();
  if (!capture || !player?.getVideoData) return null;
  capture.pieces = [];
  capture.song = id;
  capture.cancel = false;
  if (player.getVideoData()?.video_id === id) {
    // Loaded already (its pieces are gone): load it again.
    player.loadVideoById(id, 0);
  } else {
    document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate', {
      bubbles: true, composed: true,
      detail: { endpoint: { watchEndpoint: { videoId: id } } },
    }));
  }
  const started = performance.now();
  let lastEnd = -1;
  let movedAt = 0;
  let done = false;
  while (performance.now() - started < timeout) {
    await wait(100);
    if (capture.cancel) break;
    const video = document.querySelector('video');
    if (player.getVideoData()?.video_id !== id || !video) continue;
    if (video.paused) player.playVideo();
    const length = player.getDuration();
    const ranges = video.buffered;
    if (!(length > 0) || !ranges.length) continue;
    const end = ranges.end(ranges.length - 1);
    if (end >= length - 1) { done = true; break; }
    const grew = end > lastEnd + 0.01;
    if (grew) lastEnd = end;
    // It only loads so far ahead of where it plays: go near the end of
    // what it has (right after each new stretch, or when it stalls).
    const since = performance.now() - movedAt;
    if (end - video.currentTime > 3 && (grew ? since > 250 : since > 700)) {
      player.seekTo(Math.max(0, end - 1.5), true);
      movedAt = performance.now();
    }
  }
  player.pauseVideo();
  const cancelled = capture.cancel;
  capture.song = null;
  capture.cancel = false;
  const pieces = capture.pieces;
  capture.pieces = [];
  if (cancelled) return 'cancelled';
  return done ? { pieces } : null;
})(${JSON.stringify(videoId)}, ${timeoutMs})`;

/** Stops loading the song being loaded (`captureAudio` gives 'cancelled'). */
export const CANCEL_CAPTURE = `(() => {
  if (window.__ytmrCapture?.song) window.__ytmrCapture.cancel = true;
})()`;

/**
 * How soon a song is wanted, loaded in this order: the one playing, the
 * next one, the others coming up, then songs skipped while loading.
 */
export const Rank = {
  Playing: 0,
  Next: 1,
  Later: 2,
  Skipped: 3,
} as const;
export type RankValue = (typeof Rank)[keyof typeof Rank];

/**
 * The pieces of `videoId` from `from` on, while it's being loaded (none
 * once it's done, or while another song is).
 */
export const capturedSince = (videoId: string, from: number) => `(() => {
  const capture = window.__ytmrCapture;
  if (!capture || capture.song !== ${JSON.stringify(videoId)}) return [];
  return capture.pieces.slice(${from});
})()`;
