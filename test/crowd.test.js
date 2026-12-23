// Many people in one jam: one local host, everyone else through the tunnel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { MAX_MEMBERS, MAX_QUEUE, Room, START_LEAD_MS } from '../server/room.js';

const fake = (n) => ({ kind: 'track', url: `https://api.soundcloud.com/tracks/${n}`, title: `Song ${n}`, artist: 'A', artwork: '', link: '' });
const TUNNEL = { headers: { 'cf-ray': 'abc' } };
const range = (n) => Array.from({ length: n }, (_, i) => i);

async function start(t) {
  const app = createApp({ resolve: async (url) => fake(url), resolveId: async (n) => fake(n) });
  app.http.listen(0, '127.0.0.1');
  await once(app.http, 'listening');
  t.after(() => app.close());
  const [code] = app.rooms.keys();

  async function join(name, { key, options = TUNNEL } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${app.http.address().port}/ws`, options);
    const c = { ws, all: [], state: null, closed: null };
    const waiters = new Set();
    const wake = () => { for (const w of [...waiters]) w(); };
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      c.all.push(m);
      if (m.t === 'state') c.state = m;
      wake();
    });
    ws.on('close', (closeCode) => { c.closed = closeCode; wake(); });
    // Resolves once `check` returns something truthy.
    c.until = (check) => new Promise((resolve, reject) => {
      const attempt = () => {
        const value = check();
        if (!value) return;
        clearTimeout(timer);
        waiters.delete(attempt);
        resolve(value);
      };
      const timer = setTimeout(() => {
        waiters.delete(attempt);
        reject(new Error(`${name} timed out on ${check}`));
      }, 5000);
      waiters.add(attempt);
      attempt();
    });
    c.find = (type) => c.all.find((m) => m.t === type);
    c.send = (m) => ws.send(JSON.stringify(m));
    // The server answers in order, so after this everything sent before it is handled.
    c.sync = () => {
      const mark = Math.random();
      c.send({ t: 'ping', c: mark });
      return c.until(() => c.all.some((m) => m.t === 'pong' && m.c === mark));
    };
    await once(ws, 'open');
    c.send({ t: 'join', code, name, key });
    await c.until(() => c.state || c.find('notice'));
    c.key = c.find('joined')?.key;
    return c;
  }
  const crowd = async (size) => {
    const host = await join('Ana', { options: {} });
    const guests = await Promise.all(range(size - 1).map((i) => join(`Guest ${i}`)));
    const all = [host, ...guests];
    await settle(all);
    return { host, guests, all };
  };
  return { room: app.rooms.get(code), join, crowd };
}

const settle = async (clients) => {
  await Promise.all(clients.map((c) => c.sync()));
  await sleep(60); // updates are merged for a moment before they go out
  await Promise.all(clients.map((c) => c.sync()));
};
function assertSameState(clients) {
  for (const c of clients) assert.deepEqual(c.state.room, clients[0].state.room);
}

test('30 people who join at once all see the same jam', async (t) => {
  const { crowd } = await start(t);
  const { host, guests, all } = await crowd(30);
  host.send({ t: 'add', url: '1' });
  await Promise.all(all.map((c) => c.until(() => c.state.room.current)));
  await settle(all);
  assertSameState(all);
  assert.equal(host.state.room.members.length, 30);
  assert.deepEqual(new Set(all.map((c) => c.state.you.id)), new Set(host.state.room.members.map((m) => m.id)));
  assert.equal(host.state.you.isHost, true);
  assert.ok(guests.every((c) => !c.state.you.isHost && !c.state.you.canControl));
  const sent = JSON.stringify(guests[0].all.filter((m) => m.t === 'state'));
  assert.ok(all.every((c) => !sent.includes(c.key)), 'nobody is sent the secret keys');
});

test('a full jam says so, but people already in it can come back', async (t) => {
  const { crowd, join } = await start(t);
  const { host, guests, all } = await crowd(MAX_MEMBERS);

  const extra = await join('Late');
  assert.match(extra.find('notice').text, /full/);
  assert.equal(extra.find('joined'), undefined);
  assert.equal(extra.state, null);

  const secondTab = await join('Guest 0', { key: guests[0].key });
  assert.equal(secondTab.state.you.id, guests[0].state.you.id);

  // Someone's wifi drops, the late one takes the seat, and both end up in the jam.
  const [dropped] = guests.splice(-1);
  dropped.ws.terminate();
  await host.until(() => host.state.room.members.length === MAX_MEMBERS - 1);
  extra.send({ t: 'join', code: host.state.room.code, name: 'Late' });
  await extra.until(() => extra.state);
  const back = await join('Back', { key: dropped.key });
  assert.equal(back.state.you.id, dropped.state.you.id);
  await settle([...all.filter((c) => c !== dropped), secondTab, extra, back]);
  assertSameState([host, ...guests, secondTab, extra, back]);
});

test('a full jam still lets the laptop in as host', async (t) => {
  const { join, room } = await start(t);
  await Promise.all(range(MAX_MEMBERS).map((i) => join(`Guest ${i}`)));
  assert.match((await join('Late')).find('notice').text, /full/);
  const host = await join('Ana', { options: {} });
  assert.equal(host.state.you.isHost, true);
  assert.equal(room.connections().length, MAX_MEMBERS + 1);
});

test('commands that change nothing are not sent to everyone', async (t) => {
  const { crowd } = await start(t);
  const { host, guests, all } = await crowd(10);
  host.send({ t: 'add', url: '1' });
  await host.until(() => host.state.room.current);
  await settle(all);
  const updates = () => host.all.filter((m) => m.t === 'state').length;
  const before = updates();
  for (const i of range(30)) guests[0].send({ t: 'remove', id: `made-up-${i}` });
  await settle(all);
  assert.equal(updates(), before);
});

test('one person can only open a handful of tabs', async (t) => {
  const { join, room } = await start(t);
  const first = await join('Bo');
  for (const _ of range(4)) await join('Bo', { key: first.key });
  assert.match((await join('Bo', { key: first.key })).find('notice').text, /too many tabs/);
  assert.equal(room.connections().length, 5);
});

test('30 people pressing skip together skip one song', async (t) => {
  const { crowd } = await start(t);
  const { host, all } = await crowd(30);
  host.send({ t: 'addIds', ids: [1, 2, 3, 4] });
  host.send({ t: 'guestControls', on: true });
  await Promise.all(all.map((c) => c.until(() => c.state.room.queue.length === 3 && c.state.you.canControl)));
  const { current, rev } = host.state.room;
  for (const c of all) c.send({ t: 'skip', id: current.id });
  await settle(all);
  assertSameState(all);
  assert.equal(host.state.room.current.title, 'Song 2');
  assert.equal(host.state.room.queue.length, 2);
  assert.equal(host.state.room.rev, rev + 1);
});

test('30 finish reports advance one song', async (t) => {
  const { crowd } = await start(t);
  const { host, all } = await crowd(30);
  host.send({ t: 'addIds', ids: [1, 2, 3] });
  await Promise.all(all.map((c) => c.until(() => c.state.room.queue.length === 2)));
  const { rev } = host.state.room;
  for (const c of all) c.send({ t: 'done', rev, kind: 'finish' });
  await settle(all);
  assertSameState(all);
  assert.equal(host.state.room.current.title, 'Song 2');
  assert.equal(host.state.room.rev, rev + 1);
});

test('without the host, a crowd still moves on once at the end', () => {
  let time = 1_000_000;
  const room = new Room('testroom', { now: () => time });
  const people = range(30).map((i) => {
    const conn = {};
    return { conn, member: room.join({ name: `P${i}`, conn }).member };
  });
  room.add(people[0].member, [1, 2, 3].map(fake));
  const report = (kind) => {
    const { rev } = room;
    return people.filter((p) => room.reportDone(p.member, p.conn, rev, kind)).length;
  };
  // Length known: the first report near the end is enough, and the other 29 are stale.
  for (const p of people) room.reportDuration(p.member, room.current.id, 60_000);
  time += START_LEAD_MS + 59_500;
  assert.equal(report('finish'), 1);
  assert.equal(room.current.title, 'Song 2');
  // Length unknown: only once nobody is left playing it.
  const { rev } = room;
  assert.ok(!people.slice(1).some((p) => room.reportDone(p.member, p.conn, rev, 'error')));
  room.leave(people[0].member, people[0].conn);
  assert.equal(room.tick(), true, 'the one still playing it left');
  assert.equal(room.tick(), false);
  assert.equal(room.current.title, 'Song 3');
});

test('songs added by 30 people at the same moment all land', async (t) => {
  const { crowd } = await start(t);
  const { host, all } = await crowd(30);
  all.forEach((c, i) => c.send({ t: 'add', url: `n${i}` }));
  await Promise.all(all.map((c) => c.until(() => c.find('addDone'))));
  await settle(all);
  assertSameState(all);
  const { current, queue } = host.state.room;
  const songs = [current, ...queue];
  assert.deepEqual(songs.map((s) => s.title).sort(), all.map((_, i) => `Song n${i}`).sort());
  assert.equal(new Set(songs.map((s) => s.id)).size, 30);
  assert.equal(new Set(songs.map((s) => s.addedBy.id)).size, 30);
});

test('playlists from several people never overfill the queue', async (t) => {
  const { crowd } = await start(t);
  const { host, all } = await crowd(5);
  all.forEach((c, p) => c.send({ t: 'addIds', ids: range(90).map((i) => p * 100 + i + 1) }));
  await Promise.all(all.map((c) => c.until(() => c.find('addDone'))));
  await settle(all);
  assertSameState(all);
  assert.equal(host.state.room.queue.length, MAX_QUEUE);
  const told = all.map((c) => Number(/^Added (\d+)/.exec(c.find('notice').text)[1]));
  assert.equal(told.reduce((a, b) => a + b), MAX_QUEUE + 1, 'what people are told adds up');
});

test('the music goes on while the host drops out and comes back', async (t) => {
  const { crowd, join } = await start(t);
  const { host, guests } = await crowd(10);
  host.send({ t: 'add', url: '1' });
  await host.until(() => host.state.room.current);
  await settle([host, ...guests]);
  const before = guests[0].state.room;
  host.ws.terminate();
  await Promise.all(guests.map((c) => c.until(() => c.state.room.members.length === 9)));
  const back = await join('Ana', { key: host.key }); // the key alone is enough, even through the tunnel
  assert.deepEqual(back.state.you, { id: host.state.you.id, isHost: true, canControl: true });
  await settle([back, ...guests]);
  assertSameState([back, ...guests]);
  const { rev, pos, at, playing, current } = back.state.room;
  assert.deepEqual({ rev, pos, at, playing, current }, { rev: before.rev, pos: before.pos, at: before.at, playing: true, current: before.current });
  back.send({ t: 'pause' });
  await Promise.all(guests.map((c) => c.until(() => !c.state.room.playing)));
});

test('one person with two tabs counts once, and closing one keeps them in', async (t) => {
  const { crowd, join, room } = await start(t);
  const { host, guests } = await crowd(3);
  const tab = await join('Guest 0', { key: guests[0].key });
  await settle([host, tab]);
  assert.equal(host.state.room.members.length, 3);
  assert.equal(room.connections().length, 4);
  guests[0].ws.close();
  while (room.connections().length !== 3) await sleep(5); // nobody is told, since nothing visible changed
  await settle([host, tab]);
  assert.equal(host.state.room.members.length, 3);
  tab.ws.close();
  await host.until(() => host.state.room.members.length === 2);
});

test('the message limit stops floods but not busy people', async (t) => {
  const { crowd } = await start(t);
  const { host, guests, all } = await crowd(10);
  host.send({ t: 'add', url: '1' });
  await host.until(() => host.state.room.current);
  const { id } = host.state.room.current;
  // More than a page sends on joining and pressing buttons in quick succession.
  for (const c of all) {
    for (const i of range(5)) c.send({ t: 'ping', c: i });
    for (const i of range(20)) c.send({ t: 'seek', pos: i });
    c.send({ t: 'duration', id, ms: 60_000 });
  }
  await settle(all);
  assert.ok(all.every((c) => c.closed === null));

  const [flooder] = guests;
  for (const i of range(200)) flooder.send({ t: 'ping', c: i });
  await flooder.until(() => flooder.closed);
  assert.equal(flooder.closed, 1008);
  await host.until(() => host.state.room.members.length === 9);
  await settle(all.filter((c) => c !== flooder));
  assert.ok(all.every((c) => c === flooder || c.closed === null));
});
