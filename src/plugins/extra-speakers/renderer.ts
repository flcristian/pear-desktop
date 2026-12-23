import { t } from '@/i18n';
import {
  onMasterBus,
  setMainOutputDelay,
  setMainOutputInsert,
} from '@/plugins/utils/renderer/master-bus';
import {
  EqStage,
  isFlatEq,
  MAIN_SPEAKER,
  onSpeakerEqs,
  setActiveSpeakers,
  type SpeakerEq,
} from '@/plugins/utils/renderer/speaker-sound';
import { createRenderer } from '@/utils';

import {
  calibrate,
  type CalibrationTarget,
  findMicrophone,
  MAX_SPEAKERS,
} from './calibrate';
import {
  type ExtraSpeakersConfig,
  newSpeaker,
  OPEN_CHANNEL,
  type SpeakerSettings,
} from './config';
import { latencyOf, Output } from './output';
import { type Calibration, type PanelView, SpeakersPanel } from './panel';

import type { MusicPlayer } from '@/types/music-player';

/** How long after the last change it's saved, in ms. */
const SAVE_DELAY = 300;
/** Not speakers of their own: whichever one the system picked. */
const ALIASES = new Set(['default', 'communications']);
/** Synced: how often the speakers' own latencies are read again, in ms. */
const SYNC_EVERY = 5000;
/**
 * …and how often each speaker's way is timed again, in ms: each speaker
 * runs on its own clock, so they slowly drift apart; caught early, before
 * it can be heard.
 */
const MEASURE_EVERY = 15_000;
/** Synced: a delay moves only if it's off by more than this, in seconds. */
const SYNC_SLACK = 0.005;
/** Not calibrated: on someone's head (bursts in their ears; the mic can't hear them). */
const WORN = /headphone|airpods|buds|headset/i;
/** The player's state while it plays. */
const PLAYING = 1;

let config: ExtraSpeakersConfig | undefined;
let context: AudioContext | undefined;
let devices: MediaDeviceInfo[] = [];
/** The app's own output's id (it plays already: never played again). */
let mainId: string | undefined;
const outputs = new Map<string, Output>();
const errors = new Map<string, string>();
/** The delays in use, in seconds: the app's own output's, by id. */
let mainHeld = 0;
const held = new Map<string, number>();
let panel: SpeakersPanel | undefined;
let unlisten: (() => void) | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let syncTimer: ReturnType<typeof setInterval> | undefined;
let measureTimer: ReturnType<typeof setInterval> | undefined;
let save: (() => void) | undefined;
let player: MusicPlayer | undefined;
let calibration: Calibration | undefined;
/** Each speaker's own sound (the sound panel's), by id. */
let speakerEqs: Record<string, SpeakerEq> = {};
/** The app's own output's own sound, while it changes something. */
let mainEq: EqStage | undefined;
let unlistenEqs: (() => void) | undefined;

/** Where the app's own sound goes: its context's device, or the system's. */
const findMain = () => {
  const sinkId = (context as { sinkId?: unknown } | undefined)?.sinkId;
  if (typeof sinkId === 'string' && sinkId && !ALIASES.has(sinkId)) {
    return sinkId;
  }
  // The system's: named "Default - <its name>".
  const fallback = devices.find((device) => device.deviceId === 'default');
  const name = fallback?.label.replace(/^Default - /, '');
  return devices.find(
    (device) => !ALIASES.has(device.deviceId) && device.label === name,
  )?.deviceId;
};

/** A speaker's settings: by its id, or by its name if its id changed. */
const settingsOf = (device: MediaDeviceInfo): SpeakerSettings => {
  const speakers = config!.speakers;
  let settings = speakers[device.deviceId];
  if (!settings) {
    const old = Object.entries(speakers).find(
      ([id, saved]) =>
        saved.label === device.label &&
        !devices.some((other) => other.deviceId === id),
    );
    if (old) {
      delete speakers[old[0]];
      settings = old[1];
    }
  }
  settings ??= newSpeaker(device.label);
  settings.label = device.label;
  speakers[device.deviceId] = settings;
  return settings;
};

const others = () =>
  devices.filter(
    (device) => !ALIASES.has(device.deviceId) && device.deviceId !== mainId,
  );

/** How late a speaker itself plays, as heard (seconds), if it was. */
const heardOf = (id: string | undefined) => {
  const ms = id === undefined ? undefined : config?.heard?.[id];
  return ms === undefined ? undefined : ms / 1000;
};

/** How late the app's own output plays (heard, else as it reports). */
const mainLatency = () => context && (heardOf(mainId) ?? latencyOf(context));

const toMs = (seconds: number | undefined) =>
  seconds === undefined ? undefined : Math.round(seconds * 1000);

const view = (): PanelView => ({
  autoSync: config?.autoSync ?? true,
  main: devices.find((device) => device.deviceId === mainId)?.label,
  mainDelay: config?.mainDelay ?? 0,
  mainOffset: config?.mainOffset ?? 0,
  mainSynced: config?.mainSynced ?? false,
  mainLatency: toMs(mainLatency()),
  mainHeard: heardOf(mainId) !== undefined,
  calibration,
  speakers: others().map((device) => ({
    id: device.deviceId,
    label: device.label,
    settings: settingsOf(device),
    latency: toMs(
      outputs.get(device.deviceId)?.latency(heardOf(device.deviceId)),
    ),
    heard: heardOf(device.deviceId) !== undefined,
    error: errors.get(device.deviceId),
  })),
});

/** Hold a speaker back by this long, unless it's close to it already. */
const hold = (id: string | undefined, seconds: number, slack: number) => {
  const now = id === undefined ? mainHeld : held.get(id);
  if (now !== undefined && Math.abs(now - seconds) <= slack) return;
  if (id === undefined) {
    mainHeld = seconds;
    setMainOutputDelay(seconds);
  } else {
    held.set(id, seconds);
    outputs.get(id)?.setDelay(seconds);
  }
};

/**
 * Hold every speaker back so all of them play the app's sound at the
 * same moment as the latest one: from how late each one plays (measured),
 * moved by hand if asked. By hand: the delays as set.
 */
const align = (slack = SYNC_SLACK) => {
  if (!config) return;
  if (!config.autoSync || !context) {
    hold(undefined, config.mainDelay / 1000, 0);
    for (const [id] of outputs) {
      hold(id, (config.speakers[id]?.delay ?? 0) / 1000, 0);
    }
    return;
  }
  // How late each one plays, moved by hand (later: as if it were sooner).
  const mainMoved = config.mainOffset / 1000;
  const late = new Map<string | undefined, number>([
    [undefined, (mainLatency() ?? 0) - mainMoved],
  ]);
  for (const [id, output] of outputs) {
    const latency = output.latency(heardOf(id));
    if (latency === undefined) continue;
    const moved = (config.speakers[id]?.offset ?? 0) / 1000;
    late.set(id, latency - moved);
  }
  const latest = Math.max(...late.values());
  for (const [id, seconds] of late) hold(id, latest - seconds, slack);
};

/** Time each speaker's way again, then line them up. */
const measure = async (only?: Output) => {
  const targets = only ? [only] : [...outputs.values()];
  for (const output of targets) {
    await output.measure().catch(console.warn);
  }
  align();
  panel?.showLatencies(view());
};

/**
 * Hear how late each speaker really plays, with the Mac's mic (the music
 * paused meanwhile), and line them up from that from now on.
 */
const calibrateNow = async () => {
  if (!config || !context || calibration?.state === 'running') return;
  const show = (state: Calibration) => {
    calibration = state;
    panel?.update(view());
  };
  const microphone = await findMicrophone();
  if (!microphone) {
    show({ state: 'no-mic' });
    return;
  }
  show({ state: 'running' });
  const wasPlaying = player?.getPlayerState() === PLAYING;
  player?.pauseVideo();
  try {
    // Each speaker's way first: what's heard is the way, then the speaker.
    for (const output of outputs.values()) {
      if (output.route === undefined) await output.measure();
    }
    const names = new Map<string, string>();
    const targets: CalibrationTarget[] = [];
    if (mainId) {
      targets.push({ id: mainId, input: context.destination });
      names.set(
        mainId,
        devices.find((d) => d.deviceId === mainId)?.label ?? '',
      );
    }
    for (const [id, output] of outputs) {
      const label = config.speakers[id]?.label ?? '';
      if (WORN.test(label) || targets.length >= MAX_SPEAKERS) continue;
      targets.push({ id, input: output.input });
      names.set(id, label);
    }
    const late = await calibrate(context, targets, microphone);
    const heard: string[] = [];
    const missed: string[] = [];
    config.heard ??= {};
    for (const target of targets) {
      const total = late.get(target.id);
      const name = names.get(target.id) ?? '';
      if (total === undefined) {
        missed.push(name);
        continue;
      }
      const route =
        target.id === mainId ? 0 : (outputs.get(target.id)?.route ?? 0);
      config.heard[target.id] = Math.round(Math.max(0, total - route) * 1000);
      heard.push(name);
    }
    changed();
    show({ state: 'done', heard, missed });
  } catch (error) {
    show({
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (wasPlaying) player?.playVideo();
  }
};

/** Play on every ticked speaker that's there, and on no other. */
const sync = () => {
  if (!config) return;
  const wanted = new Set(
    others()
      .filter((device) => settingsOf(device).on)
      .map((device) => device.deviceId),
  );
  for (const [id, output] of outputs) {
    if (wanted.has(id)) continue;
    output.stop();
    outputs.delete(id);
    held.delete(id);
  }
  if (context) {
    for (const id of wanted) {
      const settings = config.speakers[id];
      const playing = outputs.get(id);
      if (playing) {
        playing.setVolume(settings.volume);
        continue;
      }
      errors.delete(id);
      const failed = (error: unknown) => {
        errors.set(id, error instanceof Error ? error.message : String(error));
        panel?.update(view());
      };
      try {
        const output = new Output(context, id, settings.volume, failed);
        outputs.set(id, output);
        if (config.autoSync) measure(output).catch(console.warn);
      } catch (error) {
        failed(error);
      }
    }
  }
  // Set by hand: right away.
  align(config.autoSync ? SYNC_SLACK : 0);
  showSpeakers();
};

/**
 * Tell the sound panel which speakers play (a tab each), and give each its
 * own sound. With no extra speaker, none: the app's own output then just
 * has everyone's sound.
 */
const showSpeakers = () => {
  const extra = others().filter((device) => outputs.has(device.deviceId));
  setActiveSpeakers(
    extra.length
      ? [
          {
            id: MAIN_SPEAKER,
            label:
              devices.find((device) => device.deviceId === mainId)?.label ||
              t('plugins.extra-speakers.panel.main-unknown'),
          },
          ...extra.map((device) => ({ id: device.deviceId, label: device.label })),
        ]
      : [],
  );
  applyEqs(extra.length > 0);
};

/** Each playing speaker's own sound (`any`: extra speakers play). */
const applyEqs = (any: boolean) => {
  for (const [id, output] of outputs) output.setEq(speakerEqs[id]);
  const eq = any ? speakerEqs[MAIN_SPEAKER] : undefined;
  if (!context || !eq || isFlatEq(eq)) {
    if (mainEq) {
      setMainOutputInsert(undefined);
      mainEq.disconnect();
      mainEq = undefined;
    }
    return;
  }
  if (!mainEq) {
    mainEq = new EqStage(context);
    setMainOutputInsert(mainEq);
  }
  mainEq.set(eq);
};

const refresh = async () => {
  const all = await navigator.mediaDevices.enumerateDevices();
  devices = all.filter((device) => device.kind === 'audiooutput');
  mainId = findMain();
  sync();
  panel?.update(view());
};

const onDeviceChange = () => {
  refresh().catch(console.warn);
};

const changed = () => {
  sync();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save?.(), SAVE_DELAY);
};

const teardown = () => {
  unlisten?.();
  unlisten = undefined;
  clearInterval(syncTimer);
  clearInterval(measureTimer);
  navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
  for (const output of outputs.values()) output.stop();
  outputs.clear();
  held.clear();
  errors.clear();
  panel?.close();
  panel = undefined;
  mainHeld = 0;
  setMainOutputDelay(0);
  unlistenEqs?.();
  unlistenEqs = undefined;
  setActiveSpeakers([]);
  if (mainEq) {
    setMainOutputInsert(undefined);
    mainEq.disconnect();
    mainEq = undefined;
  }
};

export const renderer = createRenderer<unknown, ExtraSpeakersConfig>({
  async start({ getConfig, setConfig, ipc }) {
    // Started again without a stop (the app does that the first time its
    // settings are saved): one of each.
    teardown();
    ipc.removeAllListeners(OPEN_CHANNEL);
    config = structuredClone(await getConfig());
    save = () => {
      if (!config) return;
      const { autoSync, mainDelay, mainOffset, mainSynced, speakers, heard } =
        config;
      Promise.resolve(
        setConfig({
          autoSync,
          mainDelay,
          mainOffset,
          mainSynced,
          speakers,
          heard,
        }),
      ).catch(console.warn);
    };
    panel = new SpeakersPanel({
      calibrate: () => {
        calibrateNow().catch(console.warn);
      },
      autoSync: (on) => {
        if (!config) return;
        config.autoSync = on;
        changed();
        if (on) measure().catch(console.warn);
        panel?.update(view());
      },
      main: (patch) => {
        if (!config) return;
        Object.assign(config, patch);
        changed();
        // Moved to the other side.
        if ('mainSynced' in patch) panel?.update(view());
      },
      speaker: (id, patch) => {
        const settings = config?.speakers[id];
        if (!settings) return;
        Object.assign(settings, patch);
        changed();
        // Ticked or unticked, or moved to the other side: redrawn.
        if ('on' in patch || 'synced' in patch) panel?.update(view());
      },
    });
    ipc.on(OPEN_CHANNEL, () => panel?.toggle(view()));
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
    // A speaker's own latency can change (another codec, another route).
    syncTimer = setInterval(() => {
      align();
      panel?.showLatencies(view());
    }, SYNC_EVERY);
    measureTimer = setInterval(() => {
      if (config?.autoSync) measure().catch(console.warn);
    }, MEASURE_EVERY);
    unlisten = onMasterBus((busContext) => {
      context = busContext as AudioContext;
      // (A new bus: the old one's nodes are gone with it.)
      mainEq = undefined;
      refresh().catch(console.warn);
    });
    unlistenEqs = onSpeakerEqs((eqs) => {
      speakerEqs = eqs;
      applyEqs(outputs.size > 0);
    });
    await refresh();
  },

  onPlayerApiReady(api) {
    player = api;
  },

  stop({ ipc }) {
    clearTimeout(saveTimer);
    save?.();
    teardown();
    ipc.removeAllListeners(OPEN_CHANNEL);
    config = undefined;
  },
});
