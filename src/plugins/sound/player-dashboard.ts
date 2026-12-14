/**
 * The player page's dashboard: while Auto DJ is on, the song's image /
 * video scrolls up and Auto DJ's view follows under it (the matching songs
 * last), all in one column.
 */
import { AutoDjPanel } from './auto-dj-panel';

import type { AutoDjSource } from './auto-dj-source';

/** On the player page's main panel while the dashboard is in it. */
const ATTRIBUTE = 'sc-dj-dashboard';
const STYLE_ID = 'sc-dj-dashboard-style';
/** How often it checks Auto DJ and the page (ms). */
const CHECK_EVERY = 500;

const CSS = `
  ytmusic-player-page #main-panel[${ATTRIBUTE}] {
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
  ytmusic-player-page #main-panel[${ATTRIBUTE}] > * { flex-shrink: 0; }
  ytmusic-player-page #main-panel[${ATTRIBUTE}] > auto-dj-panel {
    width: 100%;
    margin-bottom: 40px;
  }
`;

export class PlayerDashboard {
  private readonly view: AutoDjPanel;
  private timer?: ReturnType<typeof setInterval>;
  private panel?: HTMLElement;

  constructor(private readonly source: AutoDjSource) {
    this.view = new AutoDjPanel(source, { embedded: true });
  }

  start() {
    if (this.timer !== undefined) return;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.append(style);
    }
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_EVERY);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.remove();
    document.getElementById(STYLE_ID)?.remove();
  }

  private check() {
    const panel = document.querySelector<HTMLElement>(
      'ytmusic-player-page #main-panel',
    );
    if (!this.source.settings().autoDj || !panel) {
      this.remove();
      return;
    }
    const shown = panel.querySelector(':scope > auto-dj-panel');
    if (panel === this.panel && shown) return;
    this.remove();
    this.panel = panel;
    panel.setAttribute(ATTRIBUTE, '');
    this.view.open(panel);
  }

  private remove() {
    this.view.close();
    if (this.panel) {
      this.panel.removeAttribute(ATTRIBUTE);
      this.panel.scrollTop = 0;
    }
    this.panel = undefined;
  }
}
