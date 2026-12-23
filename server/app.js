import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { CommandError, MAX_QUEUE, Room, newRoomCode } from './room.js';
import { LinkError, resolveLink, resolveTrackId } from './soundcloud.js';

const MAX_ROOMS = 50;
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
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

export function createApp({ resolve = resolveLink, resolveId = resolveTrackId } = {}) {
  const rooms = new Map();
  let publicUrl = null;

  const http = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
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

  function broadcast(room) {
    const state = room.snapshot();
    for (const ws of room.connections()) {
      const { member } = ws;
      send(ws, {
        t: 'state',
        room: state,
        you: { id: member.id, isHost: member.isHost, canControl: room.canControl(member) },
        publicUrl,
      });
    }
  }

  function enter(ws, room, msg) {
    if (ws.room) return;
    const { key, member } = room.join({ key: typeof msg.key === 'string' ? msg.key : '', name: cleanName(msg.name), conn: ws });
    ws.room = room;
    ws.member = member;
    send(ws, { t: 'joined', code: room.code, key });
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
        enter(ws, room, msg);
      } else if (msg.t === 'join') {
        const room = rooms.get(String(msg.code));
        if (room) enter(ws, room, msg);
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
      if (room.reportDuration(msg.id, msg.ms)) broadcast(room);
    } else if (msg.t === 'done') {
      if (room.reportDone(member, ws, msg.rev, msg.kind)) broadcast(room);
    }
  }

  wss.on('connection', (ws) => {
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
      if (room.emptySince !== null && Date.now() - room.emptySince > ROOM_TTL_MS) rooms.delete(code);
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
    setPublicUrl(url) {
      publicUrl = url;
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
