import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { CommandError, MAX_QUEUE, Room, newRoomCode } from './room.js';
import { LinkError, resolveLink, resolveTrackId } from './soundcloud.js';

const MAX_ROOMS = 50;
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // how long an empty jam waits for people to return
const UNUSED_ROOM_TTL_MS = 5 * 60 * 1000; // same, if nobody ever added a song
const BROADCAST_DELAY_MS = 30;
const MAX_BUFFERED = 2 * 1024 * 1024;
const MAX_PLAYLIST = 100;
const PLAYLIST_BATCH = 5;

const page = { file: 'index.html', type: 'text/html; charset=utf-8' };
const FILES = {
  '/': page,
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/player.js': { file: 'player.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: '../assets/icon.svg', type: 'image/svg+xml' },
};

// Some browsers don't count WebSockets as part of 'self', so name this host too.
const socketSource = (host) => (/^[\w.-]+(:\d+)?$/.test(host ?? '') ? ` ws://${host} wss://${host}` : '');

const headersFor = (host) => ({
  'Cache-Control': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  // Jam codes live in the URL, so never send the path to other sites.
  'Referrer-Policy': 'strict-origin',
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self' https://w.soundcloud.com",
    'frame-src https://w.soundcloud.com',
    "img-src 'self' https://*.sndcdn.com",
    "style-src 'self'",
    `connect-src 'self'${socketSource(host)}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
});

const cleanName = (name) =>
  String(name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30) || 'Someone';

// Cloudflare adds these headers to everything that comes through the tunnel, so
// without them the visitor is at the host computer.
const isLocal = (req) =>
  !req.headers['cf-ray'] &&
  !req.headers['cf-connecting-ip'] &&
  /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '');

export function createApp({ resolve = resolveLink, resolveId = resolveTrackId } = {}) {
  const rooms = new Map();
  const mainRoom = new Room(newRoomCode(), { main: true });
  rooms.set(mainRoom.code, mainRoom);
  // Lets the host in from another device, for when the host computer runs unattended.
  const hostToken = randomBytes(18).toString('base64url');
  const isHostToken = (t) =>
    typeof t === 'string' && t.length === hostToken.length && Buffer.byteLength(t) === hostToken.length &&
    timingSafeEqual(Buffer.from(t), Buffer.from(hostToken));
  let link = { state: 'off', url: null }; // the public address: opening | ready | off

  const http = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const json = (status, body) =>
      res
        .writeHead(status, { ...headersFor(req.headers.host), 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
        .end(JSON.stringify(body));
    if (req.method === 'GET' && path === '/api/home') {
      return json(200, { main: mainRoom.summary(), local: isLocal(req) });
    }
    const wanted = /^\/api\/jam\/([a-z0-9]{1,20})$/.exec(path)?.[1];
    if (req.method === 'GET' && wanted) {
      const room = rooms.get(wanted);
      return room ? json(200, room.summary()) : json(404, {});
    }

    const entry = Object.hasOwn(FILES, path) ? FILES[path] : /^\/j\/[a-z0-9]{1,20}$/.test(path) ? page : null;
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    try {
      const body = await readFile(new URL(`../public/${entry.file}`, import.meta.url));
      res.writeHead(200, { ...headersFor(req.headers.host), 'Content-Type': entry.type }).end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(500).end();
    }
  });

  const wss = new WebSocketServer({
    server: http,
    path: '/ws',
    maxPayload: 16 * 1024,
    // Other websites must not be able to drive a jam from a visitor's browser.
    verifyClient: ({ req }) => {
      try {
        return !req.headers.origin || new URL(req.headers.origin).host === req.headers.host;
      } catch {
        return false;
      }
    },
  });

  const send = (ws, msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
  const notice = (ws, text, kind = 'error') => send(ws, { t: 'notice', kind, text });

  function sendState(ws, roomJson) {
    if (ws.readyState !== ws.OPEN) return;
    // Someone whose connection can't keep up gets dropped; their page reconnects and catches up.
    if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();
    const { member, room } = ws;
    const you = { id: member.id, isHost: member.isHost, canControl: room.canControl(member) };
    ws.send(`{"t":"state","room":${roomJson},"you":${JSON.stringify(you)},"link":${JSON.stringify(link)}}`);
  }

  // Tells everyone in the room what changed. Bursts are merged, and nothing is
  // sent when nothing changed, so one busy guest can't flood the rest.
  function broadcast(room) {
    room.pending ??= setTimeout(() => {
      room.pending = null;
      const roomJson = JSON.stringify(room.snapshot());
      const sent = roomJson + JSON.stringify(link);
      if (sent === room.sent) return;
      room.sent = sent;
      for (const ws of room.connections()) sendState(ws, roomJson);
    }, BROADCAST_DELAY_MS);
  }

  function enter(ws, room, msg, host) {
    if (ws.room) return;
    const { key, member } = room.join({ key: typeof msg.key === 'string' ? msg.key : '', name: cleanName(msg.name), conn: ws, host });
    ws.room = room;
    ws.member = member;
    send(ws, { t: 'joined', code: room.code, key });
    sendState(ws, JSON.stringify(room.snapshot()));
    broadcast(room);
  }

  // One add at a time per connection keeps us polite to SoundCloud.
  async function adding(ws, work) {
    if (ws.adding) return void notice(ws, 'Still adding your last link.');
    ws.adding = true;
    let more = false; // the client still has a playlist to read and send back
    try {
      more = await work();
    } catch (err) {
      if (!(err instanceof LinkError)) console.error(err);
      notice(ws, err instanceof LinkError ? err.message : 'Something went wrong adding that.');
    } finally {
      ws.adding = false;
      if (!more) send(ws, { t: 'addDone' });
    }
  }

  async function addLink(ws, input) {
    const { room, member } = ws;
    const found = await resolve(String(input ?? '').slice(0, 2000));
    if (found.kind === 'playlist') {
      send(ws, { t: 'expand', url: found.url, title: found.title });
      return true;
    }
    if (!room.add(member, [found])) {
      notice(ws, `The queue is full (${MAX_QUEUE} songs).`);
      return false;
    }
    notice(ws, `Added “${found.title}”`, 'ok');
    broadcast(room);
    return false;
  }

  async function addTrackIds(ws, ids) {
    const { room, member } = ws;
    const wanted = (Array.isArray(ids) ? ids : []).filter((i) => Number.isSafeInteger(i) && i > 0);
    const list = wanted.slice(0, MAX_PLAYLIST);
    let added = 0;
    let full = false;
    for (let i = 0; i < list.length && !full && ws.readyState === ws.OPEN; i += PLAYLIST_BATCH) {
      const batch = await Promise.allSettled(list.slice(i, i + PLAYLIST_BATCH).map((n) => resolveId(n)));
      const tracks = batch.filter((r) => r.status === 'fulfilled' && r.value.kind === 'track').map((r) => r.value);
      const count = room.add(member, tracks);
      added += count;
      full = count < tracks.length;
      if (count) broadcast(room);
    }
    const missed = wanted.length - added;
    const why = full ? 'the queue is full' : wanted.length > MAX_PLAYLIST ? `playlists are capped at ${MAX_PLAYLIST}` : 'unavailable';
    notice(ws, `Added ${added} song${added === 1 ? '' : 's'}${missed > 0 ? `, skipped ${missed} (${why})` : ''}`, added ? 'ok' : 'error');
  }

  // Commands that change the room. Each one is followed by a broadcast.
  const commands = {
    play: (r, m) => r.play(m),
    pause: (r, m) => r.pause(m),
    seek: (r, m, msg) => r.seek(m, msg.pos),
    skip: (r, m, msg) => r.skip(m, msg.id),
    remove: (r, m, msg) => r.remove(m, msg.id),
    move: (r, m, msg) => r.move(m, msg.id, msg.before),
    guestControls: (r, m, msg) => r.setGuestControls(m, msg.on),
  };

  function handle(ws, msg) {
    if (msg.t === 'ping') return send(ws, { t: 'pong', c: msg.c, s: Date.now() });

    if (!ws.room) {
      if (msg.t === 'create') {
        if (rooms.size >= MAX_ROOMS) return notice(ws, 'Too many jams are running on this server.');
        const room = new Room(newRoomCode());
        rooms.set(room.code, room);
        enter(ws, room, msg, true);
      } else if (msg.t === 'join') {
        const room = rooms.get(String(msg.code));
        // The main jam is hosted from the host computer, or by whoever has the host link.
        if (room) enter(ws, room, msg, room.main && (ws.local || isHostToken(msg.host)));
        else send(ws, { t: 'gone' });
      }
      return;
    }

    const { room, member } = ws;
    if (Object.hasOwn(commands, msg.t)) {
      commands[msg.t](room, member, msg);
      broadcast(room);
    } else if (msg.t === 'add') {
      adding(ws, () => addLink(ws, msg.url));
    } else if (msg.t === 'addIds') {
      adding(ws, () => addTrackIds(ws, msg.ids));
    } else if (msg.t === 'duration') {
      room.reportDuration(member, msg.id, msg.ms);
      broadcast(room);
    } else if (msg.t === 'done') {
      if (room.reportDone(member, ws, msg.rev, msg.kind)) broadcast(room);
    }
  }

  // ws repeats the web server's errors here; index.js deals with them.
  wss.on('error', () => {});

  wss.on('connection', (ws, req) => {
    ws.local = isLocal(req);
    ws.alive = true;
    ws.budget = 60;
    ws.on('pong', () => (ws.alive = true));
    ws.on('error', () => {});
    ws.on('message', (data) => {
      if (--ws.budget < 0) return ws.close(1008, 'Too many messages');
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        handle(ws, msg);
      } catch (err) {
        if (!(err instanceof CommandError)) console.error(err);
        notice(ws, err instanceof CommandError ? err.message : 'Something went wrong.');
      }
    });
    ws.on('close', () => {
      if (!ws.room) return;
      ws.room.leave(ws.member, ws);
      broadcast(ws.room);
    });
  });

  const ticker = setInterval(() => {
    for (const ws of wss.clients) ws.budget = Math.min(60, ws.budget + 20);
    for (const [code, room] of rooms) {
      if (room.tick()) broadcast(room);
      const ttl = room.current || room.rev ? ROOM_TTL_MS : UNUSED_ROOM_TTL_MS;
      if (!room.main && room.emptySince !== null && Date.now() - room.emptySince > ttl) rooms.delete(code);
    }
  }, 1000);

  // Notices dead connections, and keeps the tunnel from closing quiet ones.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, 25_000);

  return {
    http,
    rooms,
    hostToken,
    setLink(state, url = null) {
      link = { state, url };
      for (const room of rooms.values()) broadcast(room);
    },
    async close() {
      clearInterval(ticker);
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise((done) => http.close(done));
    },
  };
}
