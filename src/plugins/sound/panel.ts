/**
 * The sound panel (Cmd+Shift+S): two sounds side by side, A and B, each a
 * DJ mixer's knobs (gain, low, mid, high, filter), presets and a 10-band
 * graphic EQ. One side is heard; click the other one's header to switch
 * (crossfading). Every value can also be typed.
 *
 * With extra speakers playing, a tab per speaker (the app's own output
 * too): its own sound (knobs, presets, EQ) on top of the one heard.
 *
 * Left hand (side A): A / D picks a knob, W / S turns it. Right hand
 * (side B): ← / → picks a knob, ↑ / ↓ turns it. A tap is one step; holding
 * turns it smoothly. Backspace resets the last control changed;
 * Shift+Backspace turns both sides off / on, fading out / in.
 */
import { t } from '@/i18n';
import {
  type ActiveSpeaker,
  onActiveSpeakers,
} from '@/plugins/utils/renderer/speaker-sound';

import { filterAt, filterPosition } from './chain';
import { parseNumber, ValueField } from './field';
import { Knob } from './knob';
import {
  BANDS,
  FILTER_DEAD_ZONE,
  flatSound,
  isFlat,
  MAX_DB,
  MAX_FADE,
  PRESETS,
  presetOf,
  SIDES,
  type Preset,
  type Side,
  type Sound,
  type SoundSettings,
} from './settings';

const key = (name: string) => `plugins.sound.panel.${name}`;

const isMac = navigator.platform.toLowerCase().includes('mac');
export const SHORTCUT = isMac ? '⌘⇧S' : 'Ctrl+Shift+S';

export const isToggleShortcut = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) &&
  event.shiftKey &&
  !event.altKey &&
  event.code === 'KeyS';

/** Held this long (ms), a key turns its knob smoothly… */
const HOLD_DELAY = 250;
/** …end to end in this long (ms). */
const FULL_TURN = 1500;

type KnobName = 'preamp' | 'bass' | 'mid' | 'treble' | 'filter';
const KNOBS: KnobName[] = ['preamp', 'bass', 'mid', 'treble', 'filter'];

type FadeName = 'fadeIn' | 'fadeOut' | 'fadeSwitch';
const FADES: [FadeName, string][] = [
  ['fadeIn', 'fade-in'],
  ['fadeOut', 'fade-out'],
  ['fadeSwitch', 'fade-switch'],
];

interface Hand {
  /** The side it works. */
  side: Side;
  /** The selected knob (index in KNOBS). */
  index: number;
  previous: string;
  next: string;
  down: string;
  up: string;
}

const formatDb = (db: number) =>
  `${db > 0 ? '+' : ''}${Number.isInteger(db) ? db : db.toFixed(1)} dB`;
const formatBandDb = (db: number) => formatDb(db).replace(' dB', '');
const formatHz = (hz: number) =>
  hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10_000 ? 0 : 1)} kHz` : `${hz} Hz`;
const formatBand = (hz: number) => (hz >= 1000 ? `${hz / 1000}k` : String(hz));
const formatSeconds = (seconds: number) => `${seconds.toFixed(1)} s`;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** A typed filter: "off", "LP 800", "HP 2k", "lp 1.2 kHz", or -1 to 1. */
const parseFilter = (text: string) => {
  const typed = text.trim().toLowerCase();
  if (!typed || typed === 'off' || typed === '0') return 0;
  const match = /^(lp|hp)\s*(\d*[.,]?\d+)\s*(k)?/.exec(typed);
  if (match) {
    const hz = Number(match[2].replace(',', '.')) * (match[3] ? 1000 : 1);
    return filterPosition(match[1] === 'lp' ? 'low-pass' : 'high-pass', hz);
  }
  const position = parseNumber(typed);
  return position !== undefined && Math.abs(position) <= 1
    ? position
    : undefined;
};

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const range = (min: number, max: number, step: number, value: number) => {
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  return input;
};

/** Whether the keys are going into a text box (not the panel's keys). */
const isTyping = (event: KeyboardEvent) => {
  const target = event.composedPath()[0];
  return target instanceof HTMLInputElement && target.type === 'text';
};

export class SoundPanel {
  private host?: HTMLElement;
  private readonly knobs: Record<Side, Knob[]> = { a: [], b: [] };
  /** Each preset menu shown, and the bands it shows (sides, the speaker). */
  private readonly presetSelects = new Map<
    HTMLSelectElement,
    () => number[]
  >();
  /** The speakers playing (none: no tabs), and the tab shown. */
  private speakers: ActiveSpeaker[] = [];
  private tab = 'all';
  private unlistenSpeakers?: () => void;
  private readonly hands: Hand[] = [
    {
      side: 'a',
      index: 1,
      previous: 'KeyA',
      next: 'KeyD',
      down: 'KeyS',
      up: 'KeyW',
    },
    {
      side: 'b',
      index: 1,
      previous: 'ArrowLeft',
      next: 'ArrowRight',
      down: 'ArrowDown',
      up: 'ArrowUp',
    },
  ];
  /** Turning keys held down: since when, and which way. */
  private readonly held = new Map<
    string,
    { hand: Hand; direction: 1 | -1; since: number }
  >();
  /** The last control changed: a knob, or an EQ band (its index). */
  private lastChanged?: { side: Side; control: KnobName | number };
  private frame?: number;
  private lastFrame = 0;

  constructor(
    private settings: SoundSettings,
    /**
     * Every change (the panel's settings, in full); `fade`: glide there
     * this long (seconds).
     */
    private readonly onChange: (settings: SoundSettings, fade?: number) => void,
  ) {}

  get isOpen() {
    return !!this.host;
  }

  toggle() {
    if (this.host) this.close();
    else this.open();
  }

  open() {
    if (this.host) return;
    const host = document.createElement('sound-panel');
    const shadow = host.attachShadow({ mode: 'open' });
    // Keep YouTube Music's keyboard shortcuts (space…) from firing while
    // using the panel.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      host.addEventListener(type, (event) => {
        if (!isToggleShortcut(event as KeyboardEvent)) event.stopPropagation();
      });
    }
    shadow.innerHTML = `<style>${styles}</style>`;
    this.host = host;
    document.body.append(host);
    // The two hands' keys, wherever the focus is.
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.release);
    this.unlistenSpeakers = onActiveSpeakers((speakers) => {
      this.speakers = speakers;
      if (!speakers.some((speaker) => speaker.id === this.tab)) {
        this.tab = 'all';
      }
      if (this.host) this.render();
    });
  }

  close() {
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.release);
    this.unlistenSpeakers?.();
    this.unlistenSpeakers = undefined;
    this.release();
    this.host?.remove();
    this.host = undefined;
    this.knobs.a = [];
    this.knobs.b = [];
  }

  private readonly onKeyDown = (event: KeyboardEvent) => {
    // Typing a value: the keys are the text's (Escape, Enter: the box's).
    if (isTyping(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // A speaker's tab: no hands (they work the sides).
    if (this.tab !== 'all') return;
    if (event.code === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (event.shiftKey) this.toggleEngaged();
      else this.resetLast();
      return;
    }
    for (const hand of this.hands) {
      const action =
        event.code === hand.previous
          ? 'previous'
          : event.code === hand.next
            ? 'next'
            : event.code === hand.down
              ? 'down'
              : event.code === hand.up
                ? 'up'
                : undefined;
      if (!action) continue;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (action === 'previous' || action === 'next') {
        const step = action === 'next' ? 1 : -1;
        hand.index = (hand.index + step + KNOBS.length) % KNOBS.length;
        this.showHands();
        return;
      }
      const direction = action === 'up' ? 1 : -1;
      this.knobs[hand.side][hand.index]?.tap(direction);
      this.held.set(event.code, { hand, direction, since: performance.now() });
      this.startTurning();
      return;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent) => {
    if (!this.held.delete(event.code)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  private readonly release = () => {
    this.held.clear();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  };

  /** Held keys turn their hand's knob, every frame. */
  private startTurning() {
    if (this.frame !== undefined) return;
    this.lastFrame = performance.now();
    const tick = (now: number) => {
      const elapsed = now - this.lastFrame;
      this.lastFrame = now;
      for (const { hand, direction, since } of this.held.values()) {
        if (now - since < HOLD_DELAY) continue;
        const knob = this.knobs[hand.side][hand.index];
        knob?.turn((direction * knob.range * elapsed) / FULL_TURN);
      }
      this.frame = this.held.size ? requestAnimationFrame(tick) : undefined;
    };
    this.frame = requestAnimationFrame(tick);
  }

  private showHands() {
    const [left, right] = this.hands;
    this.knobs.a.forEach((knob, i) => knob.setHands(left.index === i, false));
    this.knobs.b.forEach((knob, i) => knob.setHands(false, right.index === i));
  }

  private change(
    patch: Partial<SoundSettings>,
    rerender = false,
    fade?: number,
  ) {
    this.settings = { ...this.settings, ...patch };
    this.onChange(this.settings, fade);
    if (rerender) this.render();
    else this.showState();
  }

  /** Auto DJ's settings, changed from its own view (Cmd+Shift+D). */
  patch(patch: Partial<SoundSettings>) {
    this.change(patch);
  }

  get current() {
    return this.settings;
  }

  /** Change one side's sound. */
  private changeSound(side: Side, patch: Partial<Sound>, rerender = false) {
    this.change({ [side]: { ...this.settings[side], ...patch } }, rerender);
  }

  /** One side's sound back to zero. */
  private resetSide(side: Side) {
    this.release();
    if (this.lastChanged?.side === side) this.lastChanged = undefined;
    this.change({ [side]: flatSound() }, true);
  }

  /** Hear the other side (clicked), crossfading over the switch fade. */
  private switchTo(side: Side) {
    if (side === this.settings.live) return;
    this.change({ live: side }, false, this.settings.fadeSwitch);
  }

  /**
   * Both sides off / on (Shift+Backspace): the heard side fades out to
   * flat over the fade out, or back in from flat over the fade in.
   */
  private toggleEngaged() {
    const engaged = !this.settings.engaged;
    const { fadeIn, fadeOut } = this.settings;
    this.change({ engaged }, false, engaged ? fadeIn : fadeOut);
  }

  /** The last control changed, back to zero. */
  private resetLast() {
    const last = this.lastChanged;
    if (last === undefined) return;
    this.release();
    const { side, control } = last;
    if (typeof control === 'number') {
      const bands = [...this.settings[side].bands];
      bands[control] = 0;
      this.changeSound(side, { bands }, true);
    } else {
      this.changeSound(side, { [control]: 0 }, true);
    }
  }

  /** On / off, engaged, the live side, and each side's preset. */
  private showState() {
    const shadow = this.host?.shadowRoot;
    if (!shadow) return;
    const { on, engaged, live } = this.settings;
    const dialog = shadow.querySelector('.dialog');
    dialog?.classList.toggle('off', !on);
    const badge = shadow.querySelector('.engaged');
    if (badge) {
      badge.classList.toggle('live', engaged);
      badge.textContent = `${t(key(engaged ? 'engaged' : 'standby'))} · ⇧⌫`;
    }
    for (const side of SIDES) {
      const deck = shadow.querySelector(`.deck.${side}`);
      deck?.classList.toggle('live', side === live);
      const status = deck?.querySelector('.deck-status');
      if (status) {
        status.textContent = t(key(side === live ? 'live' : 'use'));
      }
    }
    for (const [select, bands] of this.presetSelects) {
      select.value = presetOf(bands()) ?? 'custom';
    }
  }

  private makeKnob(side: Side, name: KnobName) {
    return this.knob(name, this.settings[side][name], (value) => {
      this.lastChanged = { side, control: name };
      this.changeSound(side, { [name]: value });
    });
  }

  /** A knob (gain, low, mid, high or filter) at `value`. */
  private knob(
    name: KnobName,
    value: number,
    changed: (value: number) => void,
  ) {
    if (name === 'filter') {
      return new Knob({
        label: t(key('filter')),
        max: 1,
        value,
        step: 0.05,
        detent: FILTER_DEAD_ZONE,
        format: (value) => {
          const filter = filterAt(value);
          if (!filter) return t(key('off'));
          return t(key(filter.type), { frequency: formatHz(filter.hz) });
        },
        parse: parseFilter,
        onChange: changed,
      });
    }
    return new Knob({
      label: t(key(name)),
      max: MAX_DB,
      value,
      step: 0.5,
      detent: 0.25,
      format: formatDb,
      parse: parseNumber,
      onChange: changed,
    });
  }

  /** One side: its header (click to hear it), knobs, preset and EQ. */
  private renderDeck(side: Side) {
    const deck = el('section', `deck ${side}`);

    const head = el('button', 'deck-head');
    head.type = 'button';
    head.append(
      el('span', 'deck-name', side.toUpperCase()),
      el('span', 'deck-status'),
    );
    head.addEventListener('click', () => this.switchTo(side));
    deck.append(head);

    const mixer = el('div', 'mixer');
    this.knobs[side] = KNOBS.map((name) => this.makeKnob(side, name));
    mixer.append(...this.knobs[side].map((knob) => knob.element));
    deck.append(mixer);

    deck.append(
      ...this.renderEq(
        () => this.settings[side],
        (patch, rerender) => this.changeSound(side, patch, rerender),
        () => this.resetSide(side),
        (band) => {
          this.lastChanged = { side, control: band };
        },
      ),
    );
    return deck;
  }

  /**
   * Presets, reset and the graphic EQ of a sound (`get`), changed with
   * `set`; `onBand`: a band was moved by hand.
   */
  private renderEq(
    get: () => Sound,
    set: (patch: Partial<Sound>, rerender?: boolean) => void,
    reset: () => void,
    onBand?: (band: number) => void,
  ) {
    const title = el('h3', 'section-title', t(key('equalizer')));
    const presetRow = el('div', 'preset-row');
    const select = document.createElement('select');
    select.className = 'select';
    select.setAttribute('aria-label', t(key('preset')));
    const custom = new Option(t(key('custom')), 'custom');
    custom.disabled = true;
    select.append(custom);
    for (const preset of Object.keys(PRESETS) as Preset[]) {
      select.append(new Option(t(`plugins.sound.presets.${preset}`), preset));
    }
    select.addEventListener('change', () => {
      const bands = PRESETS[select.value as Preset];
      if (bands) set({ bands: [...bands] }, true);
    });
    this.presetSelects.set(select, () => get().bands);
    const resetButton = el('button', 'button', t(key('reset')));
    resetButton.type = 'button';
    resetButton.addEventListener('click', reset);
    presetRow.append(select, resetButton);

    const graphic = el('div', 'graphic');
    BANDS.forEach((hz, i) => {
      const column = el('div', 'band');
      const value = get().bands[i] ?? 0;
      const setBand = (gain: number) => {
        const bands = [...get().bands];
        bands[i] = gain;
        onBand?.(i);
        set({ bands });
      };
      const input = range(-MAX_DB, MAX_DB, 0.5, value);
      const field = new ValueField({
        value,
        label: formatHz(hz),
        className: 'band-value',
        show: formatBandDb,
        parse: (text) => {
          const gain = parseNumber(text);
          return gain === undefined ? undefined : clamp(gain, -MAX_DB, MAX_DB);
        },
        onCommit: (gain) => {
          input.value = String(gain);
          setBand(gain);
        },
      });
      input.className = 'vertical';
      input.setAttribute('aria-label', formatHz(hz));
      input.addEventListener('input', () => {
        const gain = Number(input.value);
        field.set(gain);
        setBand(gain);
      });
      column.append(
        field.input,
        input,
        el('span', 'band-label', formatBand(hz)),
      );
      graphic.append(column);
    });
    return [title, presetRow, graphic];
  }

  /** A speaker's own sound. */
  private speakerSound(id: string) {
    return this.settings.speakers[id] ?? flatSound();
  }

  private changeSpeaker(id: string, patch: Partial<Sound>, rerender = false) {
    const speakers = {
      ...this.settings.speakers,
      [id]: { ...this.speakerSound(id), ...patch },
    };
    this.change({ speakers }, rerender);
  }

  /** A speaker's tab: its own knobs, presets and EQ. */
  private renderSpeaker(speaker: ActiveSpeaker) {
    const { id } = speaker;
    const deck = el('section', 'deck speaker-deck');
    deck.append(
      el('div', 'speaker-name', speaker.label),
      el('p', 'speaker-hint', t(key('speaker-hint'))),
    );
    const mixer = el('div', 'mixer');
    const knobs = KNOBS.map((name) =>
      this.knob(name, this.speakerSound(id)[name], (value) =>
        this.changeSpeaker(id, { [name]: value }),
      ),
    );
    mixer.append(...knobs.map((knob) => knob.element));
    deck.append(
      mixer,
      ...this.renderEq(
        () => this.speakerSound(id),
        (patch, rerender) => this.changeSpeaker(id, patch, rerender),
        () => this.changeSpeaker(id, flatSound(), true),
      ),
    );
    return deck;
  }

  private render() {
    const shadow = this.host?.shadowRoot;
    if (!shadow) return;
    shadow.querySelector('.backdrop')?.remove();
    this.presetSelects.clear();

    const backdrop = el('div', 'backdrop');
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) this.close();
    });
    const dialog = el('div', 'dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');

    // Header: title, on/off, close.
    const header = el('div', 'header');
    const title = el('h2', 'title', t('plugins.sound.name'));
    const power = el('label', 'power');
    const powerSwitch = document.createElement('input');
    powerSwitch.type = 'checkbox';
    powerSwitch.className = 'switch';
    powerSwitch.checked = this.settings.on;
    powerSwitch.addEventListener('change', () =>
      this.change({ on: powerSwitch.checked }),
    );
    power.append(el('span', 'power-label', t(key('on'))), powerSwitch);
    const close = el('button', 'close', '✕');
    close.setAttribute('aria-label', t(key('close')));
    close.addEventListener('click', () => this.close());
    const headerEnd = el('div', 'header-end');
    headerEnd.append(power, close);
    header.append(title, headerEnd);

    const body = el('div', 'body');

    // A tab per speaker playing (with extra speakers): everyone, or one.
    if (this.speakers.length) {
      const tabs = el('div', 'tabs');
      tabs.setAttribute('role', 'tablist');
      const tab = (id: string, label: string) => {
        const button = el('button', 'tab', label);
        button.type = 'button';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(this.tab === id));
        button.classList.toggle('active', this.tab === id);
        const tuned = id !== 'all' && !isFlat(this.speakerSound(id));
        button.classList.toggle('tuned', tuned);
        button.addEventListener('click', () => {
          if (this.tab === id) return;
          this.release();
          this.tab = id;
          this.render();
        });
        return button;
      };
      tabs.append(
        tab('all', t(key('all-speakers'))),
        ...this.speakers.map((speaker) => tab(speaker.id, speaker.label)),
      );
      body.append(tabs);
    }
    const speaker = this.speakers.find((one) => one.id === this.tab);
    if (speaker) {
      body.append(this.renderSpeaker(speaker));
      this.knobs.a = [];
      this.knobs.b = [];
    } else {
      this.renderSides(body);
    }

    // The keys, and the shortcut.
    const footer = el('div', 'footer');
    if (!speaker) {
      footer.append(
        el('span', 'keys left', t(key('keys-left'))),
        el('span', 'keys right', t(key('keys-right'))),
      );
    }
    footer.append(el('span', 'hint', t(key('hint'), { shortcut: SHORTCUT })));

    dialog.append(header, body, footer);
    backdrop.append(dialog);
    shadow.append(backdrop);
    this.showState();
    close.focus();
  }

  /** Everyone's sound: both sides on / off and the fades, then A and B. */
  private renderSides(body: HTMLElement) {
    // Both sides on / off (Shift+Backspace), and the fades.
    const fades = el('div', 'fade-row');
    fades.append(el('span', 'engaged'));
    for (const [name, label] of FADES) {
      const value = this.settings[name];
      const input = range(0, MAX_FADE, 0.1, value);
      const field = new ValueField({
        value,
        label: t(key(label)),
        className: 'fade-value',
        show: formatSeconds,
        parse: (text) => {
          const seconds = parseNumber(text);
          return seconds === undefined
            ? undefined
            : clamp(seconds, 0, MAX_FADE);
        },
        onCommit: (seconds) => {
          input.value = String(seconds);
          this.change({ [name]: seconds });
        },
      });
      input.className = 'fade';
      input.setAttribute('aria-label', t(key(label)));
      input.addEventListener('input', () => {
        const seconds = Number(input.value);
        field.set(seconds);
        this.change({ [name]: seconds });
      });
      const row = el('div', 'fade-field');
      row.append(el('span', 'label', t(key(label))), input, field.input);
      fades.append(row);
    }
    body.append(fades);

    // The two sides.
    const decks = el('div', 'decks');
    decks.append(...SIDES.map((side) => this.renderDeck(side)));
    body.append(decks);
    this.showHands();
  }
}

const styles = `
  :host {
    all: initial;
    position: fixed;
    inset: 0;
    z-index: 2147483647;
    font-family: Roboto, 'Helvetica Neue', Arial, sans-serif;
    --bg: #212121;
    --surface: #2c2c2c;
    --border: rgba(255, 255, 255, 0.12);
    --text: #fff;
    --muted: rgba(255, 255, 255, 0.64);
    --accent: #ff4e45;
    --left: #4fc3f7;
    --right: #ffb74d;
    --live: #3ddc84;
  }
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.6);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .dialog {
    width: min(1080px, 100%);
    max-height: calc(100dvh - 32px);
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
    overflow: hidden;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 12px 12px 20px;
    border-bottom: 1px solid var(--border);
  }
  .title { margin: 0; font-size: 18px; font-weight: 500; }
  .header-end { display: flex; align-items: center; gap: 12px; }
  .power { display: flex; align-items: center; gap: 8px; cursor: pointer; font-size: 14px; color: var(--muted); }
  .close {
    all: unset;
    cursor: pointer;
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    color: var(--muted);
    font-size: 16px;
  }
  .close:hover, .close:focus-visible { background: var(--surface); color: var(--text); }
  .body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 16px 20px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .off .body { opacity: 0.45; }

  .fade-row { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; margin-bottom: 16px; }
  .engaged {
    flex: none;
    padding: 4px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
  }
  .engaged.live { border-color: var(--live); color: var(--live); }
  .fade-field { flex: 1; min-width: 200px; display: flex; align-items: center; gap: 10px; }
  .fade { flex: 1; min-width: 0; accent-color: var(--text); }
  .label { font-size: 14px; white-space: nowrap; }

  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
  .tab {
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    cursor: pointer;
    max-width: 260px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tab:hover { color: var(--text); }
  .tab.active { border-color: var(--accent); color: var(--text); background: var(--surface); }
  .tab.tuned::after { content: ' •'; color: var(--accent); }
  .speaker-deck { max-width: 560px; margin: 0 auto; }
  .speaker-name { font-size: 15px; font-weight: 500; color: var(--text); }
  .speaker-hint { margin: 4px 0 12px; font-size: 12px; color: var(--muted); }
  .decks { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .deck {
    min-width: 0;
    padding: 12px;
    border: 2px solid var(--border);
    border-radius: 14px;
    transition: border-color 0.15s;
  }
  .deck.live { border-color: var(--live); }
  .deck-head {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    margin-bottom: 10px;
    border-radius: 8px;
    cursor: pointer;
  }
  .deck-head:hover, .deck-head:focus-visible { background: var(--surface); }
  .deck-name { font-size: 20px; font-weight: 700; }
  .deck-status {
    padding: 2px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 12px;
    color: var(--muted);
  }
  .deck.live .deck-status { border-color: var(--live); color: var(--live); }

  .mixer {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 4px;
    padding: 8px 4px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .knob {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 6px 2px;
    border: 2px solid transparent;
    border-radius: 10px;
    min-width: 0;
  }
  .knob.left { border-color: var(--left); }
  .knob.right { border-color: var(--right); }
  .knob-label { font-size: 11px; font-weight: 500; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
  .dial { width: 60px; height: 60px; cursor: ns-resize; touch-action: none; }
  .track, .level { fill: none; stroke-width: 7; stroke-linecap: round; }
  .track { stroke: rgba(255, 255, 255, 0.12); }
  .level { stroke: var(--accent); }
  .cap { fill: #3a3a3a; stroke: rgba(255, 255, 255, 0.18); stroke-width: 1.5; }
  .pointer { stroke: #fff; stroke-width: 4; stroke-linecap: round; }
  .knob-value, .band-value, .fade-value {
    box-sizing: border-box;
    padding: 2px 4px;
    background: transparent;
    color: var(--text);
    border: 1px solid transparent;
    border-radius: 6px;
    font: inherit;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  .knob-value:hover, .band-value:hover, .fade-value:hover { border-color: var(--border); }
  .knob-value:focus, .band-value:focus, .fade-value:focus {
    border-color: var(--accent);
    background: var(--bg);
    outline: none;
  }
  .knob-value { width: 100%; font-size: 12px; }
  .band-value { width: 100%; min-width: 0; padding: 2px 0; font-size: 11px; color: var(--muted); }
  .fade-value { width: 56px; font-size: 13px; color: var(--muted); }
  .hands { display: flex; gap: 4px; height: 18px; }
  .hand {
    display: none;
    padding: 0 6px;
    border-radius: 9px;
    font-size: 11px;
    line-height: 18px;
    font-weight: 500;
    color: #111;
  }
  .hand.left { background: var(--left); }
  .hand.right { background: var(--right); }
  .knob.left .hand.left, .knob.right .hand.right { display: inline-block; }

  .section-title {
    margin: 16px 0 8px;
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .preset-row { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
  .preset-row .select { flex: 1; min-width: 0; }
  .select, .button {
    padding: 6px 10px;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    font: inherit;
    font-size: 13px;
  }
  .button { cursor: pointer; }
  .button:hover { border-color: rgba(255, 255, 255, 0.3); }
  .graphic {
    display: grid;
    grid-template-columns: repeat(10, 1fr);
    gap: 2px;
    padding: 8px 2px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .band { display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 0; }
  .band-label { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .vertical {
    writing-mode: vertical-lr;
    direction: rtl;
    width: 20px;
    height: 120px;
    margin: 0;
    accent-color: var(--accent);
  }
  .switch {
    appearance: none;
    flex: none;
    width: 36px;
    height: 20px;
    margin: 0;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.3);
    position: relative;
    cursor: pointer;
    transition: background 0.15s;
  }
  .switch::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s;
  }
  .switch:checked { background: var(--accent); }
  .switch:checked::after { transform: translateX(16px); }
  .switch:focus-visible, input[type='range']:focus-visible, .select:focus-visible, .button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    padding: 10px 20px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
  }
  .keys { font-weight: 500; }
  .keys.left { color: var(--left); }
  .keys.right { color: var(--right); }
  .hint { margin-left: auto; }
  @media (max-width: 820px) {
    .decks { grid-template-columns: 1fr; }
  }
`;
