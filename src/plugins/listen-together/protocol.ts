/** Main → renderer: a friend wants to listen (send them an offer). */
export const JOIN_CHANNEL = 'listen-together:join';
/** Main → renderer: a friend stopped listening (or left). */
export const LEAVE_CHANNEL = 'listen-together:leave';
/** Renderer → main: the stream's WebRTC offer, for one friend. */
export const OFFER_CHANNEL = 'listen-together:offer';
/** Main → renderer: a friend's WebRTC answer. */
export const ANSWER_CHANNEL = 'listen-together:answer';
/** Renderer → main: what everyone's page shows (sent every second). */
export const STATE_CHANNEL = 'listen-together:state';
/** Main → renderer: run a control (from a friend's page). */
export const REQUEST_CHANNEL = 'listen-together:request';
/** Renderer → main: a control's result. */
export const RESPONSE_CHANNEL = 'listen-together:response';

/** Main → renderer: how far behind a friend hears the stream. */
export const LATENCY_CHANNEL = 'listen-together:latency';

/** Main → renderer: a friend opened or left their page. */
export const PRESENCE_CHANNEL = 'listen-together:presence';
/** Main → renderer: start (true) or stop encoding the plain audio stream. */
export const RADIO_CHANNEL = 'listen-together:radio';
/** Renderer → main: the next bit of the plain audio stream (AAC). */
export const RADIO_DATA_CHANNEL = 'listen-together:radio-data';

export const DEFAULT_PORT = 26540;
/** Friends listening at once, at most. */
export const MAX_LISTENERS = 5;

export interface Latency {
  client: string;
  /** Seconds from the stream leaving the mix to the friend's speakers. */
  seconds: number;
}

/** A friend's name, at most this long. */
export const MAX_NAME = 24;

export interface Presence {
  name: string;
  joined: boolean;
}

export interface Join {
  client: string;
  /** This computer's address on the network (the one friends reach). */
  address: string;
}

export interface Signal {
  client: string;
  sdp: string;
}

export interface Request {
  id: number;
  /** The friend's name. */
  name: string;
  method: string;
  params: Record<string, unknown>;
}

export interface Response {
  id: number;
  result?: unknown;
  error?: string;
}

export interface SongState {
  videoId: string;
  title: string;
  artist: string;
  thumbnail?: string;
}

export interface QueueRowState extends SongState {
  index: number;
  length?: string;
  playing: boolean;
  /** Autoplay's: shown, not movable. */
  autoplay?: boolean;
}

export interface State {
  playing?: SongState & { time: number; duration: number; paused: boolean };
  queue: QueueRowState[];
  autoDj: {
    available: boolean;
    on: boolean;
    playlists: { id: string; title: string }[];
    next?: string;
  };
  /**
   * Everyone hears the mix this long after it leaves it (seconds): the
   * app holds its speakers back, each page its own sound, to match.
   * None: nobody's listening.
   */
  sync?: number;
}
