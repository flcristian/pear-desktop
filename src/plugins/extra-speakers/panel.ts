/**
 * The extra speakers panel (from the plugin's menu, Cmd+Shift+B): every
 * speaker macOS sees, ticked to play the app's sound too, each with its own
 * volume. Synced automatically, each one shows how late it plays and can be
 * moved by hand; otherwise each one (the app's own output too) has a delay.
 */
import { t } from '@/i18n';

import {
  MAX_DELAY,
  MAX_OFFSET,
  type ExtraSpeakersConfig,
  type SpeakerSettings,
} from './config';

const key = (name: string) => `plugins.extra-speakers.panel.${name}`;

const isMac = navigator.platform.toLowerCase().includes('mac');
const SHORTCUT = isMac ? '⌘⇧B' : 'Ctrl+Shift+B';

export interface SpeakerRow {
  id: string;
  label: string;
  settings: SpeakerSettings;
  /** How late it plays, in ms (playing and measured). */
  latency?: number;
  /** Its own part of that as the mic heard it (else as it reports it). */
  heard?: boolean;
  /** Why it isn't playing, if it failed. */
  error?: string;
}

/** Hearing the speakers with the mic: how it's going, or how it went. */
export type Calibration =
  | { state: 'running' }
  | { state: 'done'; heard: string[]; missed: string[] }
  | { state: 'failed'; error: string }
  | { state: 'no-mic' };

export interface PanelView {
  autoSync: boolean;
  calibration?: Calibration;
  /** The app's own output's name (unknown: not found yet). */
  main?: string;
  mainDelay: number;
  mainOffset: number;
  mainSynced: boolean;
  /** How late the app's own output plays, in ms (once it plays). */
  mainLatency?: number;
  mainHeard?: boolean;
  speakers: SpeakerRow[];
}

export interface PanelActions {
  calibrate: () => void;
  autoSync: (on: boolean) => void;
  main: (
    patch: Partial<
      Pick<ExtraSpeakersConfig, 'mainDelay' | 'mainOffset' | 'mainSynced'>
    >,
  ) => void;
  speaker: (id: string, patch: Partial<SpeakerSettings>) => void;
}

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

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** A slider and a box to type the value, kept together. */
const field = (
  label: string,
  [min, max]: [number, number],
  value: number,
  unit: string,
  onChange: (value: number) => void,
) => {
  const row = el('label', 'field');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = String(min);
  slider.max = String(max);
  slider.step = '1';
  slider.value = String(value);
  const box = document.createElement('input');
  box.type = 'number';
  box.className = 'box';
  box.min = String(min);
  box.max = String(max);
  box.step = '1';
  box.value = String(value);
  slider.addEventListener('input', () => {
    box.value = slider.value;
    onChange(Number(slider.value));
  });
  box.addEventListener('input', () => {
    if (box.value === '' || !Number.isFinite(Number(box.value))) return;
    const typed = clamp(Math.round(Number(box.value)), min, max);
    slider.value = String(typed);
    onChange(typed);
  });
  box.addEventListener('blur', () => {
    box.value = slider.value;
  });
  row.append(el('span', 'name', label), slider, box, el('span', 'unit', unit));
  return row;
};

/** Show this value in a field (its slider and its box). */
const showValue = (row: HTMLElement, value: number) => {
  for (const input of row.querySelectorAll('input')) {
    input.value = String(value);
  }
};

/** How late a speaker plays, as shown (unknown: still measuring). */
const lateText = (latency: number | undefined, heard = false) =>
  latency === undefined
    ? t(key('measuring'))
    : t(key(heard ? 'late-heard' : 'late'), { ms: String(latency) });

/** What the last calibration did, as shown. */
const calibrationText = (calibration: Calibration) => {
  switch (calibration.state) {
    case 'running':
      return t(key('calibrating'));
    case 'no-mic':
      return t(key('no-mic'));
    case 'failed':
      return t(key('calibration-failed'), { error: calibration.error });
    case 'done': {
      const lines = [];
      if (calibration.heard.length) {
        lines.push(
          t(key('calibrated'), { names: calibration.heard.join(', ') }),
        );
      }
      if (calibration.missed.length) {
        lines.push(
          t(key('not-heard'), { names: calibration.missed.join(', ') }),
        );
      }
      return lines.join(' ');
    }
  }
};

export class SpeakersPanel {
  private host?: HTMLElement;
  private view?: PanelView;

  constructor(private readonly actions: PanelActions) {}

  toggle(view: PanelView) {
    if (this.host) this.close();
    else this.open(view);
  }

  open(view: PanelView) {
    this.view = view;
    if (!this.host) {
      const host = document.createElement('extra-speakers-panel');
      const shadow = host.attachShadow({ mode: 'open' });
      // Keep YouTube Music's keyboard shortcuts (space…) from firing.
      for (const type of ['keydown', 'keyup', 'keypress']) {
        host.addEventListener(type, (event) => {
          event.stopPropagation();
          if ((event as KeyboardEvent).key === 'Escape') this.close();
        });
      }
      shadow.innerHTML = `<style>${styles}</style>`;
      this.host = host;
      document.body.append(host);
    }
    this.render();
  }

  /** Show the speakers as they are now (if open). */
  update(view: PanelView) {
    this.view = view;
    if (this.host) this.render();
  }

  /** Show how late each speaker plays now, without redrawing (if open). */
  showLatencies(view: PanelView) {
    this.view = view;
    const shadow = this.host?.shadowRoot;
    if (!shadow || !view.autoSync) return;
    const show = (id: string, latency: number | undefined, heard?: boolean) => {
      const tag = shadow.querySelector(`[data-late="${CSS.escape(id)}"]`);
      if (tag) tag.textContent = lateText(latency, heard);
    };
    show('main', view.mainLatency, view.mainHeard);
    for (const speaker of view.speakers) {
      if (speaker.settings.on) show(speaker.id, speaker.latency, speaker.heard);
    }
  }

  close() {
    this.host?.remove();
    this.host = undefined;
  }

  private render() {
    const shadow = this.host?.shadowRoot;
    const view = this.view;
    if (!shadow || !view) return;
    shadow.querySelector('.backdrop')?.remove();

    const backdrop = el('div', 'backdrop');
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) this.close();
    });
    const dialog = el('div', 'dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');

    const header = el('div', 'header');
    const close = el('button', 'close', '✕');
    close.setAttribute('aria-label', t(key('close')));
    close.addEventListener('click', () => this.close());
    header.append(el('h2', 'title', t('plugins.extra-speakers.name')), close);

    const body = el('div', 'body');

    // Synced automatically, or by hand.
    const auto = el('label', 'auto');
    const autoTick = document.createElement('input');
    autoTick.type = 'checkbox';
    autoTick.checked = view.autoSync;
    autoTick.addEventListener('change', () =>
      this.actions.autoSync(autoTick.checked),
    );
    const autoText = el('span', 'auto-text');
    autoText.append(
      el('span', 'label', t(key('auto'))),
      el('span', 'note', t(key('auto-hint'))),
    );
    auto.append(autoTick, autoText);
    body.append(auto);

    // Hear them with the mic (synced automatically only).
    if (view.autoSync) {
      const calibrate = el('div', 'calibrate');
      const button = el('button', 'button', t(key('calibrate')));
      button.disabled = view.calibration?.state === 'running';
      button.addEventListener('click', () => this.actions.calibrate());
      calibrate.append(
        button,
        el(
          'p',
          'note',
          view.calibration
            ? calibrationText(view.calibration)
            : t(key('calibrate-hint')),
        ),
      );
      body.append(calibrate);
    }

    // Each speaker's timing (the app's own output's too): its fine-tune
    // (synced automatically) or its delay (by hand). The synced ones move
    // together, by the same amount.
    const range: [number, number] = view.autoSync
      ? [-MAX_OFFSET, MAX_OFFSET]
      : [0, MAX_DELAY];
    interface Timing {
      value: number;
      synced: boolean;
      set: (ms: number) => void;
      field?: HTMLElement;
    }
    const timings = new Map<string, Timing>();
    const move = (own: Timing, ms: number) => {
      if (!own.synced) {
        own.value = ms;
        own.set(ms);
        return;
      }
      const group = [...timings.values()].filter((each) => each.synced);
      const values = group.map((each) => each.value);
      const [min, max] = range;
      // As far as the group can go: none of them past its limit.
      const by = clamp(
        ms - own.value,
        min - Math.min(...values),
        max - Math.max(...values),
      );
      if (by === 0 && own.value === ms) return;
      for (const each of group) {
        each.value += by;
        each.set(each.value);
        // The one being moved shows it already (unless it hit a limit).
        if (each.field && (each !== own || each.value !== ms)) {
          showValue(each.field, each.value);
        }
      }
    };

    const timing = (
      id: string,
      own: Timing,
      latency: number | undefined,
      heard: boolean | undefined,
    ) => {
      timings.set(id, own);
      own.field = field(
        t(key(view.autoSync ? 'fine-tune' : 'delay')),
        range,
        own.value,
        'ms',
        (ms) => move(own, ms),
      );
      if (!view.autoSync) return [own.field];
      const late = el('p', 'note', lateText(latency, heard));
      late.dataset.late = id;
      return [own.field, late];
    };

    /** Moves a speaker to the other side. */
    const moveButton = (synced: boolean, onClick: () => void) => {
      const button = el(
        'button',
        'move',
        t(key(synced ? 'to-unsynced' : 'to-synced')),
      );
      button.addEventListener('click', onClick);
      return button;
    };

    const unsynced = el('div', 'column');
    unsynced.append(
      el('h3', 'column-title', t(key('unsynced'))),
      el('p', 'note', t(key('unsynced-hint'))),
    );
    const synced = el('div', 'column');
    synced.append(
      el('h3', 'column-title', t(key('synced'))),
      el('p', 'note', t(key('synced-hint'))),
    );
    const columns = el('div', 'columns');
    columns.append(unsynced, synced);
    body.append(columns);

    // The app's own output: always plays.
    const main = el('div', 'speaker on');
    const mainHead = el('div', 'head');
    mainHead.append(
      el('span', 'label', view.main ?? t(key('main-unknown'))),
      el('span', 'tag', t(key('main'))),
      moveButton(view.mainSynced, () =>
        this.actions.main({ mainSynced: !view.mainSynced }),
      ),
    );
    const mainTiming: Timing = {
      value: view.autoSync ? view.mainOffset : view.mainDelay,
      synced: view.mainSynced,
      set: (ms) =>
        this.actions.main(
          view.autoSync ? { mainOffset: ms } : { mainDelay: ms },
        ),
    };
    main.append(
      mainHead,
      ...timing('main', mainTiming, view.mainLatency, view.mainHeard),
    );
    if (!view.autoSync) main.append(el('p', 'note', t(key('main-hint'))));
    (view.mainSynced ? synced : unsynced).append(main);

    if (view.speakers.length === 0) {
      unsynced.append(el('p', 'note', t(key('none'))));
    }
    for (const speaker of view.speakers) {
      const { id, settings } = speaker;
      const isSynced = !!settings.synced;
      const row = el('div', settings.on ? 'speaker on' : 'speaker');
      const head = el('div', 'head');
      const pick = el('label', 'pick');
      const tick = document.createElement('input');
      tick.type = 'checkbox';
      tick.checked = settings.on;
      tick.addEventListener('change', () =>
        this.actions.speaker(id, { on: tick.checked }),
      );
      pick.append(tick, el('span', 'label', speaker.label));
      head.append(
        pick,
        moveButton(isSynced, () =>
          this.actions.speaker(id, { synced: !isSynced }),
        ),
      );
      row.append(head);
      // In the group even while off: it keeps its place in it.
      const own: Timing = {
        value: view.autoSync ? (settings.offset ?? 0) : settings.delay,
        synced: isSynced,
        set: (ms) =>
          this.actions.speaker(
            id,
            view.autoSync ? { offset: ms } : { delay: ms },
          ),
      };
      timings.set(id, own);
      if (settings.on) {
        row.append(
          field(t(key('volume')), [0, 100], settings.volume, '%', (volume) =>
            this.actions.speaker(id, { volume }),
          ),
          ...timing(id, own, speaker.latency, speaker.heard),
        );
      }
      if (speaker.error) {
        row.append(
          el('p', 'error', t(key('failed'), { error: speaker.error })),
        );
      }
      (isSynced ? synced : unsynced).append(row);
    }

    const footer = el(
      'div',
      'footer',
      t(key(view.autoSync ? 'auto-footer' : 'hint'), { shortcut: SHORTCUT }),
    );

    dialog.append(header, body, footer);
    backdrop.append(dialog);
    shadow.append(backdrop);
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
    --live: #3ddc84;
    --error: #ff8a80;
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
    width: min(960px, 100%);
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
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .speaker {
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .speaker.on { border-color: var(--live); }
  .head { display: flex; align-items: center; gap: 10px; font-size: 14px; }
  .head input { margin: 0; width: 16px; height: 16px; accent-color: var(--live); cursor: pointer; }
  .pick { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; cursor: pointer; }
  .columns { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
  @media (max-width: 760px) { .columns { grid-template-columns: 1fr; } }
  .column {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px dashed var(--border);
    border-radius: 12px;
  }
  .column-title { margin: 0; font-size: 14px; font-weight: 500; }
  .move {
    all: unset;
    flex: none;
    cursor: pointer;
    padding: 2px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 12px;
    color: var(--text);
  }
  .move:hover, .move:focus-visible { background: var(--surface); }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag {
    flex: none;
    padding: 2px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 12px;
    color: var(--muted);
  }
  .auto { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
  .auto input { margin: 2px 0 0; width: 16px; height: 16px; accent-color: var(--live); cursor: pointer; flex: none; }
  .auto-text { display: flex; flex-direction: column; gap: 4px; font-size: 14px; }
  .calibrate { display: flex; align-items: center; gap: 12px; }
  .button {
    all: unset;
    flex: none;
    cursor: pointer;
    padding: 6px 14px;
    border: 1px solid var(--live);
    border-radius: 999px;
    color: var(--live);
    font-size: 13px;
  }
  .button:hover, .button:focus-visible { background: rgba(61, 220, 132, 0.12); }
  .button:disabled { opacity: 0.5; cursor: default; }
  .field { display: flex; align-items: center; gap: 10px; font-size: 13px; color: var(--muted); }
  .field .name { width: 72px; flex: none; }
  .field input[type=range] { flex: 1; min-width: 0; accent-color: var(--text); }
  .box {
    width: 64px;
    flex: none;
    padding: 4px 6px;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    font: inherit;
    text-align: right;
  }
  .unit { width: 20px; flex: none; }
  .note { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.4; }
  .error { margin: 0; font-size: 12px; color: var(--error); }
  .footer {
    padding: 12px 20px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
    line-height: 1.4;
  }
`;
