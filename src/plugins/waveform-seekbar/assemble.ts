/**
 * Turns the audio a player loaded (`CapturedAudio`) into one file to
 * decode: its init segment, then each media segment once, in time order.
 * The pieces overlap and repeat where the player jumped ahead or started
 * over, and a segment can be cut off where it jumped, so they can't just
 * be joined: each segment is checked, and after a broken one the next
 * whole one is looked for.
 */
import { type CapturedPiece, streamsOf } from './capture';

type Bytes = Uint8Array;

interface Segment {
  /** Its start, in the stream's own units (only for ordering). */
  time: number;
  bytes: Bytes;
}

interface Parsed {
  /** Everything before the first media segment. */
  head: Bytes;
  segments: Segment[];
}

const concat = (parts: Bytes[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const sameBytes = (a: Bytes, b: Bytes) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

// --- WebM (Matroska): EBML elements -----------------------------------

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TIMECODE = 0xe7;
const INFO = 0x1549a966;
const TRACKS = 0x1654ae6b;
/** A Segment of unknown size (it ends with the file). */
const SEGMENT_OPEN = new Uint8Array([
  0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

/** A variable-length number at `at`: its value and length (or none). */
const readVint = (b: Bytes, at: number, keepMarker: boolean) => {
  const first = b[at];
  if (first === undefined || first === 0) return undefined;
  let length = 1;
  while (!(first & (0x80 >> (length - 1)))) length++;
  if (at + length > b.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let i = 1; i < length; i++) {
    value = (value * 256) + b[at + i];
    if (b[at + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
};

/** An element's id, size and where its data starts and ends. */
const readElement = (b: Bytes, at: number) => {
  const id = readVint(b, at, true);
  if (!id) return undefined;
  const size = readVint(b, at + id.length, false);
  if (!size) return undefined;
  const start = at + id.length + size.length;
  return {
    id: id.value,
    start,
    end: size.unknown ? undefined : start + size.value,
  };
};

/** Elements that can come next (at the top, or of a Segment). */
const TOP_LEVEL = new Set([
  EBML,
  SEGMENT,
  CLUSTER,
  INFO,
  TRACKS,
  0x114d9b74, // SeekHead
  0x1c53bb6b, // Cues
  0x1254c367, // Tags
  0x1941a469, // Attachments
  0x1043a770, // Chapters
  0xec, // Void
]);

/** A whole cluster's start time: its children fill it exactly. */
const clusterTime = (b: Bytes, start: number, end: number) => {
  let time: number | undefined;
  let at = start;
  while (at < end) {
    const child = readElement(b, at);
    if (!child || child.end === undefined || child.end > end) return undefined;
    if (child.id === TIMECODE) {
      time = 0;
      for (let i = child.start; i < child.end; i++) time = (time * 256) + b[i];
    }
    at = child.end;
  }
  return at === end ? time : undefined;
};

/** Where the next cluster seems to start after `from`, if anywhere. */
const nextCluster = (b: Bytes, from: number) => {
  for (let i = from; i + 4 <= b.length; i++) {
    if (b[i] === 0x1f && b[i + 1] === 0x43 && b[i + 2] === 0xb6 && b[i + 3] === 0x75) {
      return i;
    }
  }
  return undefined;
};

const parseWebm = (b: Bytes): Parsed | undefined => {
  const head: Bytes[] = [];
  const segments: Segment[] = [];
  let at: number | undefined = 0;
  while (at !== undefined && at < b.length) {
    const element = readElement(b, at);
    if (element?.id === SEGMENT) {
      // Its children follow (Info, Tracks, Clusters…).
      head.push(SEGMENT_OPEN);
      at = element.start;
      continue;
    }
    const end = element?.end;
    // Whole, and followed by the end of the data or by another element.
    const next = end !== undefined && end <= b.length ? readElement(b, end) : undefined;
    const fits =
      !!element &&
      end !== undefined &&
      end <= b.length &&
      (end === b.length || (!!next && TOP_LEVEL.has(next.id)));
    const time = fits && element.id === CLUSTER ? clusterTime(b, element.start, end) : undefined;
    if (!element || !fits || (element.id === CLUSTER && time === undefined)) {
      // Cut off (or the data ends): on from the next cluster.
      at = nextCluster(b, at + 1);
      continue;
    }
    const bytes = b.subarray(at, end);
    if (element.id === EBML || element.id === INFO || element.id === TRACKS) {
      head.push(bytes);
    } else if (element.id === CLUSTER && time !== undefined) {
      segments.push({ time, bytes });
    }
    // (Anything else, like seek tables and cues, would point wrong.)
    at = end;
  }
  if (!segments.length || head.length < 3) return undefined;
  return { head: concat(head), segments };
};

// --- MP4: boxes ------------------------------------------------------

const u32 = (b: Bytes, at: number) =>
  ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const typeOf = (b: Bytes, at: number) =>
  String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);

/** The boxes in b[from, to): type, start and end (whole ones only). */
const boxes = (b: Bytes, from: number, to: number) => {
  const out: { type: string; start: number; end: number; data: number }[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = u32(b, at);
    let data = at + 8;
    if (size === 1) {
      size = (u32(b, at + 8) * (2 ** 32)) + u32(b, at + 12);
      data = at + 16;
    }
    if (size < 8 || at + size > to) break;
    out.push({ type: typeOf(b, at), start: at, end: at + size, data });
    at += size;
  }
  return out;
};

/** A fragment's start: its `traf/tfdt` decode time. */
const fragmentTime = (b: Bytes, moof: { data: number; end: number }) => {
  const traf = boxes(b, moof.data, moof.end).find((box) => box.type === 'traf');
  const tfdt =
    traf && boxes(b, traf.data, traf.end).find((box) => box.type === 'tfdt');
  if (!tfdt) return undefined;
  return b[tfdt.data] === 1
    ? (u32(b, tfdt.data + 4) * (2 ** 32)) + u32(b, tfdt.data + 8)
    : u32(b, tfdt.data + 4);
};

/** Boxes that can come next at the top of a fragmented file. */
const TOP_BOXES = new Set(['ftyp', 'moov', 'moof', 'mdat', 'sidx', 'styp', 'emsg', 'prft', 'free']);

/** Where the next fragment seems to start after `from`, if anywhere. */
const nextMoof = (b: Bytes, from: number) => {
  for (let i = from + 4; i + 4 <= b.length; i++) {
    if (b[i] === 0x6d && b[i + 1] === 0x6f && b[i + 2] === 0x6f && b[i + 3] === 0x66) {
      return i - 4;
    }
  }
  return undefined;
};

const parseMp4 = (b: Bytes): Parsed | undefined => {
  const head: Bytes[] = [];
  const segments: Segment[] = [];
  /** A whole box at `at` followed by the end or another top box. */
  const boxAt = (at: number) => {
    const box = boxes(b, at, b.length)[0];
    if (!box || box.start !== at || !TOP_BOXES.has(box.type)) return undefined;
    if (box.end !== b.length && !TOP_BOXES.has(typeOf(b, box.end))) return undefined;
    return box;
  };
  let at: number | undefined = 0;
  while (at !== undefined && at + 8 <= b.length) {
    const box = boxAt(at);
    if (!box) {
      at = nextMoof(b, at + 1);
      continue;
    }
    if (box.type === 'ftyp' || box.type === 'moov') {
      head.push(b.subarray(box.start, box.end));
    } else if (box.type === 'moof') {
      const mdat = boxAt(box.end);
      const time = fragmentTime(b, box);
      if (mdat?.type !== 'mdat' || time === undefined) {
        at = nextMoof(b, at + 1);
        continue;
      }
      segments.push({ time, bytes: b.subarray(box.start, mdat.end) });
      at = mdat.end;
      continue;
    }
    at = box.end;
  }
  if (!segments.length || head.length < 2) return undefined;
  return { head: concat(head), segments };
};

// ----------------------------------------------------------------------

const isWebm = (b: Bytes) =>
  b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;

/**
 * One decodable file from the captured pieces, or none. Only streams
 * like the one with the most of the song (same codec and quality) are
 * used. (Pieces of a song still loading: what came so far.)
 */
export const assembleAudio = (pieces: CapturedPiece[]) => {
  const parsed = streamsOf(pieces)
    .map((stream) => (isWebm(stream) ? parseWebm(stream) : parseMp4(stream)))
    .filter((stream): stream is Parsed => !!stream);
  if (!parsed.length) return undefined;
  // The stream with the most of the song leads.
  parsed.sort((a, b) => b.segments.length - a.segments.length);
  const lead = parsed[0];
  const byTime = new Map<number, Bytes>();
  for (const stream of parsed) {
    if (!sameBytes(stream.head, lead.head)) continue;
    for (const segment of stream.segments) {
      if (!byTime.has(segment.time)) byTime.set(segment.time, segment.bytes);
    }
  }
  const times = [...byTime.keys()].sort((a, b) => a - b);
  return concat([lead.head, ...times.map((time) => byTime.get(time)!)]);
};
