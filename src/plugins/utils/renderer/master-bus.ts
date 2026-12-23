/**
 * The last stage before the speakers: everything that plays through the
 * app's audio context (the player's <video>, crossfading songs) goes into
 * its input. A plugin can put its own nodes there (the sound panel's EQ),
 * so they apply to every song.
 */
interface Insert {
  input: AudioNode;
  output: AudioNode;
}

/** The longest the speakers can be held back, in seconds. */
const MAX_SPEAKER_DELAY = 3;

/** How long changing a delay takes, in seconds. */
const SWAP = 0.06;

/** One way through: the sound, held back, at its own level. */
interface Line {
  delay: DelayNode;
  level: GainNode;
}

/**
 * Holds the sound back, and changes how long without a sound: moving the
 * delay of what's heard would bend the pitch, so the waiting line takes
 * the new delay, then they swap, quickly.
 */
export class SwapDelay {
  readonly input: GainNode;
  readonly output: GainNode;
  /** Both hear `input`; only the first is heard (the other waits). */
  private lines: [Line, Line];
  /** The lines are swapping until then (the context's time). */
  private swapEnd = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly context: BaseAudioContext,
    max = MAX_SPEAKER_DELAY,
  ) {
    this.input = context.createGain();
    this.output = context.createGain();
    this.lines = [this.line(1, max), this.line(0, max)];
  }

  private line(level: number, max: number): Line {
    const line = {
      delay: this.context.createDelay(max),
      level: this.context.createGain(),
    };
    line.level.gain.value = level;
    this.input.connect(line.delay).connect(line.level).connect(this.output);
    return line;
  }

  /** Hold the sound back by `seconds` from now on (up to the max). */
  set(seconds: number) {
    clearTimeout(this.timer);
    const now = this.context.currentTime;
    if (now < this.swapEnd) {
      this.timer = setTimeout(() => this.set(seconds), SWAP * 1000);
      return;
    }
    const [heard, waiting] = this.lines;
    const max = heard.delay.delayTime.maxValue;
    const target = Math.min(max, Math.max(0, seconds));
    if (Math.abs(heard.delay.delayTime.value - target) < 0.0005) return;
    waiting.delay.delayTime.value = target;
    // A moment later, so the new delay is in place.
    const start = now + 0.02;
    const end = start + SWAP;
    heard.level.gain.setValueAtTime(1, start);
    heard.level.gain.linearRampToValueAtTime(0, end);
    waiting.level.gain.setValueAtTime(0, start);
    waiting.level.gain.linearRampToValueAtTime(1, end);
    this.lines = [waiting, heard];
    this.swapEnd = end;
  }

  /** Stop changing; disconnect it. */
  stop() {
    clearTimeout(this.timer);
    this.input.disconnect();
    this.output.disconnect();
  }
}

interface Bus {
  context: BaseAudioContext;
  input: GainNode;
  /** In order, from the bus to the speakers. */
  inserts: (Insert | undefined)[];
  /** The node feeding the speakers (the last insert's output, or the input). */
  tail: AudioNode;
  /**
   * After the inserts: holds every speaker back (none by default), e.g. so
   * a friend's stream and the speakers play at the same moment. Taps get
   * the sound before it.
   */
  hold: SwapDelay;
  /**
   * After `hold`, only for the app's own output: holds it back more, so
   * slower speakers (Bluetooth) playing the same sound can catch up.
   */
  main: SwapDelay;
  /** After `main`: the app's own output's own sound, if any. */
  mainInsert?: Insert;
}

let bus: Bus | undefined;
/** Nodes that hear exactly what the speakers do (e.g. a stream to share). */
const taps = new Set<AudioNode>();
/** Nodes that hear it held back like every speaker (other speakers). */
const heldTaps = new Set<AudioNode>();
const listeners = new Set<(context: BaseAudioContext) => void>();

/** The bus's input (made the first time, for the app's audio context). */
export const masterInput = (context: BaseAudioContext) => {
  if (bus?.context === context) return bus.input;
  const input = context.createGain();
  const hold = new SwapDelay(context);
  const main = new SwapDelay(context);
  input.connect(hold.input);
  hold.output.connect(main.input);
  main.output.connect(context.destination);
  bus = { context, input, inserts: [], tail: input, hold, main };
  for (const tap of taps) {
    if (tap.context === context) input.connect(tap);
  }
  for (const tap of heldTaps) {
    if (tap.context === context) hold.output.connect(tap);
  }
  for (const listener of listeners) listener(context);
  return input;
};

/** Called with the bus's context once it exists (now, if it does). */
export const onMasterBus = (listener: (context: BaseAudioContext) => void) => {
  listeners.add(listener);
  if (bus) listener(bus.context);
  return () => {
    listeners.delete(listener);
  };
};

/** Where an insert goes: Auto DJ first, then the sound panel's sound. */
export type InsertSlot = 'auto-dj' | 'sound';
const SLOTS: InsertSlot[] = ['auto-dj', 'sound'];

/**
 * Put these nodes between the bus and the speakers, in this slot (none:
 * the slot is empty).
 */
export const setMasterInsert = (
  insert: Insert | undefined,
  slot: InsertSlot = 'sound',
) => {
  if (!bus) return;
  const index = SLOTS.indexOf(slot);
  if (bus.inserts[index] === insert) return;
  const { input } = bus;
  const speakers = bus.hold.input;
  // Only the chain's own link: other taps on the input (Auto DJ's
  // analyser) stay connected.
  const first = bus.inserts.find(Boolean)?.input ?? speakers;
  try {
    input.disconnect(first);
  } catch {}
  for (const old of bus.inserts) {
    try {
      old?.output.disconnect();
    } catch {}
  }
  for (const tap of taps) {
    try {
      bus.tail.disconnect(tap);
    } catch {}
  }
  bus.inserts[index] = insert;
  let last: AudioNode = input;
  for (const next of bus.inserts) {
    if (!next) continue;
    last.connect(next.input);
    last = next.output;
  }
  last.connect(speakers);
  for (const tap of taps) last.connect(tap);
  bus.tail = last;
};

/**
 * Feed what goes to the speakers (after every insert) into `tap` too, from
 * now on (it must belong to the bus's context). Returns how to stop.
 */
export const tapMasterOutput = (tap: AudioNode) => {
  taps.add(tap);
  if (bus?.context === tap.context) bus.tail.connect(tap);
  return () => {
    taps.delete(tap);
    try {
      bus?.tail.disconnect(tap);
    } catch {}
  };
};

/**
 * Feed the sound held back like every speaker (by `setSpeakerDelay`, not
 * `setMainOutputDelay`) into `tap` too, e.g. to play it on other speakers
 * (it must belong to the bus's context). Returns how to stop.
 */
export const tapHeldOutput = (tap: AudioNode) => {
  heldTaps.add(tap);
  if (bus?.context === tap.context) bus.hold.output.connect(tap);
  return () => {
    heldTaps.delete(tap);
    try {
      bus?.hold.output.disconnect(tap);
    } catch {}
  };
};

/** Hold every speaker back by `seconds` (taps aren't). */
export const setSpeakerDelay = (seconds: number) => bus?.hold.set(seconds);

/**
 * Put these nodes between the app's own output (after its delay) and the
 * speakers it plays on (none: nothing there). Only it hears them.
 */
export const setMainOutputInsert = (insert: Insert | undefined) => {
  if (!bus || bus.mainInsert === insert) return;
  const { context, main } = bus;
  try {
    main.output.disconnect();
  } catch {}
  try {
    bus.mainInsert?.output.disconnect(context.destination);
  } catch {}
  if (insert) {
    main.output.connect(insert.input);
    insert.output.connect(context.destination);
  } else {
    main.output.connect(context.destination);
  }
  bus.mainInsert = insert;
};

/** Hold the app's own output back by `seconds` more (no tap is). */
export const setMainOutputDelay = (seconds: number) => bus?.main.set(seconds);
