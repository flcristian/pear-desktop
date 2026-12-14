/**
 * The mix as plain AAC (ADTS) audio, for friends who aren't on the same
 * network: WebRTC can't reach them, but an HTTP tunnel carries this, and
 * any browser's `<audio>` plays it. A few seconds behind, not in sync.
 */
const BITRATE = 192_000;
/** AAC frames sent together (about 0.2 s). */
const FRAMES = 10;

interface TrackProcessor {
  readable: ReadableStream<AudioData>;
}
declare const MediaStreamTrackProcessor: new (init: {
  track: MediaStreamTrack;
}) => TrackProcessor;

/** Encode the stream until the returned function is called. */
export const startRadio = (
  stream: MediaStream,
  send: (data: Uint8Array) => void,
) => {
  const track = stream.getAudioTracks()[0].clone();
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let frames: Uint8Array[] = [];
  let format = '';

  const flush = () => {
    const data = new Uint8Array(frames.reduce((sum, f) => sum + f.length, 0));
    let offset = 0;
    for (const frame of frames) {
      data.set(frame, offset);
      offset += frame.length;
    }
    frames = [];
    send(data);
  };
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const frame = new Uint8Array(chunk.byteLength);
      chunk.copyTo(frame);
      frames.push(frame);
      if (frames.length >= FRAMES) flush();
    },
    error: (err) => console.warn('[listen-together]', err),
  });

  const run = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (encoder.state === 'closed') {
        value.close();
        return;
      }
      const { sampleRate, numberOfChannels } = value;
      if (format !== `${sampleRate}/${numberOfChannels}`) {
        format = `${sampleRate}/${numberOfChannels}`;
        encoder.configure({
          codec: 'mp4a.40.2',
          sampleRate,
          numberOfChannels,
          bitrate: BITRATE,
          aac: { format: 'adts' },
        });
      }
      encoder.encode(value);
      value.close();
    }
  };
  run().catch((err: unknown) => console.warn('[listen-together]', err));

  return () => {
    reader.cancel().catch(() => {});
    track.stop();
    if (encoder.state !== 'closed') encoder.close();
  };
};
