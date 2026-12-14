/**
 * The Auto DJ view (Cmd+Shift+D): a floating window over the app (drag it
 * by its title bar, resize it from its corner), that can shrink to a mini
 * bar, or pop out into a window of its own. It turns Auto DJ on / off,
 * picks its moves, and shows it working live: the playing song's part and
 * where it mixes out, the phrase it's in (beat by beat) with the move
 * coming up, the next song and the transition into it, the music's
 * spectrum with Auto DJ's EQ and filters over it, and its log. A sidebar
 * lists the upcoming songs that match the playing one, to mix into next or
 * go back and forth with.
 */
import { t } from '@/i18n';
import {
  TRANSITION_STYLES,
  type TransitionStyle,
} from '@/plugins/seamless-crossfade/settings';
import {
  type AutoDjEvent,
  type AutoDjMatch,
  type AutoDjSong,
  type AutoDjStatus,
  clockTime,
} from '@/plugins/utils/renderer/dj-registry';
import { draggable } from '@/plugins/utils/renderer/drag';

import {
  type AutoDjSoundStatus,
  type Effect,
  beatsText,
  depthText,
  directionText,
  effectName,
  moveLayers,
  moveName,
} from './auto-dj';
import {
  type AutoDjSource,
  HIGH_HZ,
  LOW_HZ,
  SPECTRUM_HZ,
} from './auto-dj-source';
import {
  AUTO_DJ_COMBOS,
  AUTO_DJ_MOVES,
  AUTO_DJ_SINGLE_MOVES,
  type Move,
  type SoundSettings,
} from './settings';

const key = (name: string) => `plugins.sound.auto-dj.${name}`;

const isMac = navigator.platform.toLowerCase().includes('mac');
export const AUTO_DJ_SHORTCUT = isMac ? '⌘⇧D' : 'Ctrl+Shift+D';

export const isAutoDjShortcut = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) &&
  event.shiftKey &&
  !event.altKey &&
  event.code === 'KeyD';

/** Text is refreshed this often (ms); the spectrum and beats every frame. */
const TEXT_EVERY = 200;
/** Spectrum: levels shown (dB). */
const FLOOR_DB = -100;
const TOP_DB = -20;
/** Auto DJ's curve: ± this many dB fills the height. */
const CURVE_DB = 30;
const LOG_SHOWN = 40;
const BEATS = 32;
/** Where the window is, its size, and how it's shown (kept between uses). */
// (A new name with the sidebar: the old, narrow size isn't used.)
const STORE = 'peard:auto-dj-view-2';
const MARGIN = 8;

type Mode = 'full' | 'mini';
interface Place {
  x?: number;
  y?: number;
  width: number;
  height: number;
  mode: Mode;
}
const DEFAULT_PLACE: Place = { width: 720, height: 720, mode: 'full' };
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;

const loadPlace = (): Place => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Place>;
    return {
      x: typeof saved.x === 'number' ? saved.x : undefined,
      y: typeof saved.y === 'number' ? saved.y : undefined,
      width: Math.max(MIN_WIDTH, saved.width ?? DEFAULT_PLACE.width),
      height: Math.max(MIN_HEIGHT, saved.height ?? DEFAULT_PLACE.height),
      mode: saved.mode === 'mini' ? 'mini' : 'full',
    };
  } catch {
    return { ...DEFAULT_PLACE };
  }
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

const iconButton = (className: string, icon: string, label: string) => {
  const button = el('button', `icon ${className}`, icon);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  return button;
};

const db = (value: number) =>
  `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(1)} dB`;

const songMeta = (song: AutoDjSong) =>
  [
    song.bpm ? `${Math.round(song.bpm)} BPM` : undefined,
    song.camelot ? `${song.camelot} (${song.key})` : undefined,
  ]
    .filter(Boolean)
    .join(' · ') || t(key('analysing'));

const styleName = (style: string) =>
  t(`plugins.seamless-crossfade.settings.style.${style}`);

export interface AutoDjPanelOptions {
  /** It's in a window of its own (filling it). */
  ownWindow?: boolean;
  /**
   * It's part of a page (the player page's dashboard, under the song's
   * image): no window around it, laid out in one column.
   */
  embedded?: boolean;
  /** Pop it out into a window of its own. */
  popOut?: () => void;
}

export class AutoDjPanel {
  private host?: HTMLElement;
  private frame?: number;
  private lastText = 0;
  private unlisten?: () => void;
  private resizer?: ResizeObserver;
  /** Stops the title bar's dragging. */
  private undrag?: () => void;
  private place = loadPlace();
  private readonly fields: Record<string, HTMLElement> = {};
  private cells: HTMLElement[] = [];
  private miniCells: HTMLElement[] = [];
  private moveButtons = new Map<Move, { toggle: HTMLInputElement; cue: HTMLButtonElement }>();
  private beatShown = '';
  private matchesShown = '';

  constructor(
    private readonly source: AutoDjSource,
    private readonly options: AutoDjPanelOptions = {},
  ) {}

  private settings() {
    return this.source.settings();
  }

  /** Not a floating window (its own window, or part of a page). */
  private get fixed() {
    return !!(this.options.ownWindow || this.options.embedded);
  }

  /** Part of a page: scrolled into view (its live drawing only then). */
  private inView = true;
  private viewWatch?: IntersectionObserver;

  private change(patch: Partial<SoundSettings>) {
    this.source.act({ type: 'change', patch });
  }

  toggle() {
    if (this.host) this.close();
    else this.open();
  }

  /** Show it: floating over the app, or (embedded) at the end of `parent`. */
  open(parent: Element = document.body) {
    if (this.host) return;
    const host = document.createElement('auto-dj-panel');
    const shadow = host.attachShadow({ mode: 'open' });
    // Typing and keys inside it stay its own (not YouTube Music's).
    for (const type of ['keydown', 'keyup', 'keypress']) {
      host.addEventListener(type, (event) => {
        const keyboard = event as KeyboardEvent;
        if (isAutoDjShortcut(keyboard)) return;
        event.stopPropagation();
        if (
          type === 'keydown' &&
          keyboard.key === 'Escape' &&
          !this.fixed
        ) {
          this.close();
        }
      });
    }
    shadow.innerHTML = `<style>${styles}</style>`;
    if (this.options.ownWindow) host.classList.add('own-window');
    if (this.options.embedded) {
      host.classList.add('embedded');
      this.viewWatch = new IntersectionObserver((entries) => {
        this.inView = entries.some((entry) => entry.isIntersecting);
      });
      this.viewWatch.observe(host);
    }
    this.host = host;
    parent.append(host);
    this.render();
    this.unlisten = this.source.onLog((event) => this.addLog(event));
    window.addEventListener('resize', this.onWindowResize);
    this.startLoop();
  }

  close() {
    this.stopLoop();
    this.undrag?.();
    this.undrag = undefined;
    window.removeEventListener('resize', this.onWindowResize);
    this.unlisten?.();
    this.unlisten = undefined;
    this.resizer?.disconnect();
    this.resizer = undefined;
    this.viewWatch?.disconnect();
    this.viewWatch = undefined;
    this.inView = true;
    this.host?.remove();
    this.host = undefined;
    this.cells = [];
    this.miniCells = [];
    this.moveButtons.clear();
    this.matchesShown = '';
  }

  private startLoop() {
    this.stopLoop();
    const loop = (now: number) => {
      this.frame = requestAnimationFrame(loop);
      if (!this.inView) return;
      if (this.place.mode === 'full' || this.fixed) {
        this.drawSpectrum();
      }
      this.showBeat();
      if (now - this.lastText >= TEXT_EVERY) {
        this.lastText = now;
        this.update();
      }
    };
    this.frame = requestAnimationFrame(loop);
  }

  private stopLoop() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  private savePlace() {
    try {
      localStorage.setItem(STORE, JSON.stringify(this.place));
    } catch {}
  }

  /** Where the window goes: where it was, kept inside the app's window. */
  private applyPlace() {
    const host = this.host;
    const win = host?.shadowRoot?.querySelector<HTMLElement>('.window');
    if (!host || !win || this.fixed) return;
    const mini = this.place.mode === 'mini';
    const width = Math.min(this.place.width, window.innerWidth - (2 * MARGIN));
    win.style.width = `${width}px`;
    win.style.height = mini
      ? ''
      : `${Math.min(this.place.height, window.innerHeight - (2 * MARGIN))}px`;
    const box = win.getBoundingClientRect();
    const x = this.place.x ?? window.innerWidth - box.width - (2 * MARGIN);
    const y = this.place.y ?? 72;
    const maxX = Math.max(MARGIN, window.innerWidth - box.width - MARGIN);
    const maxY = Math.max(MARGIN, window.innerHeight - box.height - MARGIN);
    host.style.left = `${Math.min(Math.max(MARGIN, x), maxX)}px`;
    host.style.top = `${Math.min(Math.max(MARGIN, y), maxY)}px`;
  }

  private readonly onWindowResize = () => this.applyPlace();

  private setMode(mode: Mode) {
    this.place.mode = mode;
    this.savePlace();
    this.render();
  }

  /** Drag the window by its title bar. */
  private makeDraggable(handle: HTMLElement) {
    this.undrag?.();
    let dx = 0;
    let dy = 0;
    this.undrag = draggable(handle, {
      start: (event) => {
        const host = this.host;
        if (!host) return false;
        const box = host.getBoundingClientRect();
        dx = event.clientX - box.left;
        dy = event.clientY - box.top;
        return true;
      },
      move: (moved) => {
        this.place.x = moved.clientX - dx;
        this.place.y = moved.clientY - dy;
        this.applyPlace();
      },
      end: () => {
        const placed = this.host?.getBoundingClientRect();
        if (!placed) return;
        this.place.x = placed.left;
        this.place.y = placed.top;
        this.savePlace();
      },
    });
  }

  private render() {
    const shadow = this.host?.shadowRoot;
    if (!shadow) return;
    shadow.querySelector('.window')?.remove();
    this.resizer?.disconnect();
    this.cells = [];
    this.miniCells = [];
    this.moveButtons.clear();
    this.beatShown = '';
    const own = this.fixed;
    const mini = !own && this.place.mode === 'mini';
    this.matchesShown = '';

    const win = el('div', mini ? 'window mini' : 'window');
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-label', t(key('title')));

    // Title bar: drag handle, on / off, mini, close.
    const bar = el('div', 'titlebar');
    const title = el('div', 'title');
    this.fields.dot = el('span', 'dot');
    title.append(this.fields.dot, el('span', '', t(key('title'))));
    const power = el('label', 'power');
    const powerSwitch = document.createElement('input');
    powerSwitch.type = 'checkbox';
    powerSwitch.className = 'switch';
    powerSwitch.checked = this.settings().autoDj;
    powerSwitch.setAttribute('aria-label', t(key('on')));
    powerSwitch.addEventListener('change', () => {
      this.change({ autoDj: powerSwitch.checked });
      this.update();
    });
    this.fields.switch = powerSwitch;
    power.append(el('span', 'power-label', t(key('on'))), powerSwitch);
    const buttons = el('div', 'buttons');
    const size = iconButton(
      'size',
      mini ? '▢' : '–',
      t(key(mini ? 'expand' : 'minimize')),
    );
    size.addEventListener('click', () => this.setMode(mini ? 'full' : 'mini'));
    const close = iconButton('close', '✕', t(key('close')));
    close.addEventListener('click', () => this.close());
    const popOut = this.options.popOut;
    if (popOut) {
      const pop = iconButton('pop', '⧉', t(key('pop-out')));
      pop.addEventListener('click', () => popOut());
      buttons.append(pop);
    }
    // (Its own window has the system's buttons.)
    if (!own) buttons.append(size, close);
    bar.append(title, power, buttons);
    if (!own) this.makeDraggable(bar);
    win.append(bar);

    if (mini) this.renderMini(win);
    else this.renderFull(win);

    shadow.append(win);
    this.applyPlace();
    if (!mini && !own) {
      // Resized from its corner: remember the size.
      this.resizer = new ResizeObserver(() => {
        const box = win.getBoundingClientRect();
        if (!box.width || !box.height || this.place.mode === 'mini') return;
        this.place.width = Math.round(box.width);
        this.place.height = Math.round(box.height);
        this.savePlace();
      });
      this.resizer.observe(win);
    }
    this.update();
  }

  /** The mini bar: now → next, the phrase, the move. */
  private renderMini(win: HTMLElement) {
    const body = el('div', 'mini-body');
    this.fields.miniSongs = el('div', 'mini-songs');
    this.fields.miniTime = el('div', 'meta');
    const meter = el('div', 'meter small');
    this.miniCells = this.fillMeter(meter);
    this.fields.miniMove = el('div', 'mini-move');
    body.append(this.fields.miniSongs, this.fields.miniTime, meter, this.fields.miniMove);
    win.append(body);
  }

  private fillMeter(meter: HTMLElement) {
    const cells: HTMLElement[] = [];
    for (let bar = 0; bar < BEATS / 4; bar++) {
      const group = el('div', 'bar');
      for (let beat = 0; beat < 4; beat++) {
        const cell = el('span', 'cell');
        group.append(cell);
        cells.push(cell);
      }
      meter.append(group);
    }
    return cells;
  }

  private renderFull(win: HTMLElement) {
    const f = this.fields;
    const body = el('div', 'body');
    f.off = el('div', 'off-note', t(key('off')));

    // Now playing: its part, where it mixes out, and the phrase.
    const now = el('section', 'card');
    const nowHead = el('div', 'card-head');
    const mixNow = el('button', 'action', t(key('mix-now')));
    mixNow.type = 'button';
    mixNow.title = t(key('mix-now-hint'));
    mixNow.addEventListener('click', () => this.mixNow());
    f.mixNow = mixNow;
    nowHead.append(el('div', 'card-label', t(key('now'))), mixNow);
    f.nowTitle = el('div', 'song-title');
    f.nowMeta = el('div', 'meta');
    const timeline = el('div', 'timeline');
    f.part = el('div', 'part');
    f.mix = el('div', 'mix');
    f.moveMark = el('div', 'move-mark');
    f.head = el('div', 'head');
    timeline.append(f.part, f.mix, f.moveMark, f.head);
    f.nowTime = el('div', 'meta');
    const meter = el('div', 'meter');
    this.cells = this.fillMeter(meter);
    f.phrase = el('div', 'meta');
    now.append(nowHead, f.nowTitle, f.nowMeta, timeline, f.nowTime, meter, f.phrase);

    // Up next.
    const next = el('section', 'card');
    const nextHead = el('div', 'card-head');
    const clear = el('button', 'action', t(key('clear-queue')));
    clear.type = 'button';
    clear.title = t(key('clear-queue-hint'));
    clear.addEventListener('click', () =>
      this.source.act({ type: 'clear-queue' }),
    );
    f.clearQueue = clear;
    nextHead.append(el('div', 'card-label', t(key('next'))), clear);
    f.nextTitle = el('div', 'song-title');
    f.nextMeta = el('div', 'meta');
    f.transition = el('div', 'transition');
    f.nextStart = el('div', 'meta');
    // The transition into it: Auto DJ's pick, or one chosen here.
    const mix = el('label', 'play-from');
    const mixSelect = document.createElement('select');
    mixSelect.replaceChildren(
      ...['', ...TRANSITION_STYLES].map((style) => {
        const node = document.createElement('option');
        node.value = style;
        node.textContent = style ? styleName(style) : t(key('transition-auto'));
        return node;
      }),
    );
    mixSelect.addEventListener('change', () => {
      const videoId = mixSelect.dataset.videoId;
      if (!videoId) return;
      this.source.act({
        type: 'choose-transition',
        videoId,
        style: (mixSelect.value || undefined) as TransitionStyle | undefined,
      });
    });
    f.mixSelect = mixSelect;
    mix.title = t(key('transition-pick-hint'));
    mix.append(el('span', '', t(key('transition-pick'))), mixSelect);
    const backToggle = el('label', 'eq-toggle back-toggle');
    const backInput = document.createElement('input');
    backInput.type = 'checkbox';
    backInput.addEventListener('change', () =>
      this.change({ autoDjBackAndForth: backInput.checked }),
    );
    f.backInput = backInput;
    backToggle.title = t(key('back-and-forth-hint'));
    backToggle.append(backInput, el('span', '', t(key('back-and-forth'))));
    const from = el('label', 'play-from');
    const fromSelect = document.createElement('select');
    fromSelect.addEventListener('change', () => {
      const id = fromSelect.value;
      const title = fromSelect.selectedOptions[0]?.textContent ?? id;
      this.change({ autoDjPlaylist: id ? { id, title } : undefined });
      if (id) this.source.act({ type: 'load-playlist', playlistId: id });
    });
    f.fromSelect = fromSelect;
    from.title = t(key('play-from-hint'));
    from.append(el('span', '', t(key('play-from'))), fromSelect);
    const queueToggle = el('label', 'eq-toggle');
    const queueInput = document.createElement('input');
    queueInput.type = 'checkbox';
    queueInput.addEventListener('change', () =>
      this.change({ autoDjQueueOnly: queueInput.checked }),
    );
    f.queueInput = queueInput;
    queueToggle.title = t(key('queue-only-hint'));
    queueToggle.append(queueInput, el('span', '', t(key('queue-only'))));
    next.append(
      nextHead,
      f.nextTitle,
      f.nextMeta,
      f.transition,
      f.nextStart,
      mix,
      from,
      backToggle,
      queueToggle,
    );

    // The sound: the move, spectrum and Auto DJ's curve, the sends.
    const sound = el('section', 'card');
    f.move = el('div', 'move');
    f.moveShape = el('div', 'meta');
    const canvas = document.createElement('canvas');
    canvas.className = 'spectrum';
    f.canvas = canvas;
    const legend = el('div', 'legend');
    legend.append(
      el('span', 'key-music', t(key('legend-music'))),
      el('span', 'key-curve', t(key('legend-curve'))),
    );
    f.sends = el('div', 'sends');
    f.eq = el('div', 'eq');
    f.measured = el('div', 'meta');
    sound.append(
      el('div', 'card-label', t(key('sound'))),
      f.move,
      f.moveShape,
      canvas,
      legend,
      f.sends,
      f.eq,
      f.measured,
    );

    // Its moves: which it may do, cue one, how often; the auto EQ.
    const moves = el('section', 'card');
    const list = el('div', 'moves');
    const combos = el('div', 'moves');
    for (const move of [...AUTO_DJ_SINGLE_MOVES, ...AUTO_DJ_COMBOS]) {
      const row = el('div', 'move-row');
      const label = el('label', 'move-toggle');
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.addEventListener('change', () => {
        const chosen = AUTO_DJ_MOVES.filter((each) =>
          each === move
            ? toggle.checked
            : this.settings().autoDjMoves.includes(each),
        );
        this.change({ autoDjMoves: chosen });
      });
      label.append(toggle, el('span', '', moveName(move)));
      const cue = el('button', 'cue', '▶');
      cue.type = 'button';
      cue.title = t(key('cue'));
      cue.setAttribute('aria-label', `${t(key('cue'))}: ${moveName(move)}`);
      cue.addEventListener('click', () => {
        this.source.act({ type: 'cue', move });
        this.update();
      });
      if ((AUTO_DJ_COMBOS as readonly Move[]).includes(move)) {
        row.title = moveLayers(move).map(effectName).join(' + ');
      }
      row.append(label, cue);
      ((AUTO_DJ_COMBOS as readonly Move[]).includes(move) ? combos : list).append(row);
      this.moveButtons.set(move, { toggle, cue });
    }
    const amount = el('label', 'amount');
    const amountInput = document.createElement('input');
    amountInput.type = 'range';
    amountInput.min = '0';
    amountInput.max = '1';
    amountInput.step = '0.05';
    amountInput.value = String(this.settings().autoDjAmount);
    f.amountValue = el('span', 'amount-value');
    amountInput.addEventListener('input', () => {
      this.change({ autoDjAmount: Number(amountInput.value) });
      this.update();
    });
    f.amountInput = amountInput;
    amount.append(el('span', '', t(key('amount'))), amountInput, f.amountValue);
    const eq = el('label', 'eq-toggle');
    const eqInput = document.createElement('input');
    eqInput.type = 'checkbox';
    eqInput.addEventListener('change', () => this.change({ autoDjEq: eqInput.checked }));
    f.eqInput = eqInput;
    eq.append(eqInput, el('span', '', t(key('auto-eq'))));
    moves.append(
      el('div', 'card-label', t(key('moves-title'))),
      list,
      el('div', 'sub-label', t(key('combos-title'))),
      combos,
      amount,
      eq,
    );

    // What it did.
    const log = el('section', 'card');
    f.log = el('ol', 'log');
    log.append(el('div', 'card-label', t(key('log-title'))), f.log);
    for (const event of this.source.log().slice(-LOG_SHOWN)) this.addLog(event);

    // The sidebar: upcoming songs that match the playing one.
    const side = el('aside', 'side');
    const matches = el('section', 'card');
    f.matchesHint = el('div', 'meta');
    f.matches = el('ol', 'matches');
    matches.append(
      el('div', 'card-label', t(key('matches-title'))),
      f.matchesHint,
      f.matches,
    );
    side.append(matches);

    const main = el('div', 'main-col');
    main.append(f.off, now, next, sound, moves, log);
    body.append(main, side);
    const footer = el('div', 'footer', t(key('hint'), { shortcut: AUTO_DJ_SHORTCUT }));
    win.append(body, footer);
  }

  /** Start the mix into the next song now (its transition, as picked). */
  private mixNow() {
    this.source.act({ type: 'mix-now' });
  }

  private addLog(event: AutoDjEvent) {
    const list = this.fields.log;
    // (Also before the list is on the page: the view filling in its past.)
    if (!list || !this.host) return;
    list.querySelector('.empty')?.remove();
    const item = el('li', 'entry');
    const time = new Date(event.at).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    item.append(el('span', 'at', time), el('span', 'text', event.text));
    list.prepend(item);
    while (list.children.length > LOG_SHOWN) list.lastElementChild?.remove();
  }

  /** The text, timeline, marks and controls. */
  private update() {
    if (!this.host) return;
    const settings = this.settings();
    const on = settings.autoDj;
    const f = this.fields;
    (f.switch as HTMLInputElement).checked = on;
    f.dot?.classList.toggle('on', on);
    this.host.shadowRoot?.querySelector('.window')?.classList.toggle('is-off', !on);
    const status: AutoDjStatus = this.source.status();
    const sound = this.source.sound();
    if (this.place.mode === 'mini' && !this.fixed) {
      this.showMini(status, sound);
      return;
    }
    if (f.log?.isConnected && !f.log.children.length) {
      f.log.append(el('li', 'empty', t(key('log-empty'))));
    }
    this.showSongs(status, sound);
    this.showSound(status, sound);
    this.showMatches(status, on);
    for (const [move, { toggle, cue }] of this.moveButtons) {
      toggle.checked = settings.autoDjMoves.includes(move);
      cue.classList.toggle('cued', sound.cued === move);
      cue.classList.toggle('playing', sound.move?.move === move);
      cue.disabled = !on;
    }
    const amount = f.amountInput as HTMLInputElement;
    if (this.host.shadowRoot?.activeElement !== amount) {
      amount.value = String(settings.autoDjAmount);
    }
    f.amountValue.textContent = `${Math.round(settings.autoDjAmount * 100)}%`;
    (f.eqInput as HTMLInputElement).checked = settings.autoDjEq;
    (f.backInput as HTMLInputElement).checked = settings.autoDjBackAndForth;
    (f.queueInput as HTMLInputElement).checked = settings.autoDjQueueOnly;
    this.showPlayFrom(settings.autoDjPlaylist);
    (f.clearQueue as HTMLButtonElement).disabled = !status.playing;
    (f.mixNow as HTMLButtonElement).disabled = !status.playing || !status.next;
  }

  private moveLine(status: AutoDjStatus, sound: AutoDjSoundStatus) {
    if (!sound.on) return { text: '', active: false };
    const move = sound.move;
    const time = status.playing?.time ?? 0;
    if (!move) {
      return {
        text: sound.cued
          ? t(key('move-cued'), { move: moveName(sound.cued) })
          : t(key('move-waiting')),
        active: false,
      };
    }
    const name = moveName(move.move);
    if (time < move.from) {
      return {
        text: t(key('move-next'), {
          move: name,
          seconds: (move.from - time).toFixed(1),
        }),
        active: false,
      };
    }
    return {
      text: t(key(time < move.at ? 'move-now' : 'move-back'), { move: name }),
      active: true,
    };
  }

  private showMini(status: AutoDjStatus, sound: AutoDjSoundStatus) {
    const f = this.fields;
    const playing = status.playing;
    const next = status.next;
    f.miniSongs.textContent = playing
      ? `${playing.title ?? playing.videoId}${next ? `  ${next.back ? '↩' : '→'}  ${next.title ?? next.videoId}` : ''}`
      : t(key('nothing'));
    f.miniTime.textContent =
      playing?.mixAt !== undefined
        ? playing.mixAt > playing.time
          ? t(key('mixes-out-in'), {
              time: clockTime(playing.mixAt - playing.time),
              at: clockTime(playing.mixAt),
            })
          : t(key('mixing'))
        : '';
    const line = this.moveLine(status, sound);
    f.miniMove.textContent = line.text;
    f.miniMove.classList.toggle('active', line.active);
  }

  private showSongs(status: AutoDjStatus, sound: AutoDjSoundStatus) {
    const f = this.fields;
    const playing = status.playing;
    f.nowTitle.textContent = playing?.title ?? t(key('nothing'));
    f.nowMeta.textContent = playing ? songMeta(playing) : '';
    const length = playing?.duration ?? 0;
    const share = (time: number) =>
      `${Math.min(100, Math.max(0, (time / (length || 1)) * 100))}%`;
    const place = (node: HTMLElement, from?: number, to?: number) => {
      if (from === undefined || to === undefined || !length) {
        node.style.display = 'none';
        return;
      }
      node.style.display = '';
      node.style.left = share(from);
      node.style.width = `calc(${share(to)} - ${share(from)})`;
    };
    if (playing) {
      const end = playing.end ?? playing.duration;
      place(f.part, playing.start, end);
      place(f.mix, playing.mixAt, end);
      place(f.moveMark, sound.move?.from, sound.move?.at);
      f.head.style.display = length ? '' : 'none';
      f.head.style.left = share(playing.time);
      const parts = [`${clockTime(playing.time)} / ${clockTime(length)}`];
      if (playing.mixAt !== undefined) {
        const left = playing.mixAt - playing.time;
        parts.push(
          left > 0
            ? t(key('mixes-out-in'), {
                time: clockTime(left),
                at: clockTime(playing.mixAt),
              })
            : t(key('mixing')),
        );
      }
      f.nowTime.textContent = parts.join(' · ');
    } else {
      for (const node of [f.part, f.mix, f.moveMark, f.head]) {
        node.style.display = 'none';
      }
      f.nowTime.textContent = '';
    }
    const phrase = sound.phrase;
    f.phrase.textContent =
      phrase?.beat !== undefined
        ? (phrase.guessed ? '≈ ' : '') +
          t(key('phrase'), {
            bar: String(Math.floor(phrase.beat / 4) + 1),
            beat: String((phrase.beat % 4) + 1),
            bpm: String(Math.round(phrase.bpm)),
          })
        : playing
          ? t(key('phrase-unknown'))
          : '';

    const next = status.next;
    f.nextTitle.textContent = next
      ? `${next.back ? '↩ ' : ''}${next.title ?? next.videoId}`
      : t(key('no-next'));
    f.nextMeta.textContent = next ? songMeta(next) : '';
    f.transition.textContent = next?.transition
      ? t(key('transition'), {
          style: styleName(next.transition.style),
          seconds: next.transition.length.toFixed(0),
        })
      : next
        ? t(key('transition-default'))
        : '';
    const mixSelect = f.mixSelect as HTMLSelectElement;
    mixSelect.disabled = !next;
    mixSelect.dataset.videoId = next?.videoId ?? '';
    // (Not while it's being picked from.)
    if (this.host?.shadowRoot?.activeElement !== mixSelect) {
      mixSelect.value = next?.chosen ? (next.transition?.style ?? '') : '';
    }
    f.nextStart.textContent =
      next?.startAt !== undefined
        ? t(key('starts-at'), { time: clockTime(next.startAt) })
        : '';
  }

  private showSound(status: AutoDjStatus, sound: AutoDjSoundStatus) {
    const f = this.fields;
    const line = this.moveLine(status, sound);
    f.move.textContent = line.text;
    f.move.classList.toggle('active', line.active);
    const move = sound.move;
    const layers = move ? moveLayers(move.move) : [];
    f.moveShape.textContent = move
      ? (layers.length > 1 ? `${layers.map(effectName).join(' + ')} · ` : '') +
        t(key('move-shape'), {
          build: beatsText(move.build),
          back: beatsText(move.back),
          depth: depthText(move.depth),
          direction: directionText(move.direction),
          impact: String(Math.round(move.impact * 100)),
        })
      : '';
    f.sends.textContent = Object.entries(this.source.sends())
      .filter(([, level]) => level > 0.02)
      .map(
        ([effect, level]) =>
          `${effectName(effect as Effect)} ${Math.round(level * 100)}%`,
      )
      .join(' · ');
    f.eq.textContent = sound.eq
      ? t(key('eq'), { bass: db(sound.bass), treble: db(sound.treble) })
      : t(key('eq-off'));
    f.measured.textContent =
      sound.lowVsMid !== undefined && sound.highVsMid !== undefined
        ? t(key('measured'), {
            low: db(sound.lowVsMid),
            targetLow: db(sound.targetLow),
            high: db(sound.highVsMid),
            targetHigh: db(sound.targetHigh),
          })
        : t(key('measuring'));
  }

  /** The phrase meter: beats gone, the beat now, the move's beats. */
  private showBeat() {
    const mini = this.place.mode === 'mini' && !this.fixed;
    const cells = mini ? this.miniCells : this.cells;
    if (!cells.length) return;
    const sound = this.source.sound();
    const phrase = sound.phrase;
    const move = sound.move;
    // Each cell's beat time: the move's build and its way back, lit.
    const kinds = cells.map((_, i) => {
      if (phrase?.start === undefined || !move) return '';
      const at = phrase.start + ((i + 0.5) * phrase.beatLength);
      if (at >= move.from && at < move.at) return 'build';
      if (at >= move.at && at < move.end) return 'back';
      return '';
    });
    const beat = phrase?.beat ?? -1;
    const shown = `${beat}/${kinds.join(',')}`;
    if (shown === this.beatShown) return;
    this.beatShown = shown;
    cells.forEach((cell, i) => {
      cell.classList.toggle('past', i < beat);
      cell.classList.toggle('now', i === beat);
      cell.classList.toggle('build', kinds[i] === 'build');
      cell.classList.toggle('back', kinds[i] === 'back');
    });
  }

  /** The "play from" dropdown: the queue, or one of the user's playlists. */
  private showPlayFrom(chosen: { id: string; title: string } | undefined) {
    const select = this.fields.fromSelect as HTMLSelectElement | undefined;
    if (!select) return;
    const playlists = [...this.source.playlists()];
    // The chosen one, even before the list is loaded (or if it's not in it).
    if (chosen && !playlists.some((playlist) => playlist.id === chosen.id)) {
      playlists.unshift(chosen);
    }
    const options = [
      { id: '', title: t(key('your-queue')) },
      ...playlists,
    ];
    const shown = options.map((option) => option.id).join('/');
    if (select.dataset.shown !== shown) {
      select.dataset.shown = shown;
      select.replaceChildren(
        ...options.map((option) => {
          const node = document.createElement('option');
          node.value = option.id;
          node.textContent = option.title;
          return node;
        }),
      );
    }
    if (this.host?.shadowRoot?.activeElement !== select) {
      select.value = chosen?.id ?? '';
    }
  }

  /** The sidebar: upcoming songs that match, with their buttons. */
  private showMatches(status: AutoDjStatus, on: boolean) {
    const f = this.fields;
    if (!f.matches) return;
    const matches = this.source.matches();
    const bpm = status.playing?.bpm;
    f.matchesHint.textContent = !on
      ? t(key('matches-off'))
      : !status.playing
        ? ''
        : bpm === undefined
          ? t(key('analysing'))
          : matches.length
            ? t(key('matches-hint'), {
                bpm: String(Math.round(bpm)),
              })
            : t(key('matches-none'), { bpm: String(Math.round(bpm)) });
    // Rebuilt only when what it shows changes (the buttons stay put).
    const shown = JSON.stringify([on, matches]);
    if (shown === this.matchesShown) return;
    this.matchesShown = shown;
    f.matches.replaceChildren(
      ...matches.map((match) => this.matchRow(match, on)),
    );
  }

  private matchRow(match: AutoDjMatch, on: boolean) {
    const row = el('li', 'match');
    const text = el('div', 'match-text');
    const tempo = `${Math.round(match.bpm ?? 0)} BPM (${
      // (The gap is a log2 ratio: as a percentage.)
      match.gap < 0.005 ? '=' : `±${(((2 ** match.gap) - 1) * 100).toFixed(0)}%`
    })`;
    const meta = el('div', 'meta', tempo);
    if (match.camelot) {
      meta.append(' · ');
      const keyText = el('span', match.keyFits ? 'fits' : 'clash', match.camelot);
      keyText.title = t(key(match.keyFits ? 'key-fits' : 'key-clash'));
      meta.append(keyText);
    }
    text.append(el('div', 'match-title', match.title ?? match.videoId), meta);
    if (match.thumbnail) {
      const cover = document.createElement('img');
      cover.className = 'cover';
      cover.src = match.thumbnail;
      cover.alt = '';
      cover.loading = 'lazy';
      row.append(cover);
    }
    const buttons = el('div', 'match-buttons');
    const next = el('button', 'action', t(key(match.next ? 'is-next' : 'play-next')));
    next.type = 'button';
    next.title = t(key('play-next-hint'));
    next.disabled = !on || match.next;
    next.addEventListener('click', () =>
      this.source.act({ type: 'play-next', videoId: match.videoId }),
    );
    const back = el('button', 'action back', '↩');
    back.type = 'button';
    back.title = t(key('back-with-hint'));
    back.setAttribute('aria-label', t(key('back-with-hint')));
    back.disabled = !on || !match.canBack;
    back.addEventListener('click', () =>
      this.source.act({ type: 'back-with', videoId: match.videoId }),
    );
    buttons.append(next, back);
    row.append(text, buttons);
    return row;
  }

  /** The incoming music's spectrum, and Auto DJ's curve over it. */
  private drawSpectrum() {
    const canvas = this.fields.canvas as HTMLCanvasElement | undefined;
    if (!canvas?.isConnected) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const draw = canvas.getContext('2d');
    if (!draw) return;
    draw.clearRect(0, 0, width, height);

    // Grid: 100 Hz, 1 kHz, 10 kHz, and the 0 dB line of the curve.
    draw.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    draw.lineWidth = ratio;
    draw.fillStyle = 'rgba(255, 255, 255, 0.35)';
    draw.font = `${10 * ratio}px Roboto, Arial, sans-serif`;
    for (const [hz, label] of [
      [100, '100'],
      [1000, '1k'],
      [10_000, '10k'],
    ] as const) {
      const x = (Math.log(hz / LOW_HZ) / Math.log(HIGH_HZ / LOW_HZ)) * width;
      draw.beginPath();
      draw.moveTo(x, 0);
      draw.lineTo(x, height);
      draw.stroke();
      draw.fillText(label, x + (3 * ratio), height - (4 * ratio));
    }
    draw.setLineDash([4 * ratio, 4 * ratio]);
    draw.beginPath();
    draw.moveTo(0, height / 2);
    draw.lineTo(width, height / 2);
    draw.stroke();
    draw.setLineDash([]);

    // The music, then Auto DJ's curve (both at SPECTRUM_HZ, spread evenly).
    const points = SPECTRUM_HZ.length;
    const xAt = (i: number) => (i / (points - 1)) * width;
    const spectrum = this.source.spectrum();
    if (spectrum) {
      draw.beginPath();
      draw.moveTo(0, height);
      for (let i = 0; i < points; i++) {
        const share = Math.min(
          1,
          Math.max(0, (spectrum[i] - FLOOR_DB) / (TOP_DB - FLOOR_DB)),
        );
        draw.lineTo(xAt(i), height - (share * height));
      }
      draw.lineTo(width, height);
      draw.closePath();
      const fill = draw.createLinearGradient(0, 0, 0, height);
      fill.addColorStop(0, 'rgba(255, 255, 255, 0.28)');
      fill.addColorStop(1, 'rgba(255, 255, 255, 0.06)');
      draw.fillStyle = fill;
      draw.fill();
    }

    const curve = this.source.curve();
    draw.beginPath();
    for (let i = 0; i < points; i++) {
      const value = Math.max(-CURVE_DB, Math.min(CURVE_DB, curve[i]));
      const y = (height / 2) - ((value / CURVE_DB) * (height / 2));
      if (i === 0) draw.moveTo(xAt(i), y);
      else draw.lineTo(xAt(i), y);
    }
    draw.strokeStyle = '#3ddc84';
    draw.lineWidth = 2 * ratio;
    draw.stroke();
  }
}

const styles = `
  :host {
    all: initial;
    position: fixed;
    z-index: 2147483647;
    display: block;
    font-family: Roboto, 'Helvetica Neue', Arial, sans-serif;
    --bg: #212121;
    --surface: rgba(255, 255, 255, 0.05);
    --border: rgba(255, 255, 255, 0.12);
    --text: #fff;
    --muted: rgba(255, 255, 255, 0.64);
    --live: #3ddc84;
    --move: #ffb74d;
  }
  * { box-sizing: border-box; }
  .window {
    width: 100%;
    height: 100%;
    min-width: ${MIN_WIDTH}px;
    min-height: ${MIN_HEIGHT}px;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55);
    overflow: hidden;
    resize: both;
  }
  .window.mini { height: auto; min-height: 0; resize: none; }
  :host(.own-window) { inset: 0; }
  :host(.own-window) .window { border: none; border-radius: 0; box-shadow: none; resize: none; }
  :host(.own-window) .titlebar { cursor: default; }
  :host(.own-window) .footer { display: none; }
  /* The player page's dashboard: in the page's flow, one column, the page
     scrolls it (the matches last). */
  :host(.embedded) { position: static; width: 100%; }
  :host(.embedded) .window {
    height: auto;
    min-width: 0;
    min-height: 0;
    resize: none;
    box-shadow: none;
    background: rgba(255, 255, 255, 0.03);
  }
  :host(.embedded) .titlebar { cursor: default; }
  :host(.embedded) .footer { display: none; }
  :host(.embedded) .body { flex-direction: column; }
  :host(.embedded) .main-col, :host(.embedded) .side { flex: none; overflow: visible; }
  .titlebar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 8px 8px 14px;
    border-bottom: 1px solid var(--border);
    cursor: grab;
    user-select: none;
    touch-action: none;
  }
  .titlebar.dragging { cursor: grabbing; }
  .title { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 500; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: rgba(255, 255, 255, 0.3); }
  .dot.on { background: var(--live); box-shadow: 0 0 8px var(--live); }
  .power { display: flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; color: var(--muted); }
  .switch { accent-color: var(--live); width: 16px; height: 16px; margin: 0; cursor: pointer; }
  .buttons { display: flex; gap: 2px; }
  .icon {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--muted);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
  }
  .icon:hover, .icon:focus-visible { background: rgba(255, 255, 255, 0.1); color: var(--text); outline: none; }
  .close:hover { background: #c62828; color: #fff; }
  .window { container-type: inline-size; }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 10px;
    padding: 12px;
  }
  .main-col, .side {
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .main-col { flex: 1; min-width: 0; }
  .side { flex: 0 0 260px; }
  /* Narrow: one column, the sidebar under the rest. */
  @container (max-width: 620px) {
    .body { flex-direction: column; overflow-y: auto; }
    .main-col, .side { flex: none; overflow: visible; }
  }
  .matches { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
  .match { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.05); }
  .match-text { flex: 1; min-width: 0; }
  .cover { flex: none; width: 40px; height: 40px; border-radius: 4px; object-fit: cover; background: var(--surface); }
  .match-title { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .match-buttons { flex: none; display: flex; gap: 4px; }
  .action.back { padding: 4px 8px; }
  .fits { color: var(--live); }
  .clash { color: var(--move); }
  .off-note { display: none; font-size: 13px; color: var(--muted); padding: 0 2px; }
  .is-off .off-note { display: block; }
  .card {
    flex: none;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .card-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
  .song-title { font-size: 15px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .transition { font-size: 13px; color: var(--live); }
  .action {
    padding: 4px 10px;
    border: 1px solid var(--live);
    border-radius: 999px;
    background: none;
    color: var(--live);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .action:hover:not(:disabled) { background: rgba(61, 220, 132, 0.15); }
  .action:disabled { opacity: 0.35; cursor: default; }
  .timeline {
    position: relative;
    height: 8px;
    margin: 4px 0 2px;
    background: rgba(255, 255, 255, 0.1);
    border-radius: 4px;
    overflow: hidden;
  }
  .part, .mix, .move-mark { position: absolute; top: 0; bottom: 0; }
  .part { background: rgba(255, 255, 255, 0.28); }
  .mix { background: var(--live); opacity: 0.85; }
  .move-mark { background: var(--move); opacity: 0.9; }
  .head { position: absolute; top: -2px; bottom: -2px; width: 2px; margin-left: -1px; background: #fff; }
  .meter { display: grid; grid-template-columns: repeat(8, 1fr); gap: 4px; margin-top: 4px; }
  .meter .bar { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px; }
  .cell { height: 12px; border-radius: 2px; background: rgba(255, 255, 255, 0.08); transition: background-color 0.08s; }
  .meter.small .cell { height: 6px; }
  .cell.past { background: rgba(255, 255, 255, 0.22); }
  .cell.build { background: rgba(255, 183, 77, 0.35); }
  .cell.past.build { background: rgba(255, 183, 77, 0.75); }
  .cell.back { background: rgba(255, 183, 77, 0.45); }
  .cell.now { background: #fff; }
  .cell.now.build, .cell.now.back { background: var(--move); }
  .move { font-size: 14px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .move.active { color: var(--move); font-weight: 500; }
  .spectrum { width: 100%; height: 150px; display: block; margin-top: 4px; }
  .legend { display: flex; gap: 14px; font-size: 11px; color: var(--muted); }
  .legend span::before {
    content: '';
    display: inline-block;
    width: 9px;
    height: 9px;
    margin-right: 5px;
    border-radius: 2px;
    vertical-align: -1px;
  }
  .key-music::before { background: rgba(255, 255, 255, 0.3); }
  .key-curve::before { background: var(--live); }
  .sends { font-size: 12px; color: var(--move); min-height: 0; }
  .sends:empty { display: none; }
  .eq { font-size: 13px; }
  .sub-label { font-size: 11px; color: var(--muted, rgba(255, 255, 255, 0.5)); margin: 10px 0 4px; text-transform: uppercase; letter-spacing: 0.06em; }
  .moves { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 4px 12px; }
  .move-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
  .move-toggle, .eq-toggle { display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; min-width: 0; }
  .move-toggle span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .back-toggle { margin-top: 8px; }
  .play-from { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; }
  .play-from select {
    flex: 1;
    min-width: 0;
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: #2a2a2a;
    color: var(--text);
    font: inherit;
  }
  .move-toggle input, .eq-toggle input { accent-color: var(--live); margin: 0; }
  .cue {
    flex: none;
    width: 24px;
    height: 24px;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: none;
    color: var(--muted);
    font-size: 9px;
    cursor: pointer;
  }
  .cue:hover:not(:disabled) { border-color: var(--move); color: var(--move); }
  .cue.cued { border-color: var(--move); color: var(--move); background: rgba(255, 183, 77, 0.15); }
  .cue.playing { border-color: var(--move); background: var(--move); color: #000; }
  .cue:disabled { opacity: 0.35; cursor: default; }
  .amount { display: flex; align-items: center; gap: 10px; font-size: 13px; margin-top: 6px; }
  .amount input { flex: 1; min-width: 0; accent-color: var(--live); }
  .amount-value { width: 38px; text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
  .log { margin: 0; padding: 0; list-style: none; max-height: 180px; overflow-y: auto; font-size: 12px; }
  .entry { display: flex; gap: 10px; padding: 3px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.04); }
  .entry .at { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
  .empty { color: var(--muted); }
  .footer { flex: none; padding: 6px 14px; border-top: 1px solid var(--border); font-size: 11px; color: var(--muted); }
  .mini-body { display: flex; flex-direction: column; gap: 6px; padding: 10px 14px 12px; }
  .mini-songs { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mini-move { font-size: 12px; color: var(--muted); }
  .mini-move.active { color: var(--move); }
`;
