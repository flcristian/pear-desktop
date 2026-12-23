import { t } from '@/i18n';
import { registerAutoDjControl } from '@/plugins/utils/renderer/auto-dj-control';
import { setSpeakerEqs } from '@/plugins/utils/renderer/speaker-sound';
import { steadyInterval } from '@/plugins/utils/renderer/steady-interval';
import { createPlugin } from '@/utils';

import { AutoDjSound } from './auto-dj';
import { AUTO_DJ_CHANNELS } from './auto-dj-channels';
import { AutoDjPanel, isAutoDjShortcut } from './auto-dj-panel';
import { type AutoDjAction, LocalSource } from './auto-dj-source';
import { startAutoDjWindow } from './auto-dj-window';
import { backend } from './backend';
import { filterAt, SoundChain } from './chain';
import { isToggleShortcut, SoundPanel } from './panel';
import { PlayerDashboard } from './player-dashboard';
import {
  DEFAULT_SOUND,
  heardSound,
  loadSettings,
  SETTINGS_VERSION,
} from './settings';

import type { Sound, SoundSettings } from './settings';
import type { MusicPlayer } from '@/types/music-player';

type SoundConfig = { enabled: boolean; sound: SoundSettings };

/**
 * What a sound adds to the lows (dB): the low knob, and the graphic EQ's
 * bands under 150 Hz on average.
 */
const userLows = (sound: Sound | undefined) => {
  if (!sound) return 0;
  const lows = sound.bands.slice(0, 3);
  return sound.bass + (lows.reduce((sum, gain) => sum + gain, 0) / lows.length);
};

/** How long after the last change it's saved, in ms. */
const SAVE_DELAY = 300;
/** How often the view's own window is sent what to show, in ms. */
const STREAM_EVERY = 33;
/** What the app's window hears from the view's own window. */
const VIEW_CHANNELS = [
  AUTO_DJ_CHANNELS.ready,
  AUTO_DJ_CHANNELS.closed,
  AUTO_DJ_CHANNELS.action,
];

/** Each speaker's own sound, for Extra speakers (none while it's off). */
const speakerEqs = (settings: SoundSettings) =>
  settings.on
    ? Object.fromEntries(
        Object.entries(settings.speakers).map(([id, sound]) => [
          id,
          { ...sound, filter: filterAt(sound.filter) },
        ]),
      )
    : {};

export default createPlugin<
  unknown,
  unknown,
  {
    chain?: SoundChain;
    autoDj?: AutoDjSound;
    autoDjPanel?: AutoDjPanel;
    dashboard?: PlayerDashboard;
    api?: MusicPlayer;
    panel?: SoundPanel;
    onKeyDown?: (event: KeyboardEvent) => void;
    saveTimer?: ReturnType<typeof setTimeout>;
    /** Streaming to the view's own window (it's open): how to stop it. */
    streaming?: () => void;
    unlog?: () => void;
    stopStream: () => void;
    teardown: () => void;
    /** The view's own window: show only the view (not started as usual). */
    ownWindow: () => void;
  },
  SoundConfig
>({
  name: () => t('plugins.sound.name'),
  description: () => t('plugins.sound.description'),
  restartNeeded: false,
  config: { enabled: true, sound: DEFAULT_SOUND },
  backend,
  renderer: {
    async start({ getConfig, setConfig, ipc }) {
      const config = await getConfig();
      // Started again without a stop (the app does that the first time
      // its settings are saved): one shortcut, one panel, one chain.
      this.teardown();
      for (const channel of VIEW_CHANNELS) ipc.removeAllListeners(channel);
      const settings = loadSettings(config.sound);
      const chain = new SoundChain();
      this.chain = chain;
      chain.set(heardSound(settings));
      chain.start();
      setSpeakerEqs(speakerEqs(settings));
      const autoDj = new AutoDjSound();
      this.autoDj = autoDj;
      autoDj.start();
      if (this.api) autoDj.setApi(this.api);
      autoDj.configure(settings);
      autoDj.set(settings.autoDj);
      autoDj.setUserLows(userLows(heardSound(settings)));
      this.panel = new SoundPanel(settings, (changed, fade) => {
        chain.set(heardSound(changed), fade);
        setSpeakerEqs(speakerEqs(changed));
        autoDj.configure(changed);
        autoDj.set(changed.autoDj);
        autoDj.setUserLows(userLows(heardSound(changed)));
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
          const sound = { ...changed, version: SETTINGS_VERSION };
          Promise.resolve(setConfig({ sound })).catch(console.warn);
        }, SAVE_DELAY);
      });
      const panel = this.panel;
      const source = new LocalSource(
        autoDj,
        () => panel.current,
        (patch) => panel.patch(patch),
      );
      // For other plugins (e.g. friends' controls in Listen Together).
      registerAutoDjControl(source);
      this.autoDjPanel = new AutoDjPanel(source, {
        popOut: () => {
          this.autoDjPanel?.close();
          ipc.send(AUTO_DJ_CHANNELS.open);
        },
      });
      // Under the song's image on the player page, while Auto DJ is on.
      this.dashboard = new PlayerDashboard(source);
      this.dashboard.start();
      // The view's own window: sent its past log, then what to show, live;
      // what's clicked there is done here.
      ipc.on(AUTO_DJ_CHANNELS.ready, () => {
        this.stopStream();
        ipc.send(AUTO_DJ_CHANNELS.log, source.log());
        this.unlog = source.onLog((event) =>
          ipc.send(AUTO_DJ_CHANNELS.log, [event]),
        );
        // On a worker's clock: this window is often covered by that one,
        // and a covered window's own timers run at a few per second.
        this.streaming = steadyInterval(
          () => ipc.send(AUTO_DJ_CHANNELS.snapshot, source.snapshot()),
          STREAM_EVERY,
        );
      });
      ipc.on(AUTO_DJ_CHANNELS.closed, () => this.stopStream());
      ipc.on(AUTO_DJ_CHANNELS.action, (action: AutoDjAction) =>
        source.act(action),
      );
      this.onKeyDown = (event) => {
        const sound = isToggleShortcut(event);
        if (!sound && !isAutoDjShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (sound) this.panel?.toggle();
        // Popped out: its window comes to the front.
        else if (this.streaming) ipc.send(AUTO_DJ_CHANNELS.open);
        else this.autoDjPanel?.toggle();
      };
      window.addEventListener('keydown', this.onKeyDown, true);
    },

    onPlayerApiReady(api) {
      this.api = api;
      this.autoDj?.setApi(api);
    },

    stop({ ipc }) {
      this.teardown();
      for (const channel of VIEW_CHANNELS) ipc.removeAllListeners(channel);
    },

    ownWindow() {
      startAutoDjWindow();
    },

    stopStream() {
      this.streaming?.();
      this.streaming = undefined;
      this.unlog?.();
      this.unlog = undefined;
    },

    teardown() {
      this.stopStream();
      if (this.onKeyDown) {
        window.removeEventListener('keydown', this.onKeyDown, true);
        this.onKeyDown = undefined;
      }
      this.panel?.close();
      this.autoDjPanel?.close();
      this.autoDjPanel = undefined;
      registerAutoDjControl(undefined);
      this.dashboard?.stop();
      this.dashboard = undefined;
      this.chain?.stop();
      setSpeakerEqs({});
      this.autoDj?.stop();
      this.autoDj = undefined;
      this.panel = undefined;
      this.chain = undefined;
    },
  },
});
