/**
 * Auto DJ (the songs): every song plays for a while around its best part,
 * its edges on phrase starts, then mixes into the queued song that fits it
 * best (DJ shuffle picks that song and the transition), until turned off.
 * It goes back and forth when an upcoming song's tempo matches: a stretch
 * of the playing song, one of the other, then the playing song's best part
 * that didn't play (A → B → A, then on as usual). Matching songs can also
 * be picked by hand from the Auto DJ view (next, or back and forth).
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
/** Going back is decided this far (s) into the playing song's part… */
const DECIDE_AFTER = 5;
/** …with at least this long (s) left of its first stretch. */
const DECIDE_LEFT = 25;
/** Each part of a back-and-forth (A, B) plays at most this long (s). */
const SEGMENT = 60;
/**
 * The part gone back to keeps at least this far (s) from what already
 * played (before or after it)…
 */
const BACK_GAP = 8;
/** …and plays at least this long (s). */
const BACK_MIN = 20;
/** Tempos this close (ratio, half / double time too) go back and forth. */
const BACK_TEMPO = MATCH_TEMPO;
/** Going back and forth by hand needs this long (s) left of the first stretch. */
const MANUAL_LEFT = 10;
/** The matching songs shown are worked out at most this often (ms). */
const MATCHES_EVERY = 500;
/** Songs played between two back-and-forths, at least. */
const BACK_EVERY = 2;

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

/** Going back to `a` (from `part`) after `b`. */
interface BackAndForth {
  a: string;
  b: string;
  part: Interval;
  /** Planned while `a` plays; queued once `b` plays. */
  queued: boolean;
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
  private options: AutoDjOptions = { backAndForth: true, queueOnly: false };
  /** Songs that played while it's on (not picked or suggested again). */
  private readonly played = new Set<string>();
  private matchesCache?: { at: number; value: AutoDjMatch[] };
  private back?: BackAndForth;
  /** The song going back was last decided for (decided once per song). */
  private backDecided?: string;
  /** Songs already in a back-and-forth (each once). */
  private readonly paired = new Set<string>();
  /** Songs played since the last back-and-forth ended. */
  private sinceBack = Infinity;
  private lastSong?: string;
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
    if (!options.backAndForth) this.cancelBack(true);
    if (this.running) countAutoplay(!options.queueOnly);
  }

  start() {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.check(), CHECK_EVERY);
    // Your queue keeps its order: it mixes into whatever comes next.
    this.shuffle.reorder = false;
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
            back:
              !!this.back?.queued &&
              versionsOf(next).includes(this.back.a),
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
    this.shuffle.reorder = true;
    for (const videoId of this.planned.keys()) this.parts.unschedule(videoId);
    this.planned.clear();
    this.pending.clear();
    this.startOf.clear();
    this.lastPick = undefined;
    this.cancelBack(false);
    this.backDecided = undefined;
    this.paired.clear();
    this.sinceBack = Infinity;
    this.lastSong = undefined;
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
      // (Again for a song gone back to: its later part.)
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
    // DJ shuffle (not reordering) analyses what's queued (new songs too,
    // e.g. autoplay's) and picks the transition into the next one. (Not all
    // of autoplay's dozens: each is a download to analyse.)
    this.shuffle.include([playing, ...upcoming.slice(0, LOOKAHEAD)]);
    this.endPlaying(playing);
    this.followBack(
      playing,
      upcoming.slice(0, LOOKAHEAD),
      this.candidates(playing, upcoming),
    );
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

  /**
   * Going back: decide it near the playing song's mix out, queue the song
   * gone back to once the next one plays, and let go when it's done (or
   * something else plays).
   */
  private followBack(
    playing: string,
    upcoming: string[],
    candidates: string[],
  ) {
    const next = upcoming[0];
    const same = (a: string, b: string) => versionsOf(a).includes(b);
    if (playing !== this.lastSong) {
      this.lastSong = playing;
      this.sinceBack++;
    }
    const back = this.back;
    if (back) {
      if (!back.queued && same(playing, back.b)) {
        back.queued = true;
        const from = tempoOf(back.b);
        const to = tempoOf(back.a);
        if (!from || !to) {
          this.cancelBack(true);
          return;
        }
        // A's next song is chosen again when it's back.
        this.shuffle.release(back.a);
        this.planned.set(back.a, { part: back.part, snapped: true });
        this.parts.enqueueNext(back.a, back.part, transitionBetween(from, to));
        logAutoDj(
          t(key('back-queued'), {
            title: this.nameOf(back.a),
            time: clockTime(back.part.start),
          }),
        );
        return;
      }
      if (back.queued && same(playing, back.a)) {
        // Back on it: done, on as usual from here.
        this.shuffle.release(back.b);
        this.back = undefined;
        this.sinceBack = 0;
        return;
      }
      const expected = back.queued ? back.b : back.a;
      if (!same(playing, expected)) this.cancelBack(true);
      return;
    }
    if (!this.options.backAndForth || !next) return;
    if (this.backDecided === playing) return;
    const duration = this.api.getDuration();
    const now = this.api.getCurrentTime();
    const from = this.partStart(playing);
    if (!(duration > 0) || now - from < DECIDE_AFTER) return;
    const a = tempoOf(playing);
    // Not analysed yet: look again in a moment.
    if (!a) return;
    this.backDecided = playing;
    if (this.sinceBack < BACK_EVERY) return;
    // Its part, shortened to a first stretch (a chorus, about).
    const end = this.parts.partEnd(playing) ?? duration;
    const length = this.partLength();
    const segment = Math.min(length, SEGMENT);
    let cut = Math.min(end, Math.max(now + DECIDE_LEFT, from + segment));
    cut = snapPart(a, { start: 0, end: cut }).end ?? cut;
    if (cut - now < DECIDE_LEFT - 5) return;
    const title = titleOf(playing) ?? this.api.getVideoData()?.title ?? playing;
    const skip = (reason: string, values: Record<string, string> = {}) =>
      logAutoDj(
        t(key('back-skip'), {
          title,
          reason: t(key(`back-why.${reason}`), values),
        }),
      );
    if (this.paired.has(playing)) {
      skip('used');
      return;
    }
    // The song to go back from: the next one if its tempo matches, else the
    // closest match coming up (keys that fit preferred), brought up next.
    const matches = this.matchesFor(playing, candidates).filter(
      (match) => !this.paired.has(match.videoId),
    );
    const pick = matches.find((match) => match.videoId === next) ?? matches[0];
    if (!pick) {
      skip('tempo', { bpm: String(Math.round(a.bpm)) });
      return;
    }
    this.planBack(playing, pick.videoId, cut);
  }

  /**
   * Go back and forth with `b`: the playing song until `cut`, then a
   * stretch of `b`, then back to the playing song's best part that didn't
   * play.
   */
  private planBack(playing: string, b: string, cut: number) {
    const a = tempoOf(playing);
    const bTempo = tempoOf(b);
    if (!a || !bTempo) return;
    const duration = this.api.getDuration();
    const from = this.partStart(playing);
    const end = this.parts.partEnd(playing) ?? duration;
    const length = this.partLength();
    const segment = Math.min(length, SEGMENT);
    const next = upcomingSongs(playing)[0]?.[0];
    const title = titleOf(playing) ?? this.api.getVideoData()?.title ?? playing;
    loadReplayGraph(playing)
      .then((graph) => {
        if (!graph || !this.running || this.back) return;
        if (this.api.getVideoData()?.video_id !== playing) return;
        // Its best part that won't have played: before or after this one.
        const played = { start: from - BACK_GAP, end: cut + BACK_GAP };
        const seconds = Math.max(
          BACK_MIN,
          Math.min(segment, duration - NEAR_END - BACK_MIN),
        );
        const start = bestPartStart(graph, duration, seconds, 0, played);
        const overlaps = start < played.end && start + BACK_MIN > played.start;
        if (overlaps || start + BACK_MIN > duration - NEAR_END) {
          logAutoDj(
            t(key('back-skip'), {
              title,
              reason: t(key('back-why.no-part')),
            }),
          );
          return;
        }
        // Back for the usual length (on from there as usual), not into what
        // already played, nor to the song's very end.
        let part: Interval = { start, end: start + length };
        if (start < played.start) {
          part.end = Math.min(part.end!, played.start + BACK_GAP);
        }
        if (part.end! > duration - NEAR_END) part = { start };
        part = snapPart(a, part);
        // A: just its first stretch now.
        if (cut < end - 1) this.parts.setPartEnd(cut);
        // B: a stretch of its own, brought up next if it isn't.
        const bStart = this.planned.get(b)?.part.start ?? 0;
        const bPart = snapPart(bTempo, { start: bStart, end: bStart + segment });
        this.bringNext(playing, b, bPart, transitionBetween(a, bTempo));
        if (b !== next) {
          logAutoDj(
            t(key('back-bring'), {
              title: this.nameOf(b),
              bpm: String(Math.round(bTempo.bpm)),
            }),
          );
        }
        this.back = { a: playing, b, part, queued: false };
        this.paired.add(playing).add(b);
        // A's next song is B, and B's is A: DJ shuffle leaves them alone.
        this.shuffle.hold(playing);
        this.shuffle.hold(b);
        logAutoDj(
          t(key('back-planned'), {
            title,
            next: this.nameOf(b),
            cut: clockTime(cut),
            time: clockTime(part.start),
          }),
        );
      })
      .catch(() => {});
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
        if (!tempoMatches(a, tempo, BACK_TEMPO)) return [];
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
      canBack: this.running && !this.back,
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
    this.cancelBack(true);
    this.matchesCache = undefined;
    logAutoDj(t(key('loaded'), { count: String(ids.length) }));
  }

  /** Take every song after the playing one out of the queue. */
  clearQueue() {
    const playing = this.api.getVideoData()?.video_id;
    if (!playing) return;
    // Going back and forth needs the queue: off.
    this.cancelBack(true);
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
    // A back-and-forth not under way yet gives way.
    if (this.back && !this.back.queued) this.cancelBack(true);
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

  /** Go back and forth with `videoId` now (picked by hand). */
  backAndForthWith(videoId: string) {
    const playing = this.api.getVideoData()?.video_id;
    if (!playing || !this.running || this.back) return;
    const a = tempoOf(playing);
    if (!a || !tempoOf(videoId)) return;
    const duration = this.api.getDuration();
    const now = this.api.getCurrentTime();
    const from = this.partStart(playing);
    const end = this.parts.partEnd(playing) ?? duration;
    const segment = Math.min(this.partLength(), SEGMENT);
    let cut = Math.min(end, Math.max(now + DECIDE_LEFT, from + segment));
    cut = snapPart(a, { start: 0, end: cut }).end ?? cut;
    if (cut - now < MANUAL_LEFT) {
      logAutoDj(
        t(key('back-skip'), {
          title: titleOf(playing) ?? playing,
          reason: t(key('back-why.late')),
        }),
      );
      return;
    }
    this.backDecided = playing;
    this.planBack(playing, videoId, cut);
  }

  /** Not going back after all (`log`: say so). */
  private cancelBack(log: boolean) {
    const back = this.back;
    if (!back) return;
    this.back = undefined;
    this.shuffle.release(back.a);
    this.shuffle.release(back.b);
    if (log) {
      logAutoDj(t(key('back-off'), { title: this.nameOf(back.a) }));
    }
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
        // Given an end meanwhile (its part's, or going back and forth): kept.
        if (this.parts.partEnd(playing) !== undefined) return;
        const back = this.back;
        if (back && (back.a === playing || back.b === playing)) return;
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
