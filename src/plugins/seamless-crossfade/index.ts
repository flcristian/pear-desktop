import { t } from '@/i18n';
import { registerSettingsSection } from '@/plugins/utils/renderer/custom-settings';
import { registerDjFeatures } from '@/plugins/utils/renderer/dj-registry';
import { keepQueueMenusFromDragging } from '@/plugins/utils/renderer/queue-drag';
import { watchVideo } from '@/plugins/utils/renderer/video-watcher';
import { createPlugin } from '@/utils';

import { AutoDj, tempoOf } from './auto-dj';
import { BestPartsPlaylist } from './best-parts-playlist';
import { Crossfader } from './crossfader';
import { DjShuffle } from './dj-shuffle';
import { Leveler } from './leveler';
import { MirrorManager } from './mirror';
import { PlayFrom } from './play-from';
import { versionsOf, watchHandNext } from './queue';
import { RowButtons } from './row-buttons';
import {
  defaultConfig,
  type SeamlessCrossfadeConfig,
  STYLE_LENGTHS,
  type TransitionStyle,
} from './settings';
import { renderSettings } from './settings-section';
import { TransitionView } from './transition-view';

import type { MusicPlayer } from '@/types/music-player';

export type { SeamlessCrossfadeConfig } from './settings';

export default createPlugin<
  unknown,
  unknown,
  {
    config: SeamlessCrossfadeConfig;
    mirrors?: MirrorManager;
    api?: MusicPlayer;
    crossfader?: Crossfader;
    playFrom?: PlayFrom;
    bestParts?: BestPartsPlaylist;
    unregisterSettings?: () => void;
    saveConfig?: (changes: Partial<SeamlessCrossfadeConfig>) => void;
    unwatchVideo?: () => void;
    unwatchHandNext?: () => void;
    leveler?: Leveler;
    djShuffle?: DjShuffle;
    transitionView?: TransitionView;
    autoDj?: AutoDj;
    rowButtons?: RowButtons;
    unkeepMenus?: () => void;
  },
  SeamlessCrossfadeConfig
>({
  name: () => t('plugins.seamless-crossfade.name'),
  description: () => t('plugins.seamless-crossfade.description'),
  // MediaSource hooks are installed once and can't be cleanly removed.
  restartNeeded: true,
  config: defaultConfig,

  renderer: {
    config: defaultConfig,

    async start({ getConfig, setConfig }) {
      // Hook MediaSource first, before yielding, to catch it as early as possible.
      this.mirrors = new MirrorManager(
        () => document.querySelector('video')?.currentTime ?? 0,
      );
      this.mirrors.install();
      this.config = { ...defaultConfig, ...(await getConfig()) };

      // Settings live in the shared custom-settings modal (Cmd+Shift+.).
      this.unregisterSettings = registerSettingsSection({
        id: 'seamless-crossfade',
        title: () => t('plugins.seamless-crossfade.name'),
        render: (container) =>
          renderSettings(container, this.config, (changes) =>
            this.saveConfig?.(changes),
          ),
      });
      this.saveConfig = (changes) => {
        this.config = { ...this.config, ...changes };
        Promise.resolve(setConfig(changes)).catch(() => {});
      };
    },

    onConfigChange(newConfig) {
      this.config = { ...defaultConfig, ...newConfig };
    },

    onPlayerApiReady(api) {
      this.api = api;
      const video = document.querySelector<HTMLVideoElement>('video');
      if (!video || !this.mirrors) return;

      this.crossfader = new Crossfader(
        api,
        video,
        this.mirrors,
        // Auto DJ mixes every song change (whatever crossfade is set to).
        () =>
          this.autoDj?.running
            ? { ...this.config, autoEnabled: true, manualEnabled: true }
            : this.config,
      );
      this.crossfader.attach();
      this.transitionView = new TransitionView(
        this.crossfader,
        api,
        () => this.config.transitionView,
        (transitionView) => this.saveConfig?.({ transitionView }),
      );
      this.transitionView.start();

      // "Play from…" in song menus.
      this.playFrom = new PlayFrom(
        api,
        (startAt, override, videoId) =>
          this.crossfader?.prepareJump(
            this.config.jumpDuration,
            startAt,
            override,
            videoId,
          ),
        () => this.config.askOnPlay,
        () => this.config.bestPartLength,
      );
      this.playFrom.autoDjOn = () => !!this.autoDj?.running;
      this.playFrom.install();
      const songs = this.playFrom;
      this.rowButtons = new RowButtons((videoId, position) =>
        songs.enqueueSong(videoId, { start: 0 }, position),
      );
      this.rowButtons.install();
      this.unkeepMenus = keepQueueMenusFromDragging();
      const parts = this.playFrom;
      this.bestParts = new BestPartsPlaylist({
        schedule: (entries, titles) => parts.startBestParts(entries, titles),
        play: (videoId, interval) => parts.play(videoId, interval),
        playNext: (videoId, interval) =>
          parts.enqueueSong(videoId, interval, 'INSERT_AFTER_CURRENT_VIDEO'),
        partLength: () => this.config.bestPartLength,
        songCount: () =>
          this.config.bestPartsAll ? undefined : this.config.bestPartsSongs,
        djShuffle: (videoIds) => this.djShuffle?.start(videoIds),
      });
      this.djShuffle = new DjShuffle(
        api,
        (videoId) => parts.intervalEnd(videoId),
        (videoId, transition) => {
          parts.suggestTransition(videoId, transition);
          this.autoDj?.notePick(videoId, transition);
        },
      );
      // Styles chosen in Auto DJ's view for the change into a song: Auto DJ
      // still picks how long it lasts (and where it starts).
      const stylePrefs = new Map<string, TransitionStyle>();
      const preferredStyle = (videoId: string) =>
        versionsOf(videoId)
          .map((id) => stylePrefs.get(id))
          .find((style) => style !== undefined);
      this.autoDj = new AutoDj(
        api,
        {
          schedule: (videoId, interval) => parts.schedulePart(videoId, interval),
          unschedule: (videoId) => parts.unschedulePart(videoId),
          partEnd: (videoId) => parts.intervalEnd(videoId),
          setPartEnd: (end) => parts.setPartEnd(end),
          transitionFor: (videoId) => this.crossfader?.transitionFor?.(videoId, false),
          chosenTransition: (videoId) =>
            parts.chosenTransition(videoId) || !!preferredStyle(videoId),
          lead: () => this.crossfader?.transitionLead(),
          suggest: (videoId, transition) =>
            parts.suggestTransition(videoId, transition),
          enqueueNext: (videoId, interval, transition) =>
            parts.enqueueSong(
              videoId,
              interval,
              'INSERT_AFTER_CURRENT_VIDEO',
              transition,
            ),
        },
        this.djShuffle,
        () => this.config.bestPartLength,
      );
      this.bestParts.install();
      const bestParts = this.bestParts;
      parts.onPlaylistPlay = (playlistId, endpoint, anchor) =>
        bestParts.openMenu(playlistId, endpoint, anchor);
      this.crossfader.scheduledStart = (videoId) =>
        this.playFrom?.scheduledStart(videoId);
      this.crossfader.partStart = (videoId) => {
        const part = this.playFrom?.currentPart();
        return part && this.api?.getVideoData()?.video_id === videoId
          ? part.start
          : undefined;
      };
      this.crossfader.intervalEnd = (videoId) =>
        this.playFrom?.intervalEnd(videoId);
      this.leveler = new Leveler(
        api,
        () => this.config.loudnessMatching,
        () => this.playFrom?.currentPart(),
      );
      const leveler = this.leveler;
      this.crossfader.handOff = (audio) => leveler.handOff(audio);
      this.crossfader.shape = (element, shape) => leveler.shape(element, shape);
      this.crossfader.loopOut = (element, after, length) =>
        leveler.loop(element, after, length);
      this.crossfader.holdLoop = (element, held) => leveler.hold(element, held);
      this.crossfader.fireworks = (seconds, volume) =>
        leveler.fireworks(seconds, volume);
      this.mirrors.onDispose = (audio) => leveler.release(audio);
      // Auto DJ picks every transition (from the two songs, as they mix)
      // but one chosen in "Play from…"; with a style chosen in its view,
      // it picks that style's length.
      const crossfader = this.crossfader;
      this.crossfader.transitionFor = (videoId, consume) => {
        const autoDj = this.autoDj;
        const outgoing = crossfader.playingId;
        const handPicked = parts.chosenTransition(videoId);
        const style = handPicked ? undefined : preferredStyle(videoId);
        if (consume) for (const id of versionsOf(videoId)) stylePrefs.delete(id);
        const picked =
          autoDj?.running && outgoing && !handPicked
            ? (autoDj.pickTransition(outgoing, videoId, style) ??
              (style && { style, length: STYLE_LENGTHS[style].value }))
            : undefined;
        const chosen = parts.transitionFor(videoId, consume);
        if (!picked) return chosen;
        if (consume) autoDj?.notePick(videoId, picked);
        return picked;
      };
      this.crossfader.wantsDrop = (videoId) => parts.wantsDrop(videoId);
      this.crossfader.startNextAt = (videoId, start) =>
        parts.startNextAt(videoId, start);
      this.mirrors.onMirror = (audio) => leveler.prepare(audio);
      const playingMirror = this.mirrors.current;
      if (playingMirror) leveler.prepare(playingMirror.audio);

      // For the MCP bridge (and other plugins).
      const playFrom = this.playFrom;
      registerDjFeatures({
        play: (videoId, interval) => playFrom.play(videoId, interval),
        enqueue: (videoId, interval, position) =>
          playFrom.enqueueSong(
            videoId,
            interval,
            position === 'next'
              ? 'INSERT_AFTER_CURRENT_VIDEO'
              : 'INSERT_AT_END',
          ),
        currentPart: () => playFrom.currentPart(),
        transitionLead: () => this.crossfader?.transitionLead(),
        upcomingTransition: () => this.crossfader?.upcomingTransition(),
        runningTransition: () => this.crossfader?.runningTransition(),
        chooseTransition: (videoId, style) => {
          if (!this.crossfader?.replan()) return false;
          for (const id of versionsOf(videoId)) stylePrefs.delete(id);
          if (style) stylePrefs.set(videoId, style);
          return true;
        },
        setPartEnd: (end) => playFrom.setPartEnd(end),
        getCrossfadeConfig: () => this.config,
        setCrossfadeConfig: (changes) => this.saveConfig?.(changes),
        setAutoDj: (on) => (on ? this.autoDj?.start() : this.autoDj?.stop()),
        autoDjRunning: () => !!this.autoDj?.running,
        autoDjStatus: () => this.autoDj?.status() ?? {},
        setAutoDjOptions: (options) => this.autoDj?.setOptions(options),
        autoDjMatches: () => this.autoDj?.matches() ?? [],
        autoDjPlayNext: (videoId) => this.autoDj?.playNext(videoId),
        clearQueue: () => this.autoDj?.clearQueue(),
        loadPlaylist: (playlistId) => this.autoDj?.loadPlaylist(playlistId),
        tempoOf,
      });

      this.unwatchHandNext = watchHandNext();
      this.unwatchVideo = watchVideo((current) => {
        this.crossfader?.setVideo(current);
        this.playFrom?.setVideo(current);
        this.leveler?.setVideo(current);
      });
    },

    stop() {
      this.unwatchVideo?.();
      this.unwatchHandNext?.();
      this.leveler?.stop();
      registerDjFeatures(undefined);
      this.unregisterSettings?.();
      this.crossfader?.detach();
      this.playFrom?.uninstall();
      this.rowButtons?.uninstall();
      this.unkeepMenus?.();
      this.bestParts?.uninstall();
      this.autoDj?.stop();
      this.djShuffle?.stop();
      this.transitionView?.stop();
    },
  },
});
