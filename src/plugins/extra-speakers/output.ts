import { SwapDelay, tapHeldOutput } from '@/plugins/utils/renderer/master-bus';
import {
  EqStage,
  isFlatEq,
  type SpeakerEq,
} from '@/plugins/utils/renderer/speaker-sound';
import { steadyInterval } from '@/plugins/utils/renderer/steady-interval';

/** A speaker's volume (percent) as a gain: halfway sounds about half. */
const gainOf = (volume: number) => (Math.max(0, volume) / 100) ** 2;

/** How the stream's way to the speaker is timed: steps, each way. */
const STEPS = [1, 0, 1, 0];
/** The test signal's window on the speaker's side (samples). */
const WINDOW = 32_768;
/** How long a level stays, so the window holds nothing else (ms). */
const SETTLE = 800;
/** How often it's looked for, and for how long at most (ms). */
const LOOK_EVERY = 20;
const LOOK_FOR = 2000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A context's time on the page's clock (ms): when it said this time. */
const clockOf = (context: BaseAudioContext) => {
  const said = context.currentTime * 1000;
  return performance.now() - said;
};

/** How late a context's sound is heard after it's made, in seconds. */
export const latencyOf = (context: AudioContext) =>
  context.baseLatency + context.outputLatency;

/** When the step to `level` got to `speaker` (the page's clock, ms). */
const arrival = (
  speaker: AudioContext,
  watch: AnalyserNode,
  level: number,
  stopped: () => boolean,
) => {
  const samples = new Float32Array(WINDOW);
  const rate = speaker.sampleRate;
  const on = (value: number) => (level ? value > 0.5 : value < 0.5);
  return new Promise<number | undefined>((resolve) => {
    const start = performance.now();
    const stop = steadyInterval(() => {
      const now = speaker.currentTime;
      const clock = clockOf(speaker);
      watch.getFloatTimeDomainData(samples);
      const at = samples.findIndex(on);
      // Stepped inside the window (before it, it's all there is).
      if (at > 0) {
        stop();
        const before = (WINDOW - at) / rate;
        const time = now - before;
        const timeMs = time * 1000;
        resolve(timeMs + clock);
      } else if (stopped() || performance.now() - start > LOOK_FOR) {
        stop();
        resolve(undefined);
      }
    }, LOOK_EVERY);
  });
};

/**
 * How long a stream takes from `context` to `speaker`'s (another audio
 * context), in seconds: steps sent that way on a stream of their own,
 * never played. The median of a few; unknown if too few got there.
 */
export const measureWay = async (
  context: AudioContext,
  speaker: AudioContext,
  stopped: () => boolean,
) => {
  if (context.state !== 'running' || speaker.state !== 'running') return;
  const source = context.createConstantSource();
  source.offset.value = 0;
  const stream = context.createMediaStreamDestination();
  source.connect(stream);
  source.start();
  const watch = speaker.createAnalyser();
  watch.fftSize = WINDOW;
  const input = speaker.createMediaStreamSource(stream.stream);
  input.connect(watch);
  const ways: number[] = [];
  try {
    // The stream gets going.
    await sleep(500);
    for (const level of STEPS) {
      if (stopped()) return;
      const sent = context.currentTime + 0.1;
      source.offset.setValueAtTime(level, sent);
      const arrived = await arrival(speaker, watch, level, stopped);
      if (arrived !== undefined) {
        const sentMs = sent * 1000;
        const sentAt = sentMs + clockOf(context);
        ways.push((arrived - sentAt) / 1000);
      }
      // Until the window has only this level: the next step is the only
      // one in it.
      await sleep(SETTLE);
    }
  } finally {
    source.stop();
    source.disconnect();
    input.disconnect();
    for (const track of stream.stream.getTracks()) track.stop();
  }
  if (ways.length < 2) return;
  ways.sort((a, b) => a - b);
  return ways[Math.floor(ways.length / 2)];
};

/**
 * The app's sound on one more speaker: what every speaker gets, held back
 * by this speaker's own delay, with its own sound (EQ), at its own volume.
 */
export class Output {
  private readonly delay: SwapDelay;
  /** Its own sound (none while it changes nothing). */
  private eq?: EqStage;
  private readonly level: GainNode;
  private readonly limiter: DynamicsCompressorNode;
  private readonly sink: MediaStreamAudioDestinationNode;
  /**
   * Plays the stream on the speaker. Its own audio context, not an <audio>
   * element: one playing a stream says it plays on the speaker it's given
   * but isn't heard there.
   */
  private readonly speaker: AudioContext;
  private readonly untap: () => void;
  /** The stream's way to the speaker, in seconds (measured). */
  private way?: number;
  private stopped = false;
  private measuring = false;

  constructor(
    private readonly context: AudioContext,
    deviceId: string,
    volume: number,
    onError: (error: unknown) => void,
  ) {
    // First: it throws if the speaker can't be opened (nothing to undo).
    // At the app's rate: the stream can't be resampled on the way in (the
    // speaker's own rate is the context's business).
    const options: AudioContextOptions & { sinkId: string } = {
      sinkId: deviceId,
      latencyHint: 'playback',
      sampleRate: context.sampleRate,
    };
    this.speaker = new AudioContext(options);
    this.delay = new SwapDelay(context);
    this.level = context.createGain();
    // Mixes (two songs, risers) peak past full scale: the speakers would
    // round that off, the stream clips it.
    this.limiter = context.createDynamicsCompressor();
    this.limiter.threshold.value = -1;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.001;
    this.limiter.release.value = 0.15;
    this.sink = context.createMediaStreamDestination();
    this.sink.channelCount = 2;
    this.delay.output
      .connect(this.level)
      .connect(this.limiter)
      .connect(this.sink);
    this.setVolume(volume);
    this.untap = tapHeldOutput(this.delay.input);
    this.speaker.addEventListener('error', () =>
      onError(new Error('the speaker stopped')),
    );
    this.speaker
      .createMediaStreamSource(this.sink.stream)
      .connect(this.speaker.destination);
    this.speaker.resume().catch(onError);
  }

  /** Sound like this (none, or changing nothing: left out). */
  setEq(eq: SpeakerEq | undefined) {
    if (this.stopped) return;
    const from = this.delay.output;
    if (!eq || isFlatEq(eq)) {
      if (!this.eq) return;
      from.disconnect(this.eq.input);
      from.connect(this.level);
      this.eq.disconnect();
      this.eq = undefined;
      return;
    }
    if (!this.eq) {
      this.eq = new EqStage(this.context);
      this.eq.output.connect(this.level);
      from.connect(this.eq.input);
      from.disconnect(this.level);
    }
    this.eq.set(eq);
  }

  /** Hold it back by this long, in seconds. */
  setDelay(seconds: number) {
    this.delay.set(seconds);
  }

  setVolume(volume: number) {
    this.level.gain.setTargetAtTime(
      gainOf(volume),
      this.context.currentTime,
      0.02,
    );
  }

  /**
   * How late it plays the app's sound, in seconds, without its delay
   * (unknown until measured): the stream's way, then the speaker's own
   * (as heard, if `heard`; else as the speaker reports it).
   */
  latency(heard?: number) {
    return this.way === undefined
      ? undefined
      : this.way + (heard ?? latencyOf(this.speaker));
  }

  /** The stream's way to the speaker, in seconds (once measured). */
  get route() {
    return this.way;
  }

  /** Where a sound goes in to play on this speaker only, now. */
  get input(): AudioNode {
    return this.level;
  }

  /**
   * Time the stream's way to the speaker (silently; see `measureWay`).
   */
  async measure() {
    if (this.measuring) return;
    this.measuring = true;
    try {
      const way = await measureWay(
        this.context,
        this.speaker,
        () => this.stopped,
      );
      if (way !== undefined) this.way = way;
    } finally {
      this.measuring = false;
    }
  }

  stop() {
    this.stopped = true;
    this.untap();
    this.speaker.close().catch(() => {});
    this.delay.stop();
    this.eq?.disconnect();
    this.level.disconnect();
    this.limiter.disconnect();
    for (const track of this.sink.stream.getTracks()) track.stop();
  }
}
