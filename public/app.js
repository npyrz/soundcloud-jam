import { JamPlayer, readPlaylist } from './player.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let ws;
let state = null; // last { room, you, publicUrl } from the server
let player;
let code = /^\/j\/([a-z0-9]+)$/.exec(location.pathname)?.[1] ?? null;
let name = store.get('jam:name') ?? '';
let retry = 0;
let ended = false;
let dragging = false;

// --- shared clock ----------------------------------------------------------
// Laptop and phone clocks disagree, so estimate the server's clock from the
// fastest recent ping.
let samples = [];
let offset = 0;
const serverNow = () => Date.now() + offset;

function onPong({ c, s }) {
  const now = Date.now();
  samples = [...samples.slice(-9), { rtt: now - c, offset: s - (c + now) / 2 }];
  offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
}
const ping = () => send({ t: 'ping', c: Date.now() });
setInterval(ping, 15_000);

// --- connection ------------------------------------------------------------
const send = (msg) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    samples = [];
    for (let i = 0; i < 5; i++) setTimeout(ping, i * 120);
    // Measure the clock before joining, so the first song starts in the right place.
    setTimeout(() => {
      send(code ? { t: 'join', code, name, key: store.get(`jam:key:${code}`) } : { t: 'create', name });
    }, 650);
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    handlers[msg.t]?.(msg);
  };
  ws.onclose = () => {
    setAdding(false);
    if (ended) return;
    if (state) $('offline').hidden = false;
    else showLobbyError("Can't reach the jam. Retrying…");
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}

const handlers = {
  pong: onPong,
  joined(msg) {
    code = msg.code;
    retry = 0;
    store.set(`jam:key:${code}`, msg.key);
    history.replaceState(null, '', `/j/${code}`);
    $('lobby').hidden = true;
    $('jam').hidden = false;
    $('offline').hidden = true;
  },
  state(msg) {
    state = msg;
    render();
    player.apply(msg.room);
  },
  gone() {
    ended = true;
    ws.close();
    $('jam').hidden = true;
    $('lobby').hidden = false;
    $('lobby-form').hidden = true;
    $('lobby-title').textContent = 'This jam is over';
    $('lobby-text').textContent = 'The link has expired or the host restarted the server. Ask them for a new link.';
    $('lobby-error').hidden = true;
    $('lobby-new').hidden = false;
    player.apply({ current: null });
  },
  notice: (msg) => toast(msg.text, msg.kind),
  addDone: () => setAdding(false),
  async expand(msg) {
    setAdding(true, 'Reading…');
    try {
      const ids = await readPlaylist(msg.url);
      if (!ids.length) throw new Error('empty');
      toast(`Adding ${ids.length} songs from “${msg.title}”…`, 'ok');
      send({ t: 'addIds', ids: ids.slice(0, 500) });
    } catch {
      setAdding(false);
      toast("Couldn't read that playlist. Try adding its songs one at a time.", 'error');
    }
  },
};

// --- rendering -------------------------------------------------------------
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
};
const smallArt = (url) => url.replace('-t500x500.', '-t120x120.');

function render() {
  const { room, you, publicUrl } = state;
  const { current } = room;

  $('members').replaceChildren(
    ...room.members.map((m) =>
      el('li', { className: m.isHost ? 'host' : '' }, `${m.name}${m.isHost ? ' (host)' : ''}${m.id === you.id ? ' · you' : ''}`),
    ),
  );
  $('guest-row').hidden = !you.isHost;
  $('guest').checked = room.guestControls;
  $('invite-warning').hidden = !isLocal() || Boolean(publicUrl);

  document.title = current ? `${current.title} · Jam` : 'SoundCloud Jam';
  $('title').textContent = current ? current.title : 'Add the first song';
  $('artist').textContent = current ? current.artist : 'Paste a SoundCloud link to get the jam going.';
  $('added').textContent = current ? `Added by ${current.addedBy.name}` : '';
  $('art').hidden = !current?.artwork;
  if (current?.artwork && $('art').src !== current.artwork) $('art').src = current.artwork;

  $('transport').hidden = !current;
  $('widget').hidden = !current;
  $('toggle').textContent = room.playing ? 'Pause' : 'Play';
  for (const id of ['toggle', 'skip']) $(id).disabled = !you.canControl;
  $('seek').disabled = !you.canControl || !room.durationMs;
  $('host-only').hidden = you.canControl;

  $('count').textContent = room.queue.length || '';
  $('empty').hidden = room.queue.length > 0;
  renderQueue(room.queue, you);
  renderTime();
}

function renderQueue(queue, you) {
  // Rebuilding the list would drop keyboard focus, so remember where it was.
  const focused = document.activeElement?.closest?.('#queue button')?.dataset.key;
  $('queue').replaceChildren(
    ...queue.map((item, i) => {
      const action = (label, symbol, disabled, onclick) => {
        const button = el('button', { type: 'button', textContent: symbol, title: label, disabled, onclick });
        button.ariaLabel = `${label}: ${item.title}`;
        button.dataset.key = `${item.id}:${label}`;
        return button;
      };
      const actions = el('div', { className: 'actions' });
      if (you.canControl) {
        actions.append(
          action('Move up', '↑', i === 0, () => send({ t: 'move', id: item.id, before: queue[i - 1].id })),
          action('Move down', '↓', i === queue.length - 1, () => send({ t: 'move', id: item.id, before: queue[i + 2]?.id ?? null })),
        );
      }
      if (you.canControl || item.addedBy.id === you.id) {
        actions.append(action('Remove', '×', false, () => send({ t: 'remove', id: item.id })));
      }
      return el(
        'li',
        {},
        item.artwork ? el('img', { src: smallArt(item.artwork), alt: '', loading: 'lazy' }) : el('span', { className: 'noart' }),
        el(
          'div',
          { className: 'text' },
          el('p', { textContent: item.title, title: item.title }),
          el('p', { className: 'dim', textContent: `${item.artist} · added by ${item.addedBy.name}` }),
        ),
        actions,
      );
    }),
  );
  if (focused) $('queue').querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

function renderTime() {
  if (!state?.room.current) return;
  const { playing, pos, at, durationMs } = state.room;
  const now = playing ? pos + serverNow() - at : pos;
  const shown = Math.min(Math.max(0, now), durationMs || Infinity);
  $('total').textContent = durationMs ? clock(durationMs) : '';
  if (dragging) return;
  $('elapsed').textContent = clock(shown);
  $('seek').value = durationMs ? (shown / durationMs) * 1000 : 0;
}
setInterval(renderTime, 250);

const STATUS = {
  idle: '', loading: 'Loading…', paused: 'Paused', synced: 'In sync', syncing: 'Syncing…',
  left: 'Not listening', blocked: 'No sound yet', broken: "Can't play here",
};
function showStatus(status) {
  $('status').textContent = STATUS[status];
  const text = {
    left: "You paused your own player. Everyone else is still listening.",
    blocked: "Your browser hasn't started the sound. Press the button, or press play in the SoundCloud player below.",
  }[status];
  $('rejoin-row').hidden = !text;
  if (text) $('rejoin-text').textContent = text;
  if (status === 'broken') toast("SoundCloud won't play this track here.", 'error');
}

let toastTimer;
function toast(text, kind) {
  $('toast').textContent = text;
  $('toast').className = kind === 'error' ? 'error' : '';
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 4000);
}

function setAdding(busy, label = 'Adding…') {
  $('add').disabled = busy;
  $('add').textContent = busy ? label : 'Add';
}
function showLobbyError(text) {
  $('lobby-error').textContent = text;
  $('lobby-error').hidden = false;
}
const isLocal = () => ['localhost', '127.0.0.1'].includes(location.hostname);

// --- controls --------------------------------------------------------------
$('name').value = name;
if (code) {
  $('lobby-title').textContent = 'Join the jam';
  $('enter').textContent = 'Join and listen';
}

$('lobby-form').onsubmit = (e) => {
  e.preventDefault();
  if (!window.SC?.Widget) {
    return showLobbyError("SoundCloud's player was blocked. Turn off your ad blocker for this page, then reload.");
  }
  name = $('name').value.trim();
  if (!name) return;
  store.set('jam:name', name);
  $('enter').disabled = true;
  $('lobby-error').hidden = true;
  player = new JamPlayer($('widget'), serverNow, {
    status: showStatus,
    duration: (id, ms) => send({ t: 'duration', id, ms }),
    done: (rev, kind) => send({ t: 'done', rev, kind }),
    preview: (on) => ($('preview').hidden = !on),
  });
  const volume = Number(store.get('jam:volume') ?? 80);
  $('volume').value = volume;
  player.setVolume(volume);
  connect();
};

$('add-form').onsubmit = (e) => {
  e.preventDefault();
  const url = $('link').value.trim();
  if (!url || ws.readyState !== WebSocket.OPEN) return;
  setAdding(true);
  send({ t: 'add', url });
  $('link').value = '';
};

$('toggle').onclick = () => send({ t: state.room.playing ? 'pause' : 'play' });
$('skip').onclick = () => send({ t: 'skip', id: state.room.current?.id });
$('guest').onchange = (e) => send({ t: 'guestControls', on: e.target.checked });
$('rejoin').onclick = () => {
  $('rejoin-row').hidden = true;
  player.rejoin();
};
$('volume').oninput = (e) => {
  player.setVolume(Number(e.target.value));
  store.set('jam:volume', e.target.value);
};
$('seek').oninput = (e) => {
  dragging = true;
  $('elapsed').textContent = clock((e.target.value / 1000) * state.room.durationMs);
};
$('seek').onchange = (e) => {
  dragging = false;
  send({ t: 'seek', pos: (e.target.value / 1000) * state.room.durationMs });
};

$('invite').onclick = async () => {
  // The host is usually on localhost, which is no use to friends.
  const url = `${isLocal() && state.publicUrl ? state.publicUrl : location.origin}/j/${code}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Invite link copied', 'ok');
  } catch {
    toast(url, 'ok');
  }
};
