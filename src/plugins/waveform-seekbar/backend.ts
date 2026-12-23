/**
 * Songs' audio: a hidden, muted YouTube Music window loads each song, and
 * we keep the audio its player loaded (the renderer then puts it together
 * and analyses it). One song at a time, the one playing first, then the
 * next one; its pieces are sent as they come (the playing song's waveform
 * is drawn as it loads).
 */
import { BrowserWindow } from 'electron';

import { createBackend } from '@/utils';

import {
  CANCEL_CAPTURE,
  CAPTURE_HOOK,
  captureAudio,
  type CapturedAudio,
  type CapturedPiece,
  capturedSince,
  type CaptureProgress,
  Rank,
  type RankValue,
} from './capture';
import { PRIORITY_CHANNEL, PROGRESS_CHANNEL, SOURCE_CHANNEL } from './channel';

import type { BackendContext } from '@/types/contexts';

/** Close the hidden window after this long without requests, in ms. */
const IDLE_CLOSE = 3 * 60_000;

let hidden: BrowserWindow | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const closeHidden = () => {
  hidden?.destroy();
  hidden = undefined;
};

/** How long a song may take to load whole, in ms. */
const CAPTURE_TIMEOUT = 90_000;
/** How often the pieces of the song loading are sent, in ms. */
const PROGRESS_EVERY = 1000;

type Send = BackendContext<never>['ipc']['send'];
type Result = CapturedAudio | null;

interface Job {
  videoId: string;
  rank: RankValue;
  done: ((audio: Result) => void)[];
}

/** Songs waiting to be loaded, soonest wanted first. */
const waiting: Job[] = [];
/** The song being loaded. */
let current: Job | undefined;

const sortWaiting = () => waiting.sort((a, b) => a.rank - b.rank);

const getHidden = async (main: BrowserWindow) => {
  if (hidden && !hidden.isDestroyed()) return hidden;
  hidden = new BrowserWindow({
    show: false,
    webPreferences: {
      session: main.webContents.session,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  hidden.webContents.setAudioMuted(true);
  // Before the page's player starts (and again on every reload).
  const window = hidden;
  window.webContents.on('dom-ready', () => {
    window.webContents.executeJavaScript(CAPTURE_HOOK).catch(() => {});
  });
  // (No song yet: each one is loaded afterwards, with the hook in place.)
  await window.loadURL('https://music.youtube.com/');
  await window.webContents.executeJavaScript(CAPTURE_HOOK);
  return window;
};

/** Load one song, sending its pieces as they come. */
const capture = async (main: BrowserWindow, send: Send, videoId: string) => {
  if (idleTimer) clearTimeout(idleTimer);
  let progress: ReturnType<typeof setInterval> | undefined;
  try {
    const window = await getHidden(main);
    let sent = 0;
    progress = setInterval(() => {
      window.webContents
        .executeJavaScript(capturedSince(videoId, sent))
        .then((pieces: CapturedPiece[]) => {
          if (!pieces.length) return;
          sent += pieces.length;
          send(PROGRESS_CHANNEL, { videoId, pieces } satisfies CaptureProgress);
        })
        .catch(() => {});
    }, PROGRESS_EVERY);
    return (await window.webContents.executeJavaScript(
      captureAudio(videoId, CAPTURE_TIMEOUT),
    )) as Result | 'cancelled';
  } catch (err) {
    console.warn('[waveform-seekbar]', err);
    closeHidden();
    return null;
  } finally {
    clearInterval(progress);
    idleTimer = setTimeout(closeHidden, IDLE_CLOSE);
  }
};

let working = false;
const work = async (main: BrowserWindow, send: Send) => {
  if (working) return;
  working = true;
  try {
    for (let job = waiting.shift(); job; job = waiting.shift()) {
      current = job;
      const audio = await capture(main, send, job.videoId);
      current = undefined;
      if (audio === 'cancelled') {
        // Something wanted sooner came: this one waits its turn again.
        waiting.push(job);
        sortWaiting();
        continue;
      }
      for (const done of job.done) done(audio);
    }
  } finally {
    working = false;
  }
};

/** Stop loading the current song (it waits its turn again). */
const preempt = () => {
  if (!hidden || hidden.isDestroyed()) return;
  hidden.webContents.executeJavaScript(CANCEL_CAPTURE).catch(() => {});
};

/**
 * Want `videoId` at least this soon. A new playing song sends the one
 * playing before (skipped while loading) to the back, a new next song the
 * one next before; whatever loads now gives way to anything wanted sooner.
 */
const rerank = (videoId: string, rank: RankValue) => {
  const jobs = current ? [current, ...waiting] : waiting;
  for (const job of jobs) {
    if (job.videoId === videoId) {
      job.rank = Math.min(job.rank, rank) as RankValue;
    } else if (rank <= Rank.Next && job.rank === rank) {
      job.rank = rank === Rank.Playing ? Rank.Skipped : Rank.Later;
    }
  }
  sortWaiting();
  if (current && current.videoId !== videoId && current.rank > rank) preempt();
};

const resolveSource = (
  main: BrowserWindow,
  send: Send,
  videoId: string,
  rank: RankValue,
) =>
  new Promise<Result>((resolve) => {
    const job =
      current?.videoId === videoId
        ? current
        : waiting.find((queued) => queued.videoId === videoId);
    if (job) job.done.push(resolve);
    else waiting.push({ videoId, rank: Rank.Skipped, done: [resolve] });
    rerank(videoId, rank);
    work(main, send).catch(() => {});
  });

export const backend = createBackend({
  start({ ipc, window }) {
    ipc.handle(SOURCE_CHANNEL, (videoId: string, rank: RankValue = Rank.Later) =>
      resolveSource(window, ipc.send, videoId, rank),
    );
    ipc.on(PRIORITY_CHANNEL, (videoId: string, rank: RankValue) =>
      rerank(videoId, rank),
    );
  },
  stop({ ipc }) {
    ipc.removeHandler(SOURCE_CHANNEL);
    for (const job of waiting.splice(0)) {
      for (const done of job.done) done(null);
    }
    if (idleTimer) clearTimeout(idleTimer);
    closeHidden();
  },
});
