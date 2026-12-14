/**
 * Hears how late each speaker really plays, with the Mac's microphone:
 * every speaker plays short bursts at the same time, each in its own pitch
 * band (low on one, higher on the next), a new burst every half second.
 * What the mic heard is matched against each speaker's own bursts: where
 * they line up is how late that speaker is. Every burst is new noise, so
 * one that's more than half a second late isn't taken for the next one.
 */

/** One speaker to time: where its bursts go in. */
export interface CalibrationTarget {
  id: string;
  /** Straight to the speaker (not through the app's own delays). */
  input: AudioNode;
}

/** `a` times `b` (on its own: sums of products read plainly). */
const product = (a: number, b: number) => a * b;

/** The pitch bands, one per speaker (Hz): low, then higher. */
const BANDS: [number, number][] = [
  [150, 400],
  [500, 1000],
  [1200, 2200],
  [2600, 4200],
  [5000, 7500],
  [8500, 11_000],
];
/** Bursts: how many, how often and how long (s), and how loud (0 to 1). */
const ROUNDS = 6;
const EVERY = 0.5;
const BURST = 0.04;
const LOUDNESS = 0.2;
/** The latest a speaker may play (s): listened for this long after. */
const LATEST = 3;
/** A speaker counts as heard if its match stands out this much. */
const CLEAR = 6;

export const MAX_SPEAKERS = BANDS.length;

/**
 * A burst of noise inside a band: many tones at random phases, faded in
 * and out (no click at its edges).
 */
const burst = (rate: number, [low, high]: [number, number]) => {
  const length = Math.round(BURST * rate);
  const samples = new Float32Array(length);
  const tones = 48;
  for (let tone = 0; tone < tones; tone++) {
    const hz = low + product(Math.random(), high - low);
    const step = (2 * Math.PI * hz) / rate;
    const phase = Math.random() * 2 * Math.PI;
    for (let i = 0; i < length; i++)
      samples[i] += Math.sin(phase + product(step, i));
  }
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  for (let i = 0; i < length; i++) {
    const fade = 0.5 - product(0.5, Math.cos((2 * Math.PI * i) / (length - 1)));
    samples[i] = (samples[i] / peak) * fade * LOUDNESS;
  }
  return samples;
};

/** In-place FFT (real and imaginary parts; length a power of two). */
const fft = (re: Float64Array, im: Float64Array, inverse = false) => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const stepRe = Math.cos(angle);
    const stepIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < size >> 1; k++) {
        const a = start + k;
        const b = a + (size >> 1);
        const tRe = product(re[b], wRe) - product(im[b], wIm);
        const tIm = product(re[b], wIm) + product(im[b], wRe);
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] += tRe;
        im[a] += tIm;
        const next = product(wRe, stepRe) - product(wIm, stepIm);
        wIm = product(wRe, stepIm) + product(wIm, stepRe);
        wRe = next;
      }
    }
  }
};

/**
 * How far behind `sent` the same sound shows up in `heard`, in samples
 * (up to `most`), and how clearly (its match against the typical one);
 * undefined if it never clearly does.
 */
export const lagOf = (
  heard: Float32Array,
  sent: Float32Array,
  most: number,
) => {
  let size = 1;
  while (size < heard.length + sent.length) size <<= 1;
  const heardRe = new Float64Array(size);
  const heardIm = new Float64Array(size);
  const sentRe = new Float64Array(size);
  const sentIm = new Float64Array(size);
  heardRe.set(heard);
  sentRe.set(sent);
  fft(heardRe, heardIm);
  fft(sentRe, sentIm);
  // heard × conj(sent): how well they match at each lag.
  for (let i = 0; i < size; i++) {
    const re = product(heardRe[i], sentRe[i]) + product(heardIm[i], sentIm[i]);
    const im = product(heardIm[i], sentRe[i]) - product(heardRe[i], sentIm[i]);
    heardRe[i] = re;
    heardIm[i] = im;
  }
  fft(heardRe, heardIm, true);
  const lags = Math.min(most, size - 1);
  let best = 0;
  let bestAt = -1;
  const sizes: number[] = [];
  for (let lag = 0; lag <= lags; lag++) {
    const match = Math.abs(heardRe[lag]);
    sizes.push(match);
    if (match > best) {
      best = match;
      bestAt = lag;
    }
  }
  sizes.sort((a, b) => a - b);
  const typical = sizes[Math.floor(sizes.length / 2)] || Number.EPSILON;
  const clarity = best / typical;
  return clarity >= CLEAR ? { lag: bestAt, clarity } : undefined;
};

/** The Mac's own microphone: never a headset's (that turns its sound bad). */
export const findMicrophone = async () => {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const inputs = devices.filter(
    (device) =>
      device.kind === 'audioinput' &&
      device.deviceId !== 'default' &&
      device.deviceId !== 'communications',
  );
  return (
    inputs.find((device) => /built-in|macbook/i.test(device.label)) ??
    inputs.find((device) => !/bluetooth|virtual|airpods/i.test(device.label))
  );
};

/**
 * Play the bursts and listen: how late each target plays, in seconds
 * (from the moment its burst goes in to the moment it's heard, less the
 * mic's own delay). Missing: not heard clearly.
 */
export const calibrate = async (
  context: AudioContext,
  targets: CalibrationTarget[],
  microphone: MediaDeviceInfo,
) => {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: { exact: microphone.deviceId },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    },
  });
  const [track] = stream.getAudioTracks();
  const micDelay =
    (track?.getSettings() as { latency?: number } | undefined)?.latency ?? 0;
  const rate = context.sampleRate;
  const playing = targets.slice(0, MAX_SPEAKERS);
  // Recorded side by side, sample for sample: the mic, then each speaker's
  // own bursts as sent.
  const channels = playing.length + 1;
  const merger = context.createChannelMerger(channels);
  const mic = context.createMediaStreamSource(stream);
  mic.connect(merger, 0, 0);
  const recorder = context.createScriptProcessor(4096, channels, 1);
  const silent = context.createGain();
  silent.gain.value = 0;
  merger.connect(recorder).connect(silent).connect(context.destination);
  const recorded: Float32Array[][] = Array.from({ length: channels }, () => []);
  let recording = false;
  recorder.addEventListener('audioprocess', (event) => {
    if (!recording) return;
    for (let channel = 0; channel < channels; channel++) {
      recorded[channel].push(
        new Float32Array(event.inputBuffer.getChannelData(channel)),
      );
    }
  });
  const sources: AudioBufferSourceNode[] = [];
  try {
    // The mic gets going.
    await new Promise((resolve) => setTimeout(resolve, 400));
    recording = true;
    const start = context.currentTime + 0.3;
    playing.forEach((target, index) => {
      for (let round = 0; round < ROUNDS; round++) {
        const samples = burst(rate, BANDS[index]);
        const buffer = context.createBuffer(1, samples.length, rate);
        buffer.copyToChannel(samples, 0);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(target.input);
        source.connect(merger, 0, index + 1);
        source.start(start + product(round, EVERY));
        sources.push(source);
      }
    });
    const listen = product(ROUNDS, EVERY) + LATEST + 0.5;
    await new Promise((resolve) => setTimeout(resolve, listen * 1000));
  } finally {
    recording = false;
    for (const source of sources) source.disconnect();
    recorder.disconnect();
    merger.disconnect();
    mic.disconnect();
    silent.disconnect();
    for (const each of stream.getTracks()) each.stop();
  }
  const join = (parts: Float32Array[]) => {
    const all = new Float32Array(
      parts.reduce((sum, part) => sum + part.length, 0),
    );
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  };
  const heard = join(recorded[0]);
  const late = new Map<string, number>();
  playing.forEach((target, index) => {
    const sent = join(recorded[index + 1]);
    const found = lagOf(heard, sent, Math.round(LATEST * rate));
    if (found)
      late.set(target.id, Math.max(0, product(found.lag, 1 / rate) - micDelay));
  });
  return late;
};
