import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';

const fake = (n) => ({ kind: 'track', url: `https://api.soundcloud.com/tracks/${n}`, title: `Song ${n}`, artist: 'A', artwork: '', link: '' });

async function start(t) {
  const app = createApp({
    resolve: async (url) => (url === 'playlist' ? { kind: 'playlist', url: 'p', title: 'Mix' } : fake(url)),
    resolveId: async (n) => { if (n === 13) throw new Error('gone'); return fake(n); },
  });
  app.http.listen(0, '127.0.0.1');
  await once(app.http, 'listening');
  t.after(() => app.close());
  const host = `127.0.0.1:${app.http.address().port}`;

  async function client(hello, options) {
    const ws = new WebSocket(`ws://${host}/ws`, options);
    const seen = [];
    const waiters = new Set();
    ws.on('message', (d) => {
      seen.push(JSON.parse(d));
      for (const w of waiters) w();
    });
    await once(ws, 'open');
    // Resolves with the first unread message that matches, dropping those before it.
    const next = (match) => new Promise((resolve, reject) => {
      const check = () => {
        const i = seen.findIndex(match);
        if (i === -1) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(seen.splice(0, i + 1).at(-1));
      };
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${JSON.stringify(seen)}`)), 2000);
      waiters.add(check);
      check();
    });
    const c = { ws, next, send: (m) => ws.send(JSON.stringify(m)), state: (f) => next((m) => m.t === 'state' && f(m)) };
    if (hello) c.send(hello);
    return c;
  }
  return { app, host, client };
}

test('host and guest share one jam, with permissions and reconnect', async (t) => {
  const { client } = await start(t);
  const host = await client({ t: 'create', name: 'Ana' });
  const { code, key } = await host.next((m) => m.t === 'joined');
  const guest = await client({ t: 'join', code, name: '  Bo\u0000  ' });
  const first = await guest.state((m) => m.room.members.length === 2);
  assert.deepEqual(first.room.members.map((m) => m.name), ['Ana', 'Bo']);
  assert.equal(first.you.canControl, false);
  assert.ok(!JSON.stringify(first).includes(key), 'the host key never reaches guests');

  guest.send({ t: 'add', url: '1' });
  const playing = await host.state((m) => m.room.current);
  assert.equal(playing.room.current.title, 'Song 1');

  guest.send({ t: 'pause' });
  assert.match((await guest.next((m) => m.t === 'notice' && m.kind === 'error')).text, /Only the host/);

  host.send({ t: 'guestControls', on: true });
  await guest.state((m) => m.you.canControl);
  guest.send({ t: 'pause' });
  await host.state((m) => m.room.playing === false);

  host.ws.close();
  await guest.state((m) => m.room.members.length === 1);
  const back = await client({ t: 'join', code, name: 'Ana', key });
  assert.equal((await back.state(() => true)).you.isHost, true);
});

const TUNNEL = { headers: { 'cf-ray': 'abc' } };

test('the laptop hosts the main jam, and visitors from the tunnel are guests', async (t) => {
  const { client, host } = await start(t);
  const home = await (await fetch(`http://${host}/api/home`)).json();
  assert.equal(home.local, true);
  assert.deepEqual([home.main.main, home.main.host, home.main.people, home.main.current], [true, null, 0, null]);
  const remote = await (await fetch(`http://${host}/api/home`, TUNNEL)).json();
  assert.equal(remote.local, false);

  const { code } = home.main;
  const friend = await client({ t: 'join', code, name: 'Bo' }, TUNNEL);
  assert.equal((await friend.state(() => true)).you.isHost, false, 'arriving first does not make a friend the host');
  const owner = await client({ t: 'join', code, name: 'Ana' });
  assert.equal((await owner.state(() => true)).you.isHost, true);

  friend.send({ t: 'add', url: '7' });
  await owner.state((m) => m.room.current);
  const jam = await (await fetch(`http://${host}/api/jam/${code}`, TUNNEL)).json();
  assert.deepEqual([jam.host, jam.people, jam.current.title], ['Ana', 2, 'Song 7']);
  assert.ok(!JSON.stringify(jam).includes('Bo'), 'guest names stay inside the jam');
});

test('the host link makes someone the host from anywhere, and guesses do not', async (t) => {
  const { client, app } = await start(t);
  const [code] = app.rooms.keys();
  for (const host of ['', 'x'.repeat(24), 'é'.repeat(24), 5, null]) {
    const guest = await client({ t: 'join', code, name: 'Bo', host }, TUNNEL);
    assert.equal((await guest.state(() => true)).you.isHost, false);
    guest.ws.close();
  }
  const guest = await client({ t: 'join', code, name: 'Ana' }, TUNNEL);
  const { key } = await guest.next((m) => m.t === 'joined');
  const owner = await client({ t: 'join', code, name: 'Ana', key, host: app.hostToken }, TUNNEL);
  const state = await owner.state(() => true);
  assert.equal(state.you.isHost, true, 'also when they were a guest first');
  assert.ok(!JSON.stringify(state).includes(app.hostToken));

  const other = await client({ t: 'create', name: 'Cy' }, TUNNEL);
  const separate = (await other.next((m) => m.t === 'joined')).code;
  const visitor = await client({ t: 'join', code: separate, name: 'Ana', host: app.hostToken }, TUNNEL);
  assert.equal((await visitor.state(() => true)).you.isHost, false, 'it only covers the main jam');
});

test('separate jams are reachable by code but not listed on the home page', async (t) => {
  const { client, host } = await start(t);
  const owner = await client({ t: 'create', name: 'Cy' }, TUNNEL);
  const { code } = await owner.next((m) => m.t === 'joined');
  assert.equal((await owner.state(() => true)).you.isHost, true);
  assert.equal((await (await fetch(`http://${host}/api/jam/${code}`)).json()).host, 'Cy');
  assert.ok(!(await (await fetch(`http://${host}/api/home`)).text()).includes(code));
  assert.equal((await fetch(`http://${host}/api/jam/nope`)).status, 404);
});

test('people in the jam see the public address change', async (t) => {
  const { client, app } = await start(t);
  const owner = await client({ t: 'create', name: 'Ana' });
  assert.equal((await owner.state(() => true)).link.state, 'off');
  app.setLink('opening');
  await owner.state((m) => m.link.state === 'opening');
  app.setLink('ready', 'https://x.test');
  assert.equal((await owner.state((m) => m.link.state === 'ready')).link.url, 'https://x.test');
});

test('playlists are expanded, skipping unavailable songs', async (t) => {
  const { client } = await start(t);
  const host = await client({ t: 'create', name: 'Ana' });
  host.send({ t: 'add', url: 'playlist' });
  await host.next((m) => m.t === 'expand');
  host.send({ t: 'addIds', ids: [1, 2, 13, 4, 'x', -1] });
  assert.equal((await host.next((m) => m.t === 'notice')).text, 'Added 3 songs, skipped 1 (unavailable)');
  await host.next((m) => m.t === 'addDone');
});

test('unknown jams, bad messages and other origins are refused', async (t) => {
  const { client, host } = await start(t);
  const lost = await client({ t: 'join', code: 'nope', name: 'Bo' });
  await lost.next((m) => m.t === 'gone');
  lost.ws.send('not json');
  lost.ws.send('null');
  lost.send({ t: 'constructor' });
  lost.send({ t: 'ping', c: 1 });
  assert.equal((await lost.next((m) => m.t === 'pong')).c, 1);
  await assert.rejects(client(null, { origin: 'https://evil.test' }), /401/);
  assert.equal((await fetch(`http://${host}/../package.json`)).status, 404);
  assert.equal((await fetch(`http://${host}/j/abcd1234`)).status, 200);
});
