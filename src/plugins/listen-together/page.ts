/**
 * The page friends open, laid out like the app: a sidebar (Home, Explore,
 * Library), search, any YouTube Music page as the host's account sees it
 * (only looking: songs can be played or queued, nothing else changed),
 * the player bar, and the now-playing view (Up next, Auto DJ). "Listen"
 * hears the stream, in sync with the app. One file, no build step; text
 * from YouTube is only ever set as text (never as HTML).
 */
export const page = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Listen together</title>
<style>
  :root { color-scheme: dark; --bg: #030303; --raised: #212121; --hover: rgba(255,255,255,.1);
    --line: rgba(255,255,255,.1); --text: #fff; --dim: #aaa; --red: #f00; --bar: 72px;
    --side: 240px; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; background: var(--bg); color: var(--text); overflow: hidden;
    font: 14px/1.4 Roboto, "Helvetica Neue", system-ui, -apple-system, sans-serif; }
  button, select, input { font: inherit; color: inherit; }
  button { background: none; border: 0; cursor: pointer; padding: 0; }
  button:disabled { opacity: .3; cursor: default; }
  svg { width: 24px; height: 24px; fill: currentColor; display: block; flex: none; }
  .icon { width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center;
    color: var(--text); flex: none; }
  .icon:hover:not(:disabled) { background: var(--hover); }
  a { color: inherit; text-decoration: none; }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-thumb { background: rgba(255,255,255,.2); border-radius: 4px; }

  /* Sidebar and top bar. */
  nav { position: absolute; top: 0; left: 0; bottom: var(--bar); width: var(--side);
    padding: 72px 8px 8px; border-right: 1px solid var(--line); }
  nav a { display: flex; align-items: center; gap: 24px; height: 48px; padding: 0 16px;
    border-radius: 8px; font-size: 16px; font-weight: 500; }
  nav a:hover { background: var(--hover); }
  nav a.active { background: rgba(255,255,255,.15); }
  header { position: absolute; top: 0; left: var(--side); right: 0; height: 64px; display: flex;
    align-items: center; gap: 16px; padding: 0 24px; z-index: 1; }
  header form { width: min(480px, 100%); height: 40px; display: flex; align-items: center;
    gap: 12px; padding: 0 12px; border-radius: 8px; background: rgba(255,255,255,.1);
    border: 1px solid transparent; }
  header form:focus-within { background: var(--bg); border-color: rgba(255,255,255,.2); }
  header input { flex: 1; background: none; border: 0; outline: 0; font-size: 16px; }
  header form svg { color: var(--dim); }

  /* The page being looked at. */
  #content { position: absolute; top: 64px; left: var(--side); right: 0; bottom: var(--bar);
    overflow-y: auto; padding: 16px 48px 48px; }
  .page-head { display: flex; gap: 32px; align-items: flex-end; margin: 16px 0 32px; }
  .page-head img { width: 240px; height: 240px; object-fit: cover; border-radius: 4px;
    background: var(--raised); flex: none; }
  .page-head img.round { border-radius: 50%; }
  .page-head h1 { font-size: 40px; margin: 0 0 8px; line-height: 1.15; }
  .page-head .sub { color: var(--dim); font-size: 16px; }
  .page-head .desc { color: var(--dim); margin-top: 12px; max-width: 720px;
    display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  section { margin-bottom: 40px; }
  section h2 { font-size: 24px; margin: 0 0 16px; }
  .chips { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }
  .chip { height: 32px; padding: 0 12px; border-radius: 8px; background: rgba(255,255,255,.1);
    font-weight: 500; white-space: nowrap; display: inline-flex; align-items: center; }
  .chip:hover { background: rgba(255,255,255,.2); }
  .chip.active { background: var(--text); color: var(--bg); }
  .shelf { display: grid; grid-auto-flow: column; grid-auto-columns: max-content; gap: 24px;
    overflow-x: auto; padding-bottom: 8px; }
  .card { width: 180px; cursor: pointer; }
  .card .pic { position: relative; }
  .card img { width: 180px; height: 180px; object-fit: cover; border-radius: 4px;
    background: var(--raised); display: block; }
  .card.round img { border-radius: 50%; }
  .card.wide { width: 320px; }
  .card.wide img { width: 320px; height: 180px; }
  li.label { color: var(--dim); font-weight: 500; padding: 16px 8px 8px; }
  .card .title { margin-top: 12px; }
  .card.round .title, .card.round .artist { text-align: center; }
  .card .hover { position: absolute; right: 8px; bottom: 8px; display: none; gap: 4px; }
  .card:hover .hover { display: flex; }
  .card .hover .icon { background: rgba(0,0,0,.7); }
  .card .hover .icon:hover { background: rgba(0,0,0,.9); }
  .text-block { color: var(--dim); white-space: pre-line; max-width: 840px; }
  .more-loading { color: var(--dim); padding: 16px 0; }

  ul { list-style: none; margin: 0; padding: 0; }
  li.song { display: flex; align-items: center; gap: 16px; height: 56px; padding: 0 8px;
    border-radius: 4px; border-bottom: 1px solid var(--line); }
  li.song.link { cursor: pointer; }
  li.song:hover, li.song.playing { background: var(--hover); }
  li.song img { width: 40px; height: 40px; border-radius: 2px; object-fit: cover; flex: none;
    background: var(--raised); }
  li.song img.round { border-radius: 50%; }
  .text { flex: 1; min-width: 0; }
  .title { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .artist { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .length { color: var(--dim); flex: none; }
  .actions { display: none; flex: none; }
  li.song:hover .actions { display: flex; }
  li.song:hover .length { display: none; }
  .actions .icon { width: 32px; height: 32px; }
  .actions svg, .hover svg { width: 20px; height: 20px; }
  .note { color: var(--dim); padding: 16px 8px; }

  /* Now playing: the cover, Up next and Auto DJ (over the page). */
  #nowpage { position: absolute; top: 64px; left: 0; right: 0; bottom: var(--bar);
    background: var(--bg); display: grid; grid-template-columns: minmax(0, 1fr) minmax(320px, 36%);
    gap: 48px; padding: 24px 48px 24px 72px; z-index: 2; }
  #nowpage[hidden] { display: none; }
  .art { display: grid; place-items: center; min-height: 0; }
  .art img { max-width: 100%; max-height: 100%; aspect-ratio: 1; object-fit: cover;
    border-radius: 4px; background: var(--raised); }
  .side { display: flex; flex-direction: column; min-height: 0; }
  .tabs { display: flex; border-bottom: 1px solid var(--line); flex: none; }
  .tab { flex: 1; height: 48px; color: var(--dim); font-weight: 500; letter-spacing: .03em;
    text-transform: uppercase; border-bottom: 2px solid transparent; }
  .tab.active { color: var(--text); border-bottom-color: var(--text); }
  .panel { overflow-y: auto; flex: 1; padding-top: 8px; }
  .panel li.song { border-bottom: 0; }
  .dj { display: grid; gap: 16px; padding: 16px 8px; }
  .switch { display: flex; align-items: center; justify-content: space-between; }
  .pill { height: 36px; padding: 0 16px; border-radius: 18px; background: var(--raised);
    font-weight: 500; }
  .pill.on { background: var(--text); color: var(--bg); }
  select { height: 40px; background: var(--raised); border: 0; border-radius: 8px; padding: 0 12px; }

  /* The player bar. */
  footer { position: absolute; left: 0; right: 0; bottom: 0; height: var(--bar);
    background: var(--raised); display: grid; align-items: center;
    grid-template-columns: 1fr minmax(0, 2fr) 1fr; padding: 0 16px; z-index: 3; }
  .progress { position: absolute; left: 0; right: 0; top: -2px; height: 2px;
    background: rgba(255,255,255,.1); }
  .progress div { height: 100%; width: 0; background: var(--red); }
  .controls { display: flex; align-items: center; gap: 8px; }
  .controls .play { width: 48px; height: 48px; }
  .controls .play svg { width: 36px; height: 36px; }
  .time { color: var(--dim); margin-left: 8px; font-variant-numeric: tabular-nums;
    white-space: nowrap; }
  .now { display: flex; align-items: center; gap: 16px; justify-content: center; min-width: 0;
    cursor: pointer; }
  .now img { width: 40px; height: 40px; border-radius: 2px; object-fit: cover; flex: none;
    background: var(--bg); }
  .now .text { flex: 0 1 auto; }
  .end { display: flex; align-items: center; justify-content: flex-end; gap: 8px;
    position: relative; }
  .listen { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 16px 0 12px;
    border-radius: 18px; background: rgba(255,255,255,.1); font-weight: 500; }
  .listen svg { width: 20px; height: 20px; }
  .listen.on { background: var(--text); color: var(--bg); }
  input[type=range] { accent-color: var(--text); }
  #volume { width: 96px; }
  .popup { position: absolute; right: 0; bottom: 60px; width: 300px; padding: 16px;
    border-radius: 8px; background: #282828; box-shadow: 0 4px 24px rgba(0,0,0,.6);
    display: grid; gap: 8px; }
  .popup[hidden] { display: none; }
  .popup .row { display: flex; justify-content: space-between; gap: 8px; }
  .popup .hint { color: var(--dim); font-size: 12px; }
  .popup input { width: 100%; }
  .popup .row { align-items: center; }
  .popup #nudge-value { width: 72px; height: 32px; padding: 0 8px; border: 0; border-radius: 4px;
    background: rgba(255,255,255,.1); text-align: right; }
  /* Asked first: who's joining. */
  #join { position: fixed; inset: 0; z-index: 5; background: var(--bg); display: grid; gap: 16px;
    place-content: center; justify-items: center; }
  #join[hidden] { display: none; }
  #join h1 { margin: 0; font-size: 28px; }
  #join label { color: var(--dim); }
  #join input { width: 280px; height: 44px; padding: 0 12px; border-radius: 8px; font-size: 16px;
    text-align: center; background: rgba(255,255,255,.1); border: 1px solid transparent; outline: 0; }
  #join input:focus { border-color: rgba(255,255,255,.3); }
  #error { position: fixed; left: 50%; bottom: calc(var(--bar) + 16px); transform: translateX(-50%);
    background: #323232; padding: 12px 16px; border-radius: 4px; display: none; z-index: 4; }

  /* Touch screens have no hover: the buttons always show. */
  @media (hover: none) {
    .actions, .card .hover { display: flex; }
    li.song .length { display: none; }
  }
  /* Phones: the menu on top, the player bar in two rows. */
  @media (max-width: 700px) {
    :root { --side: 0px; --bar: 124px; }
    header { height: 56px; padding: 0 12px; gap: 4px; }
    header form { flex: 1; min-width: 0; }
    header input { min-width: 0; }
    nav { top: 56px; right: 0; bottom: auto; width: auto; display: flex; padding: 0 8px; border: 0; }
    nav a { flex: 1; justify-content: center; gap: 8px; height: 40px; padding: 0; font-size: 14px; }
    #content { top: 104px; padding: 12px 16px 24px; }
    .page-head { flex-direction: column; align-items: flex-start; gap: 16px; }
    .page-head img { width: 160px; height: 160px; }
    .page-head h1 { font-size: 28px; }
    #nowpage { top: 56px; grid-template-columns: minmax(0, 1fr); grid-template-rows: 34% minmax(0, 1fr);
      gap: 12px; padding: 8px 16px; }
    .art { grid-template-rows: minmax(0, 1fr); }
    .art img { height: 100%; }
    footer { grid-template-columns: minmax(0, 1fr) auto; padding: 8px 12px; }
    .now { justify-content: flex-start; gap: 12px; }
    .controls { grid-row: 2; grid-column: 1 / -1; justify-content: center; }
    .end > svg, #volume, #tune { display: none; }
  }
</style>
</head>
<body>
<nav>
  <a href="#/home" data-nav="home"><svg viewBox="0 0 24 24"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/></svg>Home</a>
  <a href="#/explore" data-nav="explore"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm2.19 12.19L6 18l3.81-8.19L18 6l-3.81 8.19zM12 10.9a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2z"/></svg>Explore</a>
  <a href="#/library" data-nav="library"><svg viewBox="0 0 24 24"><path d="M4 6H2v14a2 2 0 0 0 2 2h14v-2H4V6zm16-4H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-8 12.5v-9l6 4.5-6 4.5z"/></svg>Library</a>
</nav>
<header>
  <button class="icon" id="back" title="Back"><svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg></button>
  <form id="search-form">
    <svg viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
    <input type="search" id="search" placeholder="Search songs, albums, artists, playlists" autocomplete="off">
  </form>
</header>

<div id="content"></div>

<div id="nowpage" hidden>
  <div class="art"><img id="cover" alt=""></div>
  <div class="side">
    <div class="tabs">
      <button class="tab active" data-tab="queue">Up next</button>
      <button class="tab" data-tab="dj" id="dj-tab" hidden>Auto DJ</button>
    </div>
    <div class="panel" id="panel-queue"><ul id="queue"></ul></div>
    <div class="panel" id="panel-dj" hidden>
      <div class="dj">
        <div class="switch">
          <div class="text">
            <div class="title">Auto DJ</div>
            <div class="artist" id="dj-next"></div>
          </div>
          <button class="pill" id="dj-toggle">Off</button>
        </div>
        <select id="dj-playlist"><option value="">Play from a playlist…</option></select>
      </div>
    </div>
  </div>
</div>

<footer>
  <div class="progress"><div id="progress"></div></div>
  <div class="controls">
    <button class="icon" id="previous" title="Previous"><svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg></button>
    <button class="icon play" id="toggle" title="Play / pause"></button>
    <button class="icon" id="next" title="Next"><svg viewBox="0 0 24 24"><path d="m6 18 8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg></button>
    <span class="time"><span id="time">0:00</span> / <span id="duration">0:00</span></span>
  </div>
  <div class="now" id="now" title="Now playing">
    <img id="thumb" alt="">
    <div class="text">
      <div class="title" id="title">Connecting…</div>
      <div class="artist" id="artist"></div>
    </div>
  </div>
  <div class="end">
    <button class="listen" id="listen" title="Hear the music here">
      <svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2H5v-1a7 7 0 0 1 14 0v1h-1a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z"/></svg>
      <span id="listen-label">Listen</span>
    </button>
    <svg viewBox="0 0 24 24" style="color:var(--dim)"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>
    <input type="range" id="volume" min="0" max="1" step="0.01" value="1" aria-label="Volume">
    <button class="icon" id="tune" title="Fine-tune the sync"><svg viewBox="0 0 24 24"><path d="M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z"/></svg></button>
    <button class="icon" id="expand" title="Now playing"><svg viewBox="0 0 24 24"><path id="expand-path" d="M7 14l5-5 5 5z"/></svg></button>
    <div class="popup" id="tune-popup" hidden>
      <div class="row"><label for="nudge-value">Fine-tune</label><span><input type="number" id="nudge-value" min="-300" max="300" step="1" value="0"> ms</span></div>
      <input type="range" id="nudge" min="-300" max="300" step="1" value="0">
      <div class="hint">Drag until it sounds together with the others. Right: you hear it late.</div>
      <div class="hint" id="listen-status"></div>
    </div>
  </div>
</footer>
<audio id="audio" playsinline></audio>
<form id="join" hidden>
  <h1>Listen together</h1>
  <label for="name">What's your name?</label>
  <input id="name" maxlength="24" autocomplete="given-name" required>
  <button class="pill on">Join</button>
</form>
<div id="error"></div>

<script>
(function () {
  var key = new URLSearchParams(location.search).get('k') || '';
  var client = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var $ = function (id) { return document.getElementById(id); };

  // Nobody joins without a name (remembered for the next visit).
  var NAME_KEY = 'listen-together-name';
  var name = (localStorage.getItem(NAME_KEY) || '').trim();
  if (!name) {
    $('join').hidden = false;
    $('name').focus();
    $('join').addEventListener('submit', function (event) {
      event.preventDefault();
      var typed = $('name').value.trim();
      if (!typed) return;
      localStorage.setItem(NAME_KEY, typed);
      location.reload();
    });
    return;
  }
  var query = '?k=' + encodeURIComponent(key) + '&c=' + client + '&n=' + encodeURIComponent(name);

  var errorTimer;
  function showError(err) {
    var box = $('error');
    box.textContent = (err && err.message) || String(err);
    box.style.display = 'block';
    clearTimeout(errorTimer);
    errorTimer = setTimeout(function () { box.style.display = 'none'; }, 4000);
  }

  function post(path, body) {
    return fetch(path + query, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (res) {
      return res.json().then(function (json) {
        if (!res.ok) throw new Error(json.error || 'Failed');
        return json.result;
      });
    });
  }
  function rpc(method, params) {
    return post('/rpc', { method: method, params: params || {} }).catch(function (err) {
      showError(err);
      throw err;
    });
  }

  function clock(seconds) {
    var whole = Math.max(0, Math.round(seconds || 0));
    var rest = whole % 60;
    return Math.floor(whole / 60) + ':' + (rest < 10 ? '0' : '') + rest;
  }

  var ICONS = {
    play: 'M8 5v14l11-7z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    up: 'M7 14l5-5 5 5z',
    down: 'M7 10l5 5 5-5z',
    remove: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    next: 'M3 10h11v2H3zm0-4h11v2H3zm0 8h7v2H3zm13-1v8l6-4z',
    add: 'M14 10H3v2h11v-2zm0-4H3v2h11V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM3 16h7v-2H3v2z',
    done: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z'
  };
  var SVG = 'http://www.w3.org/2000/svg';
  function icon(name) {
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    var path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.appendChild(path);
    return svg;
  }
  function setIcon(node, name) {
    node.textContent = '';
    node.appendChild(icon(name));
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function coverUrl(url, videoId) {
    return url || (videoId ? 'https://i.ytimg.com/vi/' + encodeURIComponent(videoId) + '/hqdefault.jpg' : '');
  }
  /** The cover, bigger (YouTube's image links say their size). */
  function bigCover(url) {
    return url.replace(/=w\d+-h\d+/, '=w1200-h1200').replace(/\/(default|mqdefault)\.jpg/, '/hqdefault.jpg');
  }
  function image(url, round) {
    var img = el('img', round ? 'round' : '');
    img.alt = '';
    img.loading = 'lazy';
    if (url) img.src = url;
    return img;
  }
  function iconButton(name, title, onClick, disabled) {
    var node = el('button', 'icon');
    node.title = title;
    node.disabled = !!disabled;
    node.appendChild(icon(name));
    node.addEventListener('click', function (event) {
      event.stopPropagation();
      onClick();
    });
    return node;
  }
  /** A song's buttons: play now, play next, add to the queue. */
  function songButtons(item) {
    var song = { videoId: item.videoId, title: item.title };
    var next = iconButton('next', 'Play next', function () {
      rpc('play_next', song).then(function () { setIcon(next, 'done'); });
    });
    var add = iconButton('add', 'Add to queue', function () {
      rpc('add', song).then(function () { setIcon(add, 'done'); });
    });
    return [iconButton('play', 'Play', function () { rpc('play', song); }), next, add];
  }
  function songRow(song, actions, className) {
    var li = el('li', 'song' + (className ? ' ' + className : ''));
    li.appendChild(image(coverUrl(song.thumbnail, song.videoId), song.round));
    var text = el('div', 'text');
    text.appendChild(el('div', 'title', song.title));
    text.appendChild(el('div', 'artist', song.artist || song.subtitle || ''));
    li.appendChild(text);
    if (song.length) li.appendChild(el('span', 'length', song.length));
    if (actions.length) {
      var box = el('div', 'actions');
      actions.forEach(function (action) { box.appendChild(action); });
      li.appendChild(box);
    }
    return li;
  }

  // Pages: '#/home', '#/explore', '#/library', '#/browse/<id>[/<params>]',
  // '#/search/<filter>/<query>'.
  var PAGES = {
    home: 'FEmusic_home',
    explore: 'FEmusic_explore',
    library: 'FEmusic_liked_playlists'
  };
  var FILTERS = [['', 'All'], ['songs', 'Songs'], ['videos', 'Videos'], ['albums', 'Albums'],
    ['artists', 'Artists'], ['playlists', 'Playlists']];
  function linkTo(item) {
    return '#/browse/' + encodeURIComponent(item.browseId) +
      (item.params ? '/' + encodeURIComponent(item.params) : '');
  }

  var loadingMore = false;
  var nextPage = null;
  var nextMethod = null;
  var route = 0;

  function renderSection(section, into) {
    if (section.kind === 'chips') {
      if (section.title) into.appendChild(el('h2', '', section.title));
      var chips = el('div', 'chips');
      section.items.forEach(function (item) {
        var chip = el('a', 'chip', item.title);
        chip.href = linkTo(item);
        chips.appendChild(chip);
      });
      into.appendChild(chips);
      return;
    }
    var box = el('section');
    if (section.title) box.appendChild(el('h2', '', section.title));
    if (section.kind === 'text') {
      box.appendChild(el('div', 'text-block', section.text || ''));
    } else if (section.kind === 'carousel') {
      var shelf = el('div', 'shelf');
      section.items.forEach(function (item) {
        var card = el('div', 'card' + (item.round ? ' round' : '') + (item.wide ? ' wide' : ''));
        var pic = el('div', 'pic');
        pic.appendChild(image(item.thumbnail || coverUrl('', item.videoId)));
        if (item.videoId) {
          var hover = el('div', 'hover');
          songButtons(item).forEach(function (button) { hover.appendChild(button); });
          pic.appendChild(hover);
        }
        card.appendChild(pic);
        card.appendChild(el('div', 'title', item.title));
        card.appendChild(el('div', 'artist', item.subtitle));
        if (item.browseId) {
          card.addEventListener('click', function () { location.hash = linkTo(item); });
        }
        shelf.appendChild(card);
      });
      box.appendChild(shelf);
    } else {
      var list = el('ul');
      section.items.forEach(function (item) {
        var row = songRow(item, item.videoId ? songButtons(item) : [], item.browseId ? 'link' : '');
        if (item.browseId) {
          row.addEventListener('click', function () { location.hash = linkTo(item); });
        }
        list.appendChild(row);
      });
      box.appendChild(list);
    }
    into.appendChild(box);
  }

  function renderPage(data, into, first) {
    if (first && data.header) {
      var head = el('div', 'page-head');
      if (data.header.thumbnail) head.appendChild(image(data.header.thumbnail, data.header.round));
      var text = el('div');
      text.appendChild(el('h1', '', data.header.title));
      if (data.header.subtitle) text.appendChild(el('div', 'sub', data.header.subtitle));
      if (data.header.description) text.appendChild(el('div', 'desc', data.header.description));
      head.appendChild(text);
      into.appendChild(head);
    }
    data.sections.forEach(function (section) { renderSection(section, into); });
    if (first && !data.sections.length && !data.header) into.appendChild(el('div', 'note', 'Nothing here'));
  }

  function show() {
    var parts = location.hash.replace(/^#\/?/, '').split('/');
    var name = parts[0] || 'home';
    var mine = ++route;
    var content = $('content');
    content.textContent = '';
    content.scrollTop = 0;
    content.appendChild(el('div', 'note', 'Loading…'));
    $('nowpage').hidden = true;
    setExpand();
    document.querySelectorAll('nav a').forEach(function (link) {
      link.classList.toggle('active', link.getAttribute('data-nav') === name);
    });
    var method = 'browse';
    var params;
    if (PAGES[name]) params = { browseId: PAGES[name] };
    else if (name === 'browse' && parts[1]) {
      params = { browseId: decodeURIComponent(parts[1]) };
      if (parts[2]) params.params = decodeURIComponent(parts[2]);
    } else if (name === 'search' && parts[2]) {
      method = 'search';
      var filter = decodeURIComponent(parts[1] || '');
      var text = decodeURIComponent(parts.slice(2).join('/'));
      $('search').value = text;
      params = { query: text, filter: filter };
    } else {
      location.hash = '#/home';
      return;
    }
    nextPage = null;
    nextMethod = method;
    rpc(method, params).then(function (data) {
      if (mine !== route) return;
      content.textContent = '';
      if (method === 'search') {
        var chips = el('div', 'chips');
        FILTERS.forEach(function (pair) {
          var chip = el('a', 'chip' + (pair[0] === params.filter ? ' active' : ''), pair[1]);
          chip.href = '#/search/' + pair[0] + '/' + encodeURIComponent(params.query);
          chips.appendChild(chip);
        });
        content.appendChild(chips);
      }
      renderPage(data, content, true);
      nextPage = data.next || null;
    }, function () {
      if (mine === route) content.textContent = '';
    });
  }

  // More of the page as it's scrolled to its end.
  $('content').addEventListener('scroll', function () {
    var content = $('content');
    if (!nextPage || loadingMore) return;
    if (content.scrollTop + content.clientHeight < content.scrollHeight - 600) return;
    loadingMore = true;
    var mine = route;
    var token = nextPage;
    nextPage = null;
    var note = el('div', 'more-loading', 'Loading more…');
    content.appendChild(note);
    rpc(nextMethod, { next: token }).then(function (data) {
      note.remove();
      if (mine !== route) return;
      renderPage(data, content, false);
      nextPage = data.next || null;
    }, function () { note.remove(); }).then(function () { loadingMore = false; });
  });

  window.addEventListener('hashchange', show);
  $('back').addEventListener('click', function () { history.back(); });
  $('search-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var text = $('search').value.trim();
    if (text) location.hash = '#/search//' + encodeURIComponent(text);
  });

  // Now playing (over the page), as the app opens it from the player bar.
  function setExpand() {
    $('expand-path').setAttribute('d', $('nowpage').hidden ? ICONS.up : ICONS.down);
  }
  function toggleNowPage() {
    $('nowpage').hidden = !$('nowpage').hidden;
    setExpand();
  }
  $('now').addEventListener('click', toggleNowPage);
  $('expand').addEventListener('click', toggleNowPage);

  function showTab(name) {
    ['queue', 'dj'].forEach(function (tab) { $('panel-' + tab).hidden = tab !== name; });
    document.querySelectorAll('.tab').forEach(function (tab) {
      tab.classList.toggle('active', tab.getAttribute('data-tab') === name);
    });
  }
  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () { showTab(tab.getAttribute('data-tab')); });
  });

  // What plays, the queue, Auto DJ.
  var lastQueue = '';
  var lastPlaylists = '';
  var lastCover = '';
  function render(state) {
    var playing = state.playing;
    $('title').textContent = playing ? playing.title : 'Nothing playing';
    $('artist').textContent = playing ? playing.artist : '';
    if (playing) {
      var src = coverUrl(playing.thumbnail, playing.videoId);
      if (src !== lastCover) {
        lastCover = src;
        $('thumb').src = src;
        $('cover').src = bigCover(src);
      }
      $('time').textContent = clock(playing.time);
      $('duration').textContent = clock(playing.duration);
      $('progress').style.width =
        (playing.duration ? Math.min(100, (playing.time / playing.duration) * 100) : 0) + '%';
    }
    setIcon($('toggle'), playing && !playing.paused ? 'pause' : 'play');
    syncTarget = state.sync;
    applySync();

    var dj = state.autoDj;
    $('dj-tab').hidden = !dj.available;
    $('dj-toggle').textContent = dj.on ? 'On' : 'Off';
    $('dj-toggle').classList.toggle('on', dj.on);
    $('dj-next').textContent = dj.on ? (dj.next ? 'Next: ' + dj.next : 'Picking the next song…') : 'Off';
    var playlists = JSON.stringify(dj.playlists);
    if (playlists !== lastPlaylists) {
      lastPlaylists = playlists;
      var select = $('dj-playlist');
      while (select.options.length > 1) select.remove(1);
      dj.playlists.forEach(function (playlist) {
        var option = el('option', '', playlist.title);
        option.value = playlist.id;
        select.appendChild(option);
      });
    }

    var queue = JSON.stringify(state.queue);
    if (queue !== lastQueue) {
      lastQueue = queue;
      var list = $('queue');
      list.textContent = '';
      var rows = state.queue;
      var first = rows.findIndex(function (row) { return !row.playing; });
      var last = rows.length - 1;
      while (last >= 0 && rows[last].autoplay) last--;
      rows.forEach(function (row, i) {
        if (row.autoplay && (i === 0 || !rows[i - 1].autoplay)) {
          list.appendChild(el('li', 'label', 'Autoplay'));
        }
        var actions = row.playing || row.autoplay ? [] : [
          iconButton('up', 'Move up', function () {
            rpc('move', { index: row.index, videoId: row.videoId, to: row.index - 1 });
          }, i === first),
          iconButton('down', 'Move down', function () {
            rpc('move', { index: row.index, videoId: row.videoId, to: row.index + 1 });
          }, i === last),
          iconButton('remove', 'Remove from queue', function () {
            rpc('remove', { index: row.index, videoId: row.videoId });
          })
        ];
        list.appendChild(songRow(row, actions, row.playing ? 'playing' : ''));
      });
      if (!rows.length) list.appendChild(el('li', 'note', 'The queue is empty'));
    }
  }

  $('previous').addEventListener('click', function () { rpc('previous'); });
  $('toggle').addEventListener('click', function () { rpc('toggle'); });
  $('next').addEventListener('click', function () { rpc('next'); });
  $('dj-toggle').addEventListener('click', function () {
    rpc('auto_dj', { on: !$('dj-toggle').classList.contains('on') });
  });
  $('dj-playlist').addEventListener('change', function (event) {
    var id = event.target.value;
    event.target.value = '';
    if (id) rpc('load_playlist', { playlistId: id });
  });

  $('tune').addEventListener('click', function (event) {
    event.stopPropagation();
    $('tune-popup').hidden = !$('tune-popup').hidden;
  });
  $('tune-popup').addEventListener('click', function (event) { event.stopPropagation(); });
  document.addEventListener('click', function () { $('tune-popup').hidden = true; });

  show();

  // The stream.
  var audio = $('audio');
  var peer = null;
  var listening = false;
  // Through a tunnel (https; the app itself serves http) WebRTC can't
  // reach this page: it plays the plain audio stream instead.
  var radio = location.protocol === 'https:';
  var radioTimer = null;
  if (radio) $('tune').style.display = 'none';
  // Played through Web Audio, held back by 'delay' to line up with the
  // others ('audio' only pulls the stream in, muted).
  var context = null;
  var delay = null;
  var gain = null;
  var source = null;
  /** What everyone lines up to (seconds), from the app. */
  var syncTarget;
  /** How far behind this page hears the stream (seconds), smoothed. */
  var measured = null;
  /**
   * The measure in use: kept while it only wobbles, so the sound stays put
   * and fine-tuning by 1 ms moves it by exactly that.
   */
  var held = null;
  var DRIFT = 0.03;
  var applied = 0;
  var lastBuffer = null;
  /** Encoding and sending it, on the app's side (seconds, roughly). */
  var ENCODE = 0.04;
  /** The network buffer asked for (ms): steady, so the delay stays put. */
  var BUFFER_MS = 200;
  /**
   * Set by ear (seconds; remembered): how much later than measured this
   * page really hears it (negative: earlier). What it can't measure, the
   * speakers and headphones themselves, say.
   */
  var NUDGE_KEY = 'listen-together-nudge';
  var nudge = (Number(localStorage.getItem(NUDGE_KEY)) || 0) / 1000;

  /** How far behind this page hears it, measured and set by ear. */
  function heard() {
    return held === null ? null : Math.max(0, held + nudge);
  }

  function report() {
    var seconds = heard();
    if (seconds === null || !listening) return;
    post('/latency', { seconds: Math.min(2, seconds) }).catch(function () {});
  }

  function applySync(force) {
    var own = heard();
    if (!delay || own === null || syncTarget === undefined || syncTarget === null) return;
    var extra = Math.min(2.9, Math.max(0, syncTarget - own));
    if (Math.abs(extra - applied) < 0.0005) return;
    // Changes glide slowly: the pitch bends while the delay moves.
    applied = extra;
    delay.delayTime.cancelScheduledValues(context.currentTime);
    delay.delayTime.setTargetAtTime(extra, context.currentTime, force ? 0.15 : 0.5);
  }

  function measure() {
    var connection = peer;
    if (!connection || connection.connectionState !== 'connected' || !context) return;
    connection.getStats().then(function (stats) {
      var rtt = 0;
      var bufferDelay = null;
      var bufferCount = null;
      stats.forEach(function (entry) {
        if (entry.type === 'candidate-pair' && entry.nominated && entry.state === 'succeeded' &&
            typeof entry.currentRoundTripTime === 'number') rtt = entry.currentRoundTripTime;
        if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
          bufferDelay = entry.jitterBufferDelay;
          bufferCount = entry.jitterBufferEmittedCount;
        }
      });
      if (bufferDelay === null || bufferCount === null) return;
      var buffer = null;
      if (lastBuffer && bufferCount > lastBuffer.count) {
        buffer = (bufferDelay - lastBuffer.delay) / (bufferCount - lastBuffer.count);
      }
      lastBuffer = { delay: bufferDelay, count: bufferCount };
      if (buffer === null || connection !== peer) return;
      var total = ENCODE + rtt / 2 + buffer + (context.outputLatency || 0) + (context.baseLatency || 0);
      measured = measured === null ? total : measured * 0.7 + total * 0.3;
      if (held === null || Math.abs(measured - held) > DRIFT) held = measured;
      report();
      applySync();
    });
  }
  setInterval(measure, 2000);

  function setStatus(text) { $('listen-status').textContent = text; }

  function tuneOpus(sdp) {
    var match = /a=rtpmap:(\d+) opus\/48000/i.exec(sdp);
    if (!match) return sdp;
    var type = match[1];
    return sdp.replace(new RegExp('a=fmtp:' + type + ' ([^\\r\\n]*)'), function (_, params) {
      var kept = params.split(';').map(function (p) { return p.trim(); }).filter(function (p) {
        return p && !/^(stereo|sprop-stereo|maxaveragebitrate)=/.test(p);
      });
      return 'a=fmtp:' + type + ' ' +
        kept.concat(['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000']).join(';');
    });
  }

  function gathered(connection) {
    return new Promise(function (resolve) {
      if (connection.iceGatheringState === 'complete') return resolve();
      var timer = setTimeout(resolve, 3000);
      connection.addEventListener('icegatheringstatechange', function () {
        if (connection.iceGatheringState !== 'complete') return;
        clearTimeout(timer);
        resolve();
      });
    });
  }

  function closePeer() {
    if (peer) peer.close();
    peer = null;
    if (source) source.disconnect();
    source = null;
    lastBuffer = null;
    measured = null;
    held = null;
  }

  function playRadio() {
    clearTimeout(radioTimer);
    if (!listening) return;
    $('listen-label').textContent = 'Connecting…';
    audio.volume = Number($('volume').value);
    audio.src = '/radio' + query + '&t=' + Date.now();
    audio.play().catch(function (err) {
      // Not allowed to play: tap again. Anything else retries ('error').
      if (err.name !== 'NotAllowedError') return;
      stopListening();
      showError(err);
    });
  }
  function retryRadio() {
    if (!radio || !listening) return;
    clearTimeout(radioTimer);
    radioTimer = setTimeout(playRadio, 1500);
  }
  audio.addEventListener('error', retryRadio);
  audio.addEventListener('ended', retryRadio);
  audio.addEventListener('playing', function () {
    if (radio && listening) $('listen-label').textContent = 'Listening';
  });

  function startListening() {
    listening = true;
    if (radio) {
      $('listen').classList.add('on');
      playRadio();
      return;
    }
    $('listen-label').textContent = 'Listening';
    $('listen').classList.add('on');
    setStatus('Connecting…');
    // Made and started from the tap: browsers only allow sound after one.
    if (!context) {
      context = new AudioContext({ latencyHint: 'playback' });
      delay = context.createDelay(3);
      gain = context.createGain();
      gain.gain.value = Number($('volume').value);
      delay.connect(gain);
      gain.connect(context.destination);
    }
    context.resume().catch(function () {});
    audio.muted = true;
    audio.srcObject = new MediaStream();
    audio.play().catch(function () {});
    post('/listen').catch(showError);
  }
  function stopListening() {
    listening = false;
    $('listen-label').textContent = 'Listen';
    $('listen').classList.remove('on');
    if (radio) {
      clearTimeout(radioTimer);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      return;
    }
    setStatus('');
    closePeer();
    audio.pause();
    audio.srcObject = null;
    post('/stop').catch(function () {});
  }

  function onOffer(sdp) {
    if (!listening) return;
    closePeer();
    var connection = new RTCPeerConnection({ iceServers: [] });
    peer = connection;
    connection.addEventListener('track', function (event) {
      var stream = event.streams[0] || new MediaStream([event.track]);
      try { event.receiver.jitterBufferTarget = BUFFER_MS; } catch (err) {}
      // Chrome only feeds Web Audio a remote stream that an element plays.
      audio.srcObject = stream;
      audio.play().catch(function () {});
      if (source) source.disconnect();
      source = context.createMediaStreamSource(stream);
      source.connect(delay);
      context.resume().catch(function () {});
    });
    connection.addEventListener('connectionstatechange', function () {
      if (peer !== connection) return;
      var stateNow = connection.connectionState;
      if (stateNow === 'connected') setStatus('Listening');
      else if (stateNow === 'failed') {
        setStatus('Lost the stream: reconnecting…');
        if (listening) post('/listen').catch(function () {});
      }
    });
    connection.setRemoteDescription({ type: 'offer', sdp: sdp })
      .then(function () { return connection.createAnswer(); })
      .then(function (answer) { return connection.setLocalDescription(answer); })
      .then(function () { return gathered(connection); })
      .then(function () {
        if (peer !== connection) return;
        return post('/answer', { sdp: tuneOpus(connection.localDescription.sdp) });
      })
      .catch(function (err) {
        setStatus('Could not connect');
        showError(err);
      });
  }

  $('listen').addEventListener('click', function () {
    if (listening) stopListening();
    else startListening();
  });
  function showNudge() {
    var ms = String(Math.round(nudge * 1000));
    $('nudge').value = ms;
    $('nudge-value').value = ms;
  }
  showNudge();
  function setNudge(ms) {
    nudge = Math.min(300, Math.max(-300, Math.round(ms))) / 1000;
    localStorage.setItem(NUDGE_KEY, String(Math.round(nudge * 1000)));
    applySync(true);
  }
  $('nudge').addEventListener('input', function (event) {
    setNudge(Number(event.target.value));
    showNudge();
  });
  $('nudge-value').addEventListener('input', function (event) {
    // Still typing ('-', or nothing yet).
    if (event.target.value === '') return;
    setNudge(Number(event.target.value));
    $('nudge').value = String(Math.round(nudge * 1000));
  });
  // Told to the app once the change is done (not on every step).
  ['nudge', 'nudge-value'].forEach(function (id) {
    $(id).addEventListener('change', function () {
      showNudge();
      report();
    });
  });

  $('volume').addEventListener('input', function (event) {
    if (gain) gain.gain.value = Number(event.target.value);
    if (radio) audio.volume = Number(event.target.value);
  });

  // Who this is, the same after a reload (so it isn't leaving and joining).
  var FRIEND_KEY = 'listen-together-friend';
  var friend = localStorage.getItem(FRIEND_KEY) || client;
  localStorage.setItem(FRIEND_KEY, friend);
  var events = new EventSource('/events' + query + '&v=' + friend);
  var opened = false;
  events.addEventListener('open', function () {
    // Back after a drop: the app forgot this page, so ask again.
    if (opened && listening && !radio) post('/listen').catch(function () {});
    opened = true;
  });
  events.addEventListener('state', function (event) { render(JSON.parse(event.data)); });
  events.addEventListener('offer', function (event) { onOffer(JSON.parse(event.data).sdp); });
  events.addEventListener('error', function () {
    if (events.readyState === EventSource.CLOSED) $('title').textContent = 'Disconnected: reload the page';
  });
})();
</script>
</body>
</html>
`;
