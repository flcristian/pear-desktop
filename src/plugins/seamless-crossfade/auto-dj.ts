/**
 * Auto DJ (the songs): every song plays for a while around its best part,
 * its edges on phrase starts, then mixes into the queued song that fits it
 * best by tempo, key and energy (DJ shuffle moves that song up next and
 * picks the transition), until turned off. Matching songs can also be
 * picked by hand from the Auto DJ view.
 * The live filter / EQ moves are the sound panel's (`sound/auto-dj.ts`).
 */
import { t } from '@/i18n';
import {
  type AutoDjMatch,
  type AutoDjOptions,
  type AutoDjSong,
  type AutoDjStatus,
  clockTime,
  logAutoDj,
  MATCH_TEMPO,
} from '@/plugins/utils/renderer/dj-registry';
import { queueDrag } from '@/plugins/utils/renderer/queue-drag';
import { keysFit, tempoCache } from '@/plugins/waveform-seekbar/tempo';

import { bestPartStart, loadReplayGraph } from './best-part';
import { playlistTracks, replaceUpNext } from './best-parts-playlist';
import {
  type DjShuffle,
  tempoGap,
  tempoMatches,
  transitionBetween,
} from './dj-shuffle';
import { snapPart } from './part-snap';
import {
  clearUpNext,
  countAutoplay,
  dropLaterCopies,
  moveToNext,
  queuedSongs,
  thumbnailOf,
  titleOf,
  upcomingSongs,
  versionsOf,
} from './queue';

import type { Interval } from './play-from';
import type { TransitionOverride, TransitionStyle } from './settings';
import type { MusicPlayer } from '@/types/music-player';

/** How often the queue and the playing song are looked at, in ms. */
const CHECK_EVERY = 2000;
/** Upcoming songs given a part ahead of time. */
const LOOKAHEAD = 12;
/** The playing song is cut short no sooner than this (s) from now. */
const MIN_LEFT = 25;
/** …and plays at least this long (s) from now when its best part is over. */
const OVERTIME = 45;
/** Never end this close (s) to a song's real end (let it end itself). */
const NEAR_END = 10;
/** The matching songs shown are worked out at most this often (ms). */
const MATCHES_EVERY = 500;

export interface AutoDjParts {
  schedule: (videoId: string, interval: Interval) => void;
  unschedule: (videoId: string) => void;
  /** Where the playing song ends, if a part of it plays. */
  partEnd: (videoId: string) => number | undefined;
  setPartEnd: (end: number | undefined) => void;
  /** The transition picked into this song, if any (not used up). */
  transitionFor: (videoId: string) => TransitionOverride | undefined;
  /** Whether the transition into this song was chosen by hand. */
  chosenTransition: (videoId: string) => boolean;
  /** How long before the playing song's end the mix starts (s). */
  lead: () => number | undefined;
  /** Mix into this song like so (when it comes next). */
  suggest: (videoId: string, transition: TransitionOverride) => void;
  /** Queue this part of a song after the playing one, mixed into like so. */
  enqueueNext: (
    videoId: string,
    interval: Interval,
    transition: TransitionOverride,
  ) => void;
}

const key = (name: string) => `plugins.sound.auto-dj.log.${name}`;
const styleName = (style: string) =>
  t(`plugins.seamless-crossfade.settings.style.${style}`);

/** A song's length from its replay graph (evenly spaced points). */
const lengthOf = (graph: { at: number }[]) => {
  if (graph.length < 2) return undefined;
  const last = graph[graph.length - 1].at;
  return last + (last - graph[graph.length - 2].at);
};

export const tempoOf = (videoId: string) => {
  for (const id of versionsOf(videoId)) {
    const tempo = tempoCache.get(id);
    if (tempo) return tempo;
  }
  return undefined;
};

export class AutoDj {
  private timer?: ReturnType<typeof setInterval>;
  /** Songs given a part (and whether it's on phrases yet). */
  private readonly planned = new Map<string, { part: Interval; snapped: boolean }>();
  /** Being worked out. */
  private readonly pending = new Set<string>();
  /** The playing song, once given its end. */
  private ended?: string;
  /** The last next-song pick logged (so a repeat isn't). */
  private lastPick?: string;
  private options: AutoDjOptions = { queueOnly: false, picksNext: true };
  /** Songs that played while it's on (not picked or suggested again). */
  private readonly played = new Set<string>();
  private matchesCache?: { at: number; value: AutoDjMatch[] };
  /** The song a next one was picked for by hand (DJ shuffle leaves it). */
  private chosenAfter?: string;

  constructor(
    private readonly api: MusicPlayer,
    private readonly parts: AutoDjParts,
    private readonly shuffle: DjShuffle,
    /** How long each song plays (s). */
    private readonly partLength: () => number,
  ) {
    shuffle.skip = (videoId) => this.played.has(videoId);
  }

  get running() {
    return this.timer !== undefined;
  }

  setOptions(options: AutoDjOptions) {
    this.options = options;
    this.shuffle.reorder = options.picksNext;
    if (this.running) countAutoplay(!options.queueOnly);
  }

  start() {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.check(), CHECK_EVERY);
    countAutoplay(!this.options.queueOnly);
    logAutoDj(t(key('on')));
    this.check();
  }

  /**
   * How to mix from `outgoing` into `incoming` (every change while it's
   * on: the next song, Next, Play now / next): from their tempo, key and
   * energy. Either not analysed yet: none (the settings' transition).
   * With `style` (chosen by hand), only its length.
   */
  pickTransition(
    outgoing: string,
    incoming: string,
    style?: TransitionStyle,
  ): TransitionOverride | undefined {
    const from = tempoOf(outgoing);
    const to = tempoOf(incoming);
    return from && to ? transitionBetween(from, to, style) : undefined;
  }

  /** DJ shuffle picked the next song (and how to mix into it). */
  notePick(videoId: string, transition: TransitionOverride) {
    if (!this.running) return;
    const pick = `${videoId}/${transition.style}`;
    if (pick === this.lastPick) return;
    this.lastPick = pick;
    const playing = this.api.getVideoData()?.video_id;
    const from = playing ? tempoOf(playing) : undefined;
    const to = tempoOf(videoId);
    const match =
      from && to
        ? ` (${Math.round(from.bpm)}→${Math.round(to.bpm)} BPM${
            from.key && to.key ? `, ${from.key.camelot}→${to.key.camelot}` : ''
          })`
        : '';
    logAutoDj(
      t(key('pick'), {
        title: titleOf(videoId) ?? videoId,
        style: styleName(transition.style),
        seconds: transition.length.toFixed(0),
      }) + match,
    );
  }

  /** What it's doing, for the Auto DJ view. */
  status(): AutoDjStatus {
    const song = (videoId: string, title?: string): AutoDjSong => {
      const tempo = tempoOf(videoId);
      return {
        videoId,
        title: title ?? titleOf(videoId),
        bpm: tempo?.bpm,
        camelot: tempo?.key?.camelot,
        key: tempo?.key?.name,
      };
    };
    const data = this.api.getVideoData();
    const playing = data?.video_id;
    if (!playing) return {};
    const duration = this.api.getDuration();
    const end = this.parts.partEnd(playing);
    const lead = this.parts.lead();
    const songEnd = end ?? duration;
    const next = upcomingSongs(playing)[0]?.[0];
    const plan = next ? this.planned.get(next) : undefined;
    return {
      playing: {
        ...song(playing, data?.title),
        time: this.api.getCurrentTime(),
        duration,
        start: this.partStart(playing),
        end,
        mixAt:
          lead !== undefined && songEnd > 0 ? songEnd - lead : undefined,
      },
      next: next
        ? {
            ...song(next),
            transition: this.parts.transitionFor(next),
            chosen: this.parts.chosenTransition(next),
            startAt: plan?.part.start,
          }
        : undefined,
    };
  }

  /** Where the playing song's part started (0: the whole song). */
  private partStart(videoId: string) {
    return this.startOf.get(videoId) ?? 0;
  }

  private readonly startOf = new Map<string, number>();

  stop() {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.shuffle.stop();
    for (const videoId of this.planned.keys()) this.parts.unschedule(videoId);
    this.planned.clear();
    this.pending.clear();
    this.startOf.clear();
    this.lastPick = undefined;
    this.chosenAfter = undefined;
    this.played.clear();
    this.matchesCache = undefined;
    countAutoplay(true);
    logAutoDj(t(key('off')));
    // The playing song plays out.
    if (this.ended && this.api.getVideoData()?.video_id === this.ended) {
      this.parts.setPartEnd(undefined);
    }
    this.ended = undefined;
  }

  private check() {
    const playing = this.api.getVideoData()?.video_id;
    // (Not while a queue row is held: changes would make it land wrong.)
    if (!playing || queueDrag()) return;
    // Its part was used; if it's queued again, it's planned again.
    for (const id of versionsOf(playing)) {
      const plan = this.planned.get(id);
      if (plan) this.startOf.set(playing, plan.part.start);
      this.planned.delete(id);
    }
    if (this.chosenAfter && this.chosenAfter !== playing) {
      this.shuffle.release(this.chosenAfter);
      this.chosenAfter = undefined;
    }
    for (const id of versionsOf(playing)) this.played.add(id);
    // The next song (however it got there) isn't queued again later on.
    dropLaterCopies(playing);
    const upcoming = upcomingSongs(playing).map((ids) => ids[0]);
    // DJ shuffle analyses what's queued (new songs too, e.g. autoplay's),
    // moves the best match up next and picks the transition into it. (Not
    // all of autoplay's dozens: each is a download to analyse.)
    this.shuffle.include([playing, ...upcoming.slice(0, LOOKAHEAD)]);
    this.endPlaying(playing);
    for (const videoId of upcoming.slice(0, LOOKAHEAD)) this.plan(videoId);
    // The next song's part onto phrases, once its tempo is known.
    const next = upcoming[0];
    const plan = next && this.planned.get(next);
    const tempo = next && tempoOf(next);
    if (plan && !plan.snapped && tempo) {
      plan.snapped = true;
      plan.part = snapPart(tempo, plan.part);
      this.parts.schedule(next, plan.part);
    }
  }

  /** `b` (this part of it) after the playing song, mixed into like so. */
  private bringNext(
    playing: string,
    b: string,
    part: Interval,
    transition: TransitionOverride,
  ) {
    if (b === upcomingSongs(playing)[0]?.[0] || moveToNext(b, playing)) {
      this.parts.suggest(b, transition);
      this.parts.schedule(b, part);
    } else {
      // (Autoplay's: added after the playing song.)
      this.parts.enqueueNext(b, part, transition);
    }
    this.planned.set(b, { part, snapped: true });
  }

  /** Upcoming songs whose tempo matches the playing one's, best first. */
  private matchesFor(playing: string, upcoming: string[]) {
    const a = tempoOf(playing);
    if (!a) return [];
    return upcoming
      .flatMap((videoId) => {
        const tempo = tempoOf(videoId);
        if (!tempo || versionsOf(playing).includes(videoId)) return [];
        if (!tempoMatches(a, tempo, MATCH_TEMPO)) return [];
        const fits = !a.key || !tempo.key || keysFit(a.key, tempo.key);
        const gap = tempoGap(a, tempo);
        return [{ videoId, tempo, gap, fits, score: gap + (fits ? 0 : 0.05) }];
      })
      .sort((x, y) => x.score - y.score);
  }

  private nameOf(videoId: string) {
    return titleOf(videoId) ?? videoId;
  }

  /** The queued songs it may pick or suggest (none that played already). */
  private candidates(playing: string, upcoming: string[]) {
    const mine = versionsOf(playing);
    return upcoming
      .slice(0, LOOKAHEAD)
      .filter((id) => !this.played.has(id) && !mine.includes(id));
  }

  /** Queued songs (not autoplay's) that match the playing one, for the view. */
  matches(): AutoDjMatch[] {
    const cached = this.matchesCache;
    if (cached && Date.now() - cached.at < MATCHES_EVERY) return cached.value;
    const playing = this.api.getVideoData()?.video_id;
    if (!playing) return [];
    const found = this.matchesFor(
      playing,
      this.candidates(
        playing,
        queuedSongs(playing).map((ids) => ids[0]),
      ),
    );
    const next = upcomingSongs(playing)[0]?.[0];
    const value = found.map((match) => ({
      videoId: match.videoId,
      title: this.nameOf(match.videoId),
      bpm: match.tempo.bpm,
      camelot: match.tempo.key?.camelot,
      key: match.tempo.key?.name,
      gap: match.gap,
      keyFits: match.fits,
      next: match.videoId === next,
      thumbnail: thumbnailOf(match.videoId),
    }));
    this.matchesCache = { at: Date.now(), value };
    return value;
  }

  /**
   * Put a playlist's songs in the queue after the playing song (in place
   * of what was queued), leaving out the ones that played already.
   */
  async loadPlaylist(playlistId: string) {
    const playing = this.api.getVideoData()?.video_id;
    const skip = new Set([...this.played, ...(playing ? versionsOf(playing) : [])]);
    const tracks = await playlistTracks(playlistId);
    const ids = tracks
      .map((track) => track.videoId)
      .filter((id) => !skip.has(id));
    if (!ids.length || !(await replaceUpNext(ids))) return;
    this.matchesCache = undefined;
    logAutoDj(t(key('loaded'), { count: String(ids.length) }));
  }

  /** Take every song after the playing one out of the queue. */
  clearQueue() {
    const playing = this.api.getVideoData()?.video_id;
    if (!playing) return;
    if (this.chosenAfter) this.shuffle.release(this.chosenAfter);
    this.chosenAfter = undefined;
    const count = clearUpNext(playing);
    logAutoDj(t(key('cleared'), { count: String(count) }));
  }

  /** Mix into `videoId` after the playing song (picked by hand). */
  playNext(videoId: string) {
    const playing = this.api.getVideoData()?.video_id;
    if (!playing || !this.running) return;
    this.chooseNext(playing, videoId, 'chosen');
  }

  /** `videoId` comes next (its best part), mixed into as its tempo suits. */
  private chooseNext(playing: string, videoId: string, logAs: string) {
    const a = tempoOf(playing);
    const b = tempoOf(videoId);
    if (!a || !b) return;
    if (this.chosenAfter) this.shuffle.release(this.chosenAfter);
    this.chosenAfter = playing;
    // DJ shuffle doesn't pick another next song.
    this.shuffle.hold(playing);
    const title = this.nameOf(videoId);
    const bring = (part: Interval) => {
      if (this.api.getVideoData()?.video_id !== playing) return;
      this.bringNext(playing, videoId, part, transitionBetween(a, b));
      logAutoDj(t(key(logAs), { title }));
    };
    const planned = this.planned.get(videoId)?.part;
    if (planned) {
      bring(planned);
      return;
    }
    // Not planned (the playlist's): its best part, worked out now.
    const length = this.partLength();
    loadReplayGraph(videoId)
      .then((graph) => {
        const duration = graph && lengthOf(graph);
        const start =
          graph && duration ? bestPartStart(graph, duration, length) : 0;
        let part: Interval = { start, end: start + length };
        if (duration && part.end! > duration - NEAR_END) part = { start };
        bring(snapPart(b, part));
      })
      .catch(() => bring(snapPart(b, { start: 0, end: length })));
  }

  /** Cut the playing song short (once), if it has no end yet. */
  private endPlaying(playing: string) {
    if (this.ended === playing) return;
    const duration = this.api.getDuration();
    if (!(duration > 0)) return;
    this.ended = playing;
    if (this.parts.partEnd(playing) !== undefined) return;
    const now = this.api.getCurrentTime();
    const length = this.partLength();
    loadReplayGraph(playing)
      .then((graph) => {
        if (this.api.getVideoData()?.video_id !== playing || !this.running) {
          return;
        }
        // Given an end meanwhile (its part's): kept.
        if (this.parts.partEnd(playing) !== undefined) return;
        const start = graph ? bestPartStart(graph, duration, length) : now;
        let end = start + length;
        if (end < now + MIN_LEFT) end = now + OVERTIME;
        const tempo = tempoOf(playing);
        if (tempo) end = snapPart(tempo, { start: 0, end }).end ?? end;
        if (end > duration - NEAR_END) return;
        this.parts.setPartEnd(end);
        logAutoDj(
          t(key('mix-out'), {
            title: this.api.getVideoData()?.title ?? playing,
            time: clockTime(end),
          }),
        );
      })
      .catch(() => {});
  }

  /** Work out an upcoming song's part (once). */
  private plan(videoId: string) {
    if (this.planned.has(videoId) || this.pending.has(videoId)) return;
    this.pending.add(videoId);
    const length = this.partLength();
    loadReplayGraph(videoId)
      .then((graph) => {
        this.pending.delete(videoId);
        if (!this.running) return;
        const duration = graph && lengthOf(graph);
        // Without replay data: from the start, for the usual length.
        const start =
          graph && duration ? bestPartStart(graph, duration, length) : 0;
        let part: Interval = { start, end: start + length };
        if (duration && part.end! > duration - NEAR_END) part = { start };
        const tempo = tempoOf(videoId);
        const snapped = !!tempo;
        if (tempo) part = snapPart(tempo, part);
        this.planned.set(videoId, { part, snapped });
        this.parts.schedule(videoId, part);
      })
      .catch(() => this.pending.delete(videoId));
  }
}
