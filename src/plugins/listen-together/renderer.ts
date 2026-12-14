/**
 * The app's side: it makes the sound, so it streams it (exactly what the
 * speakers get, Auto DJ's mixes and effects included) to each friend over
 * WebRTC, sends what everyone's page shows, and runs their controls.
 */
import {
  moveInQueue,
  queueRows,
  removeFromQueue,
  thumbnailOf,
  titleOf,
} from '@/plugins/seamless-crossfade/queue';
import { getAutoDjControl } from '@/plugins/utils/renderer/auto-dj-control';
import { getDjFeatures } from '@/plugins/utils/renderer/dj-registry';
import { innertube } from '@/plugins/utils/renderer/innertube';
import {
  onMasterBus,
  setSpeakerDelay,
  tapMasterOutput,
} from '@/plugins/utils/renderer/master-bus';
import { createRenderer } from '@/utils';

import { SEARCH_FILTERS, toPage } from './browse';
import { describe, notify, notifyPresence } from './notices';
import {
  ANSWER_CHANNEL,
  JOIN_CHANNEL,
  type Join,
  type Latency,
  LATENCY_CHANNEL,
  LEAVE_CHANNEL,
  OFFER_CHANNEL,
  type Presence,
  PRESENCE_CHANNEL,
  RADIO_CHANNEL,
  RADIO_DATA_CHANNEL,
  type Request,
  REQUEST_CHANNEL,
  RESPONSE_CHANNEL,
  type Signal,
  type State,
  STATE_CHANNEL,
} from './protocol';
import { startRadio } from './radio';
import { localAddresses, tuneOpus } from './sdp';

import type { ListenTogetherConfig } from './config';
import type { MusicPlayer } from '@/types/music-player';

const STATE_EVERY = 1000;
/** Queue rows sent at most (the playing one and after). */
const MAX_ROWS = 100;
/** How long to wait for the network addresses, in ms. */
const GATHER_TIMEOUT = 3000;
const BITRATE = 256_000;
/** Kept on top of the slowest friend's delay, in seconds. */
const SYNC_MARGIN = 0.02;
/** Smaller changes in the shared delay are ignored (no constant gliding). */
const SYNC_STEP = 0.015;

type Params = Record<string, unknown>;

const str = (params: Params, name: string) => {
  const value = params[name];
  if (typeof value !== 'string' || !value) throw new Error(`Missing "${name}"`);
  return value;
};
const optStr = (params: Params, name: string) => {
  const value = params[name];
  return typeof value === 'string' && value ? value : undefined;
};
const num = (params: Params, name: string) => {
  const value = params[name];
  if (typeof value !== 'number') throw new Error(`Missing "${name}"`);
  return value;
};

const features = () => {
  const dj = getDjFeatures();
  if (!dj) throw new Error('Seamless Crossfade is not running');
  return dj;
};

const clickButton = (selector: string) => {
  const button = document.querySelector<HTMLElement>(selector);
  if (!button) throw new Error('Player button not found');
  button.click();
};

/** Once every address is known (or it took too long). */
const gathered = (peer: RTCPeerConnection) =>
  new Promise<void>((resolve) => {
    if (peer.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, GATHER_TIMEOUT);
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    });
  });

let api: MusicPlayer | undefined;
let stateTimer: ReturnType<typeof setInterval> | undefined;
const peers = new Map<string, RTCPeerConnection>();
let output: Promise<MediaStream> | undefined;
let mixContext: AudioContext | undefined;
/** How far behind each friend hears the stream, in seconds. */
const latencies = new Map<string, number>();
/** What everyone's sound lines up to (none: nobody's listening). */
let sync: number | undefined;

/** From the mix to this computer's speakers, in seconds (the delay aside). */
const hostLatency = () =>
  (mixContext?.outputLatency ?? 0) + (mixContext?.baseLatency ?? 0);

/**
 * Line everyone up to the slowest friend: the speakers here are held back
 * to match, the faster friends' pages hold theirs (they get `sync`).
 */
const resync = () => {
  if (!latencies.size) {
    sync = undefined;
    setSpeakerDelay(0);
    return;
  }
  const host = hostLatency();
  const target = Math.max(host, ...latencies.values()) + SYNC_MARGIN;
  if (sync !== undefined && Math.abs(target - sync) < SYNC_STEP) return;
  sync = target;
  setSpeakerDelay(target - host);
};
/** Plain audio is wanted (by friends outside the network). */
let radioOn = false;
let stopRadio: (() => void) | undefined;
let untap: (() => void) | undefined;
let unlisten: (() => void) | undefined;

/** What the speakers get, as a stream (set up the first time it's asked for). */
/**
 * A soft clipper: straight up to `KNEE`, then rounding off to full scale
 * (the encoder clips hard what goes past it).
 */
const KNEE = 0.85;
const softClip = (context: BaseAudioContext) => {
  const shaper = context.createWaveShaper();
  const points = 4097;
  const curve = new Float32Array(new ArrayBuffer(points * 4));
  for (let i = 0; i < points; i++) {
    const x = ((i / (points - 1)) * 2) - 1;
    const over = Math.abs(x) - KNEE;
    const y =
      over <= 0
        ? Math.abs(x)
        : KNEE + ((1 - KNEE) * Math.tanh(over / (1 - KNEE)));
    curve[i] = Math.sign(x) * y;
  }
  shaper.curve = curve;
  shaper.oversample = '4x';
  return shaper;
};

/**
 * What the speakers get, as a stream (set up the first time it's asked
 * for). Through its own limiter and soft clipper: mixes (two songs, the
 * risers) peak past full scale, which the speakers may round off but the
 * stream's encoder clips, harshly.
 */
const mixStream = () =>
  (output ??= new Promise<MediaStream>((resolve) => {
    unlisten = onMasterBus((context) => {
      mixContext = context as AudioContext;
      const limiter = mixContext.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.15;
      const destination = mixContext.createMediaStreamDestination();
      destination.channelCount = 2;
      limiter.connect(softClip(mixContext)).connect(destination);
      untap?.();
      untap = tapMasterOutput(limiter);
      resolve(destination.stream);
    });
  }));

const closePeer = (client: string) => {
  peers.get(client)?.close();
  peers.delete(client);
  if (latencies.delete(client)) resync();
};

const createMethods = (player: MusicPlayer) => ({
  toggle: () => {
    if (document.querySelector('video')?.paused) player.playVideo();
    else player.pauseVideo();
  },
  next: () => clickButton('.next-button'),
  previous: () => clickButton('.previous-button'),

  remove: (params: Params) => {
    const playing = player.getVideoData()?.video_id;
    if (!removeFromQueue(num(params, 'index'), str(params, 'videoId'), playing)) {
      throw new Error('The queue changed: try again');
    }
  },
  move: (params: Params) => {
    const playing = player.getVideoData()?.video_id;
    const moved = moveInQueue(
      num(params, 'index'),
      str(params, 'videoId'),
      num(params, 'to'),
      playing,
    );
    if (!moved) throw new Error('The queue changed: try again');
  },
  play_next: (params: Params) =>
    features().enqueue(str(params, 'videoId'), { start: 0 }, 'next'),
  add: (params: Params) =>
    features().enqueue(str(params, 'videoId'), { start: 0 }, 'end'),
  play: (params: Params) =>
    features().play(str(params, 'videoId'), { start: 0 }),

  // Pages to look at, as YouTube Music shows them (only reading: friends
  // can't like songs or change playlists).
  browse: async (params: Params) => {
    const next = optStr(params, 'next');
    if (next) return toPage(await innertube('browse', { continuation: next }));
    const params_ = optStr(params, 'params');
    return toPage(
      await innertube('browse', {
        browseId: str(params, 'browseId'),
        ...(params_ ? { params: params_ } : {}),
      }),
    );
  },
  search: async (params: Params) => {
    const next = optStr(params, 'next');
    if (next) return toPage(await innertube('search', { continuation: next }));
    const filter = SEARCH_FILTERS[optStr(params, 'filter') ?? ''];
    return toPage(
      await innertube('search', {
        query: str(params, 'query'),
        ...(filter ? { params: filter } : {}),
      }),
    );
  },

  auto_dj: (params: Params) => {
    const control = getAutoDjControl();
    if (!control) throw new Error('Auto DJ is not available');
    control.act({ type: 'change', patch: { autoDj: params.on === true } });
  },
  load_playlist: (params: Params) => {
    const control = getAutoDjControl();
    if (!control) throw new Error('Auto DJ is not available');
    control.act({ type: 'load-playlist', playlistId: str(params, 'playlistId') });
  },
});

let methods: ReturnType<typeof createMethods> | undefined;

const state = (player: MusicPlayer): State => {
  const data = player.getVideoData();
  const videoId = data?.video_id;
  const control = getAutoDjControl();
  const status = getDjFeatures()?.autoDjStatus();
  const next = status?.next;
  return {
    playing: videoId
      ? {
          videoId,
          title: data.title ?? '',
          artist: data.author ?? '',
          thumbnail: thumbnailOf(videoId),
          time: player.getCurrentTime(),
          duration: player.getDuration(),
          paused: document.querySelector('video')?.paused ?? true,
        }
      : undefined,
    sync,
    queue: queueRows(videoId)
      .slice(0, MAX_ROWS)
      .map((row) => ({
        index: row.index,
        videoId: row.ids[0],
        title: row.title,
        artist: row.artist,
        thumbnail: row.thumbnail,
        length: row.length,
        playing: row.playing,
        autoplay: row.autoplay,
      })),
    autoDj: {
      available: !!control,
      on: !!control?.settings().autoDj,
      playlists: control?.playlists() ?? [],
      next: next && (next.title ?? titleOf(next.videoId)),
    },
  };
};

export const renderer = createRenderer<unknown, ListenTogetherConfig>({
  start({ ipc }) {
    ipc.on(JOIN_CHANNEL, async ({ client, address }: Join) => {
      closePeer(client);
      // On the same network: no STUN / TURN needed.
      const peer = new RTCPeerConnection({ iceServers: [] });
      peers.set(client, peer);
      const stream = await mixStream();
      if (peers.get(client) !== peer) return;
      for (const track of stream.getAudioTracks()) {
        const sender = peer.addTrack(track, stream);
        peer.addEventListener('connectionstatechange', () => {
          if (peer.connectionState !== 'connected') return;
          const parameters = sender.getParameters();
          for (const encoding of parameters.encodings ?? []) {
            encoding.maxBitrate = BITRATE;
          }
          sender.setParameters(parameters).catch(() => {});
        });
      }
      peer.addEventListener('connectionstatechange', () => {
        if (['failed', 'closed'].includes(peer.connectionState)) {
          if (peers.get(client) === peer) peers.delete(client);
        }
      });
      await peer.setLocalDescription(await peer.createOffer());
      await gathered(peer);
      if (peers.get(client) !== peer) return;
      const sdp = localAddresses(
        tuneOpus(peer.localDescription?.sdp ?? ''),
        address,
      );
      const offer: Signal = { client, sdp };
      ipc.send(OFFER_CHANNEL, offer);
    });

    ipc.on(ANSWER_CHANNEL, ({ client, sdp }: Signal) => {
      peers
        .get(client)
        ?.setRemoteDescription({ type: 'answer', sdp: tuneOpus(sdp) })
        .catch((err: unknown) => console.warn('[listen-together]', err));
    });

    ipc.on(LEAVE_CHANNEL, (client: string) => closePeer(client));

    ipc.on(RADIO_CHANNEL, async (on: boolean) => {
      radioOn = on;
      if (!on) {
        stopRadio?.();
        stopRadio = undefined;
        return;
      }
      const stream = await mixStream();
      if (!radioOn || stopRadio) return;
      stopRadio = startRadio(stream, (data) =>
        ipc.send(RADIO_DATA_CHANNEL, data),
      );
    });

    ipc.on(LATENCY_CHANNEL, ({ client, seconds }: Latency) => {
      if (!peers.has(client)) return;
      latencies.set(client, seconds);
      resync();
    });

    ipc.on(PRESENCE_CHANNEL, (presence: Presence) => notifyPresence(presence));

    ipc.on(REQUEST_CHANNEL, (request: Request) => {
      const respond = (response: { result?: unknown; error?: string }) =>
        ipc.send(RESPONSE_CHANNEL, { id: request.id, ...response });
      const method: ((params: Params) => unknown) | undefined =
        methods?.[request.method as keyof typeof methods];
      if (!methods) {
        respond({ error: 'The player is not ready yet' });
        return;
      }
      if (!method) {
        respond({ error: `Unknown control: ${request.method}` });
        return;
      }
      const message = describe(request);
      Promise.resolve()
        .then(() => method(request.params ?? {}))
        .then((result) => {
          respond({ result });
          if (message) notify(message);
        })
        .catch((err: unknown) =>
          respond({ error: err instanceof Error ? err.message : String(err) }),
        );
    });
  },

  onPlayerApiReady(player, { ipc }) {
    api = player;
    methods = createMethods(player);
    stateTimer = setInterval(() => {
      if (api) ipc.send(STATE_CHANNEL, state(api));
    }, STATE_EVERY);
  },

  stop({ ipc }) {
    for (const channel of [
      JOIN_CHANNEL,
      ANSWER_CHANNEL,
      LEAVE_CHANNEL,
      LATENCY_CHANNEL,
      PRESENCE_CHANNEL,
      RADIO_CHANNEL,
      REQUEST_CHANNEL,
    ]) {
      ipc.removeAllListeners(channel);
    }
    clearInterval(stateTimer);
    radioOn = false;
    stopRadio?.();
    stopRadio = undefined;
    for (const client of [...peers.keys()]) closePeer(client);
    latencies.clear();
    sync = undefined;
    setSpeakerDelay(0);
    untap?.();
    untap = undefined;
    mixContext = undefined;
    unlisten?.();
    unlisten = undefined;
    output = undefined;
    methods = undefined;
    api = undefined;
  },
});
