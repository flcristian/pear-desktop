/**
 * The server friends' browsers talk to, on the local network:
 *
 * - `GET /?k=token`: their page.
 * - `GET /events?k&c&v` (`v`: the friend, the same on each visit): a live feed (server-sent events) of what plays,
 *   the queue and Auto DJ (`state`), and the stream's offer (`offer`).
 * - `POST /listen`, `/stop`, `/answer` (`?k&c`): start / stop hearing the
 *   stream (WebRTC, set up through the renderer, which makes the sound).
 * - `GET /radio?k&c`: the stream as plain audio, for friends outside the
 *   network (through a tunnel), where WebRTC can't reach.
 * - `POST /rpc?k`: a control (`{ method, params }`), run in the renderer.
 *
 * Every request needs the link's token, and all but the page the friend's
 * name (`n`).
 */
import { randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

import { createBackend } from '@/utils';

import { lanAddress } from './network';
import { page } from './page';
import {
  ANSWER_CHANNEL,
  JOIN_CHANNEL,
  type Join,
  type Latency,
  LATENCY_CHANNEL,
  LEAVE_CHANNEL,
  MAX_LISTENERS,
  MAX_NAME,
  OFFER_CHANNEL,
  type Presence,
  PRESENCE_CHANNEL,
  RADIO_CHANNEL,
  RADIO_DATA_CHANNEL,
  type Request,
  REQUEST_CHANNEL,
  type Response,
  RESPONSE_CHANNEL,
  type Signal,
  type State,
  STATE_CHANNEL,
} from './protocol';

import type { ListenTogetherConfig } from './config';

const TIMEOUT = 30_000;
const MAX_BODY = 64 * 1024;
const KEEPALIVE = 15_000;
/** Gone this long (ms): they left (not a reload or a network hiccup). */
const LEFT_AFTER = 8000;
/** Plain audio sent at once to start with (about 2 s), against dropouts. */
const RADIO_HEAD = 10;
/** A friend this far behind (bytes) skips ahead. */
const RADIO_BEHIND = 256 * 1024;

let server: Server | undefined;
let keepalive: NodeJS.Timeout | undefined;
/** Friends' live feeds, by their page's id. */
const feeds = new Map<string, ServerResponse>();
/** The pages hearing the stream. */
const listening = new Set<string>();
/** Friends who are here: their open pages, and the wait once none is. */
const present = new Map<string, { pages: number; timer?: NodeJS.Timeout }>();
/** Friends hearing plain audio: their page, and whether it has begun. */
const radios = new Map<ServerResponse, { client: string; begun: boolean }>();
/** The last bits of plain audio. */
let radioHead: Uint8Array[] = [];
let lastState: State | undefined;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (response: Response) => void; timer: NodeJS.Timeout }
>();

/** A friend's name as shown: one line, not too long. */
const cleanName = (name: string | null) =>
  (name ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_NAME);

const push = (feed: ServerResponse, event: string, data: unknown) =>
  feed.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const readBody = (req: IncomingMessage) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > MAX_BODY) {
        req.destroy();
        reject(new Error('Too large'));
      }
    });
    req.on('end', () => {
      try {
        const parsed: unknown = JSON.parse(body || '{}');
        resolve(
          parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>)
            : {},
        );
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });

export const backend = createBackend<unknown, ListenTogetherConfig>({
  async start({ ipc, getConfig, setConfig }) {
    const config = await getConfig();
    let token = config.token;
    if (!token) {
      token = randomBytes(12).toString('hex');
      await setConfig({ token });
    }

    const isFull = (client: string) => {
      const clients = new Set(listening);
      for (const radio of radios.values()) clients.add(radio.client);
      return !clients.has(client) && clients.size >= MAX_LISTENERS;
    };
    const join = (client: string) => {
      const message: Join = { client, address: lanAddress() ?? '' };
      ipc.send(JOIN_CHANNEL, message);
    };
    const tell = (presence: Presence) => ipc.send(PRESENCE_CHANNEL, presence);
    const arrive = (friend: string, name: string) => {
      const here = present.get(friend);
      if (here) {
        clearTimeout(here.timer);
        here.pages++;
        return;
      }
      present.set(friend, { pages: 1 });
      tell({ name, joined: true });
    };
    const depart = (friend: string, name: string) => {
      const here = present.get(friend);
      if (!here || --here.pages > 0) return;
      here.timer = setTimeout(() => {
        present.delete(friend);
        tell({ name, joined: false });
      }, LEFT_AFTER);
    };
    const leave = (client: string) => {
      listening.delete(client);
      ipc.send(LEAVE_CHANNEL, client);
    };

    ipc.on(STATE_CHANNEL, (state: State) => {
      lastState = state;
      for (const feed of feeds.values()) push(feed, 'state', state);
    });
    ipc.on(OFFER_CHANNEL, (signal: Signal) => {
      const feed = feeds.get(signal.client);
      if (feed) push(feed, 'offer', { sdp: signal.sdp });
    });
    ipc.on(RADIO_DATA_CHANNEL, (data: Uint8Array) => {
      if (!radios.size) return;
      radioHead.push(data);
      if (radioHead.length > RADIO_HEAD) radioHead.shift();
      for (const [res, radio] of radios) {
        if (radio.begun) {
          if (res.writableLength < RADIO_BEHIND) res.write(data);
        } else if (radioHead.length === RADIO_HEAD) {
          radio.begun = true;
          res.write(Buffer.concat(radioHead));
        }
      }
    });
    ipc.on(RESPONSE_CHANNEL, (response: Response) => {
      const entry = pending.get(response.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(response.id);
      entry.resolve(response);
    });

    const call = (
      name: string,
      method: string,
      params: Record<string, unknown>,
    ) =>
      new Promise<Response>((resolve) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ id, error: 'The app did not answer' });
        }, TIMEOUT);
        pending.set(id, { resolve, timer });
        const request: Request = { id, name, method, params };
        ipc.send(REQUEST_CHANNEL, request);
      });

    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(body));
      };
      if (url.searchParams.get('k') !== token) {
        reply(403, { error: 'This link is not valid' });
        return;
      }
      const client = url.searchParams.get('c') ?? '';

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(page);
        return;
      }

      const name = cleanName(url.searchParams.get('n'));
      if (!name) {
        reply(400, { error: 'Reload the page and add your name' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/events' && client) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'connection': 'keep-alive',
        });
        res.write('\n');
        feeds.get(client)?.end();
        feeds.set(client, res);
        if (lastState) push(res, 'state', lastState);
        const friend = url.searchParams.get('v') || client;
        arrive(friend, name);
        req.on('close', () => {
          depart(friend, name);
          if (feeds.get(client) !== res) return;
          feeds.delete(client);
          leave(client);
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/radio' && client) {
        if (isFull(client)) {
          reply(409, { error: `${MAX_LISTENERS} people are listening already` });
          return;
        }
        res.writeHead(200, {
          'content-type': 'audio/aac',
          'cache-control': 'no-store',
        });
        res.flushHeaders();
        radios.set(res, { client, begun: false });
        ipc.send(RADIO_CHANNEL, true);
        res.on('close', () => {
          if (!radios.delete(res) || radios.size) return;
          radioHead = [];
          ipc.send(RADIO_CHANNEL, false);
        });
        return;
      }

      if (req.method !== 'POST') {
        reply(404, { error: 'Not found' });
        return;
      }

      readBody(req)
        .then(async (body) => {
          switch (url.pathname) {
            case '/listen':
              if (!feeds.has(client)) {
                reply(400, { error: 'Not connected' });
                return;
              }
              if (isFull(client)) {
                reply(409, {
                  error: `${MAX_LISTENERS} people are listening already`,
                });
                return;
              }
              listening.add(client);
              join(client);
              reply(200, { ok: true });
              return;
            case '/stop':
              leave(client);
              reply(200, { ok: true });
              return;
            case '/answer': {
              if (typeof body.sdp !== 'string' || !client) {
                reply(400, { error: 'Missing answer' });
                return;
              }
              const signal: Signal = { client, sdp: body.sdp };
              ipc.send(ANSWER_CHANNEL, signal);
              reply(200, { ok: true });
              return;
            }
            case '/latency': {
              const seconds = body.seconds;
              if (
                typeof seconds !== 'number' ||
                !Number.isFinite(seconds) ||
                seconds < 0 ||
                seconds > 2 ||
                !listening.has(client)
              ) {
                reply(400, { error: 'Bad latency' });
                return;
              }
              const latency: Latency = { client, seconds };
              ipc.send(LATENCY_CHANNEL, latency);
              reply(200, { ok: true });
              return;
            }
            case '/rpc': {
              if (typeof body.method !== 'string') {
                reply(400, { error: 'Missing method' });
                return;
              }
              const params =
                body.params && typeof body.params === 'object'
                  ? (body.params as Record<string, unknown>)
                  : {};
              const response = await call(name, body.method, params);
              if (response.error) reply(500, { error: response.error });
              else reply(200, { result: response.result ?? null });
              return;
            }
            default:
              reply(404, { error: 'Not found' });
          }
        })
        .catch((err: unknown) => reply(400, { error: String(err) }));
    });
    server.on('error', (err) => console.warn('[listen-together]', err));
    server.listen(config.port, '0.0.0.0');

    keepalive = setInterval(() => {
      for (const feed of feeds.values()) feed.write(': ping\n\n');
    }, KEEPALIVE);
  },

  stop() {
    clearInterval(keepalive);
    for (const [client, feed] of feeds) {
      feed.end();
      feeds.delete(client);
    }
    for (const { timer } of present.values()) clearTimeout(timer);
    present.clear();
    for (const res of radios.keys()) res.end();
    radios.clear();
    radioHead = [];
    server?.close();
    server = undefined;
    lastState = undefined;
    listening.clear();
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
  },
});
