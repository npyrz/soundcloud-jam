import { JamPlayer, readPlaylist } from './player.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let ws;
let state = null; // last { room, you, link } from the server
let player;
let code = null; // the jam we're joining; null starts a new one
let inviteOpen = null; // null until the user opens or closes the panel themselves
let showAllMembers = false;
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
      send(code ? { t: 'join', code, name, key: store.get(`jam:key:${code}`), host: store.get('jam:host') ?? undefined } : { t: 'create', name });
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
    else showError("Can't reach the jam. Retrying…");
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
    store.set('jam:last', code);
    $('offline').hidden = true;
    if ($('jam').hidden) showPage('jam');
  },
  state(msg) {
    state = msg;
    render();
    player.apply(msg.room);
  },
  gone() {
    ended = true;
    ws.close();
    player.apply({ current: null });
    state = null;
    showPage('home');
    history.replaceState(null, '', '/');
    showHome('That jam has ended.');
  },
  notice(msg) {
    if (state) return toast(msg.text, msg.kind);
    // We couldn't get in, because the jam is full for example.
    ws.onclose = null;
    ws.close();
    showError(msg.text);
    $('enter').disabled = false;
  },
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
function showPage(page) {
  $('home').hidden = page !== 'home';
  $('jam').hidden = page !== 'jam';
  // Phones tint the browser's own bars with this.
  document.querySelector('meta[name="theme-color"]').content = page === 'jam' ? '#17131d' : '#ff5c1a';
  scrollTo(0, 0);
}
const smallArt = (url) => url.replace('-t500x500.', '-t120x120.');

function render() {
  const { room, you } = state;
  const { current } = room;

  renderMembers(room.members, you);
  $('guest-row').hidden = !you.isHost;
  $('guest').checked = room.guestControls;
  $('jam-name').textContent = jamName(room.members.find((m) => m.isHost)?.name, you.isHost);
  renderInvite();

  document.title = current ? `${current.title} · Jam` : 'SoundCloud Jam';
  $('title').textContent = current?.title ?? '';
  $('artist').textContent = current?.artist ?? '';
  $('added').textContent = current ? `added by ${current.addedBy.name}` : '';
  $('backdrop').style.backgroundImage = current?.artwork ? `url("${smallArt(current.artwork)}")` : '';
  $('nothing').hidden = Boolean(current);
  $('playing').hidden = !current;
  $('toggle').textContent = room.playing ? 'Pause' : 'Play';
  for (const id of ['toggle', 'skip']) $(id).hidden = !you.canControl;
  $('seek').disabled = !you.canControl || !room.durationMs;
  $('host-only').hidden = you.canControl;

  $('count').textContent = room.queue.length || '';
  $('empty').hidden = room.queue.length > 0;
  renderQueue(room.queue, you);
  renderTime();
}

// The host and you come first. A big crowd is cut short until someone asks to see it all.
function renderMembers(members, you) {
  const hadFocus = document.activeElement?.closest('#members button');
  const rank = (m) => (m.isHost ? 0 : m.id === you.id ? 1 : 2);
  const sorted = [...members].sort((a, b) => rank(a) - rank(b));
  const crowd = members.length > 6;
  const shown = crowd && !showAllMembers ? sorted.slice(0, 4) : sorted;
  $('members').className = crowd && showAllMembers ? 'all' : '';
  $('members').replaceChildren(
    ...shown.map((m) => {
      const tags = [m.isHost && 'host', m.id === you.id && 'you'].filter(Boolean).join(', ');
      return el('li', {}, el('span', { className: 'name', textContent: m.name, title: m.name }), ...(tags ? [el('span', { className: 'dim', textContent: `(${tags})` })] : []));
    }),
  );
  if (!crowd) return;
  const more = el('button', {
    type: 'button',
    textContent: showAllMembers ? 'Show fewer' : `and ${members.length - shown.length} more`,
    ariaExpanded: String(showAllMembers),
    onclick() {
      showAllMembers = !showAllMembers;
      renderMembers(state.room.members, state.you);
    },
  });
  $('members').append(el('li', {}, more));
  if (hadFocus) more.focus();
}

// The invite panel opens by itself while you're alone, and stays how you leave it after that.
function renderInvite() {
  const { room, link } = state;
  const open = inviteOpen ?? room.members.length < 2;
  $('invite-panel').hidden = !open;
  $('invite').ariaExpanded = String(open);

  // The host computer is on localhost, which is no use to friends.
  const origin = onLaptop() ? link.url : location.origin;
  $('invite-link').hidden = !origin;
  $('invite-url').value = origin ? `${origin}/j/${room.code}` : '';
  $('invite-code').textContent = prettyCode(room.code);
  $('invite-text').textContent = origin
    ? 'Send this link. It works from anywhere, on a phone or computer.'
    : link.state === 'opening'
      ? 'Your invite link is being set up. It appears here in under a minute.'
      : "Friends can't join right now because this jam has no public link. To get one, restart SoundCloud Jam on this computer.";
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
  $('status').className = `status ${status}`;
  const text = {
    left: "You paused your own player. Everyone else is still listening.",
    blocked: "Your browser hasn't started the sound. Press the button, or press play in the SoundCloud player above.",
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
function showError(text) {
  $('lobby-error').textContent = text;
  $('lobby-error').hidden = !text;
}
const onLaptop = () => ['localhost', '127.0.0.1'].includes(location.hostname);
const jamName = (host, mine) => (mine ? 'Your jam' : host ? `${host}${/s$/i.test(host) ? '’' : '’s'} jam` : 'The jam');
const prettyCode = (c) => c.replace(/^(.{4})(.+)$/, '$1-$2');

// --- home page -------------------------------------------------------------
async function getJson(path) {
  const res = await fetch(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(res.statusText);
  return res.json();
}

// The card at the top of the home page: join the jam in `jam`, or start one if it's null.
function showEntry(jam, { local = false } = {}) {
  code = jam?.code ?? null;
  const mine = jam && (jam.main ? local || Boolean(store.get('jam:host')) : Boolean(store.get(`jam:key:${jam.code}`)));
  const song = jam?.current;

  $('entry-now').hidden = !song;
  if (song) {
    $('entry-now-label').textContent = jam.playing ? 'Playing now' : 'Paused on';
    $('entry-song').textContent = song.artist ? `${song.title} by ${song.artist}` : song.title;
    $('entry-art').hidden = !song.artwork;
    if (song.artwork) $('entry-art').src = smallArt(song.artwork);
  }

  const people = jam?.people === 1 ? '1 person is' : `${jam?.people} people are`;
  const inIt = jam?.playing ? `${people} listening now.` : `${people} in it now.`;
  if (!jam) {
    $('entry-title').textContent = 'Start a separate jam';
    $('entry-text').textContent = "You'll be the host, and you'll get a link to send to friends.";
    $('enter').textContent = 'Start jam';
  } else if (mine) {
    $('entry-title').textContent = jam.main ? 'Your jam is ready' : 'Go back to your jam';
    $('entry-text').textContent = jam.people
      ? inIt
      : song
        ? 'Your songs are still there. Go in to carry on.'
        : "You're the host. Go in to get your invite link and queue the first song.";
    $('enter').textContent = 'Open jam';
  } else {
    $('entry-title').textContent = `Join ${jam.host ? jamName(jam.host) : 'the jam'}`;
    $('entry-text').textContent = jam.people
      ? `${inIt}${jam.playing ? ' Music starts as soon as you join.' : ''}`
      : "Nobody's in it right now. Go in and queue something up while you wait.";
    $('enter').textContent = 'Join and listen';
  }
  $('lobby-form').hidden = false;
  $('enter').disabled = false;
}

async function showHome(message = '') {
  $('entry-back').hidden = true;
  $('other').hidden = false;
  showError(message);
  try {
    const { main, local } = await getJson('/api/home');
    showEntry(main, { local });
  } catch {
    $('entry-title').textContent = "Can't reach the jam";
    $('entry-text').textContent = "The host's computer may be asleep or offline. Reload the page to try again.";
  }
}

async function showInvite(wanted) {
  try {
    const jam = await getJson(`/api/jam/${wanted}`);
    if (!jam) {
      history.replaceState(null, '', '/');
      return showHome('That invite has expired. This is the jam running now.');
    }
    const { local } = jam.main ? await getJson('/api/home') : {};
    showEntry(jam, { local });
    $('entry-back').hidden = false;
  } catch {
    showHome();
  }
}

// Accepts a full invite link, or a code with any mix of capitals, spaces and dashes.
function readCode(text) {
  const inLink = /\/j\/([a-z0-9]+)/i.exec(text)?.[1];
  const plain = (inLink ?? text).toLowerCase().replace(/[\s-]/g, '');
  return /^[a-z0-9]{8}$/.test(plain) ? plain : null;
}

$('code-form').onsubmit = async (e) => {
  e.preventDefault();
  const fail = (text) => {
    $('code-error').textContent = text;
    $('code-error').hidden = !text;
  };
  fail('');
  const wanted = readCode($('code').value);
  if (!wanted) return fail('Codes are 8 characters, like abcd-2345.');
  try {
    if (!(await getJson(`/api/jam/${wanted}`))) return fail("No jam has that code. It may have ended, so ask for a new link.");
    location.href = `/j/${wanted}`;
  } catch {
    fail("Couldn't check that code. Try again in a moment.");
  }
};

$('separate').onclick = () => {
  showEntry(null);
  showError('');
  $('other').hidden = true;
  $('entry-back').hidden = false;
  $('name').focus();
};

function drawWave() {
  const bars = Array.from({ length: 150 }, (_, i) => {
    const h = 12 + 88 * Math.abs(Math.sin(i * 0.21) * Math.cos(i * 0.057 + 1) * (0.55 + 0.45 * Math.sin(i * 2.4)));
    return `M${i * 8} ${100 - h}h5v${h}h-5z`;
  }).join('');
  const svg = (className) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.setAttribute('viewBox', '0 0 1200 100');
    node.setAttribute('preserveAspectRatio', 'none');
    node.setAttribute('class', className);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', bars);
    node.append(path);
    return node;
  };
  $('wave').append(svg('rest'), svg('played'), el('div', { className: 'head' }, el('span', { textContent: 'You and your friends' })));
}

$('name').value = name;
drawWave();
// The host link ends in #host=…, which browsers never send over the network with the page request.
const hostToken = /^#host=([\w-]+)$/.exec(location.hash)?.[1];
if (hostToken) {
  store.set('jam:host', hostToken);
  history.replaceState(null, '', location.pathname);
}
const invited = /^\/j\/([a-z0-9]+)$/.exec(location.pathname)?.[1];
if (invited) showInvite(invited);
else showHome();

// --- controls --------------------------------------------------------------
$('lobby-form').onsubmit = (e) => {
  e.preventDefault();
  if (!window.SC?.Widget) {
    return showError("SoundCloud's player was blocked. Turn off your ad blocker for this page, then reload.");
  }
  name = $('name').value.trim();
  if (!name) return;
  store.set('jam:name', name);
  $('enter').disabled = true;
  showError('');
  ended = false;
  player ??= new JamPlayer($('widget'), serverNow, {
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
  // Put the phone keyboard away, since it covers the message that comes back.
  if (matchMedia('(pointer: coarse)').matches) $('link').blur();
};

$('add-first').onclick = () => $('link').focus();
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
// iPhones and iPads ignore this slider, sometimes only a moment after seeming to accept it.
const probe = new Audio();
probe.volume = 0.5;
setTimeout(() => ($('volume-row').hidden = probe.volume !== 0.5));
$('seek').oninput = (e) => {
  dragging = true;
  $('elapsed').textContent = clock((e.target.value / 1000) * state.room.durationMs);
};
$('seek').onchange = (e) => {
  dragging = false;
  send({ t: 'seek', pos: (e.target.value / 1000) * state.room.durationMs });
};

$('invite').onclick = () => {
  inviteOpen = $('invite-panel').hidden;
  renderInvite();
};
$('invite-close').onclick = () => {
  inviteOpen = false;
  renderInvite();
  $('invite').focus();
};
$('invite-url').onfocus = (e) => e.target.select();
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('invite-url').value);
    toast('Invite link copied', 'ok');
  } catch {
    $('invite-url').focus();
    toast('Select the link and copy it', 'ok');
  }
};
