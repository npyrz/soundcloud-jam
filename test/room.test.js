import test from 'node:test';
import assert from 'node:assert/strict';
import { Room, START_LEAD_MS, MAX_QUEUE } from '../server/room.js';

const track = (n) => ({ url: `https://api.soundcloud.com/tracks/${n}`, title: `Song ${n}`, artist: 'A', artwork: '', link: '' });

function setup() {
  let time = 1_000_000;
  const room = new Room('testroom', { now: () => time });
  const [hostConn, guestConn] = [{}, {}];
  const { member: host } = room.join({ name: 'Host', conn: hostConn, host: true });
  const { member: guest, key: guestKey } = room.join({ name: 'Guest', conn: guestConn });
  return { room, host, guest, guestKey, hostConn, guestConn, wait: (ms) => (time += ms) };
}

test('the first song starts after a short lead, then follows the clock', () => {
  const { room, guest, wait } = setup();
  room.add(guest, [track(1), track(2)]);
  assert.equal(room.current.title, 'Song 1');
  assert.equal(room.queue.length, 1);
  assert.equal(room.position(), -START_LEAD_MS);
  wait(START_LEAD_MS + 5000);
  assert.equal(room.position(), 5000);
});

test('pause, seek and resume keep the position', () => {
  const { room, host, wait } = setup();
  room.add(host, [track(1)]);
  wait(START_LEAD_MS + 5000);
  room.pause(host);
  wait(60_000);
  assert.equal(room.position(), 5000);
  room.seek(host, 30_000);
  assert.equal(room.playing, false);
  room.play(host);
  wait(1000);
  assert.equal(room.position(), 31_000);
});

test('guests control playback only when the host allows it', () => {
  const { room, host, guest } = setup();
  room.add(host, [track(1), track(2)]);
  const [item] = room.queue;
  for (const act of [
    () => room.pause(guest),
    () => room.seek(guest, 5),
    () => room.skip(guest, room.current.id),
    () => room.remove(guest, item.id),
    () => room.move(guest, item.id, null),
    () => room.setGuestControls(guest, true),
  ]) assert.throws(act, /Only the host/);
  room.setGuestControls(host, true);
  room.pause(guest);
  assert.equal(room.playing, false);
  assert.throws(() => room.setGuestControls(guest, false), /Only the host/);
});

test('guests can always remove their own songs', () => {
  const { room, host, guest } = setup();
  room.add(host, [track(1)]);
  room.add(guest, [track(2)]);
  room.remove(guest, room.queue[0].id);
  assert.equal(room.queue.length, 0);
});

test('two people skipping at once skips one song', () => {
  const { room, host } = setup();
  room.add(host, [track(1), track(2), track(3)]);
  const { id } = room.current;
  room.skip(host, id);
  room.skip(host, id);
  assert.equal(room.current.title, 'Song 2');
});

test('move puts songs before a given song or at the end', () => {
  const { room, host } = setup();
  room.add(host, [1, 2, 3, 4].map(track));
  const titles = () => room.queue.map((q) => q.title.at(-1)).join('');
  room.move(host, room.queue[2].id, room.queue[0].id);
  assert.equal(titles(), '423');
  room.move(host, room.queue[0].id, null);
  assert.equal(titles(), '234');
});

test('every player reporting the end only advances once', () => {
  const { room, host, guest, hostConn, guestConn } = setup();
  room.add(host, [track(1), track(2), track(3)]);
  const { rev } = room;
  assert.equal(room.reportDone(host, hostConn, rev, 'finish'), true);
  assert.equal(room.reportDone(guest, guestConn, rev, 'finish'), false);
  assert.equal(room.current.title, 'Song 2');
});

test("one listener's blocked or early-ending track doesn't skip it for everyone", () => {
  const { room, host, guest, hostConn, guestConn, wait } = setup();
  room.add(host, [track(1), track(2)]);
  room.reportDuration(host, room.current.id, 200_000);
  wait(30_000);
  assert.equal(room.reportDone(guest, guestConn, room.rev, 'finish'), false);
  assert.equal(room.reportDone(host, hostConn, room.rev, 'error'), true, 'nobody is left playing it');
});

test('the jam moves on when a song is over even if nobody reports it', () => {
  const { room, host, wait } = setup();
  room.add(host, [track(1), track(2)]);
  room.reportDuration(host, room.current.id, 10_000);
  wait(START_LEAD_MS + 12_000);
  assert.equal(room.tick(), false);
  wait(4000);
  assert.equal(room.tick(), true);
  assert.equal(room.current.title, 'Song 2');
});

test("one guest can't end a song early or stretch it by lying about its length", () => {
  const { room, host, guest, guestConn, wait } = setup();
  const third = room.join({ name: 'Third', conn: {} }).member;
  room.add(host, [track(1), track(2)]);
  const { id } = room.current;
  room.reportDuration(guest, id, 1);
  wait(START_LEAD_MS + 3000);
  assert.equal(room.reportDone(guest, guestConn, room.rev, 'finish'), false);
  assert.equal(room.tick(), false);
  room.reportDuration(third, id, 200_000);
  room.reportDuration(host, id, 200_000);
  assert.equal(room.durationMs, 200_000);
  room.reportDuration(guest, id, 9e9);
  assert.equal(room.durationMs, 200_000);
  assert.equal(room.current.title, 'Song 1');
});

test('an empty jam pauses, and reconnecting keeps your identity', () => {
  const { room, host, guest, guestKey, hostConn, guestConn, wait } = setup();
  room.add(host, [track(1)]);
  room.leave(host, hostConn);
  room.leave(guest, guestConn);
  wait(20_000);
  room.tick();
  assert.equal(room.playing, false);
  assert.equal(room.join({ key: guestKey, name: 'Guest', conn: {} }).member.id, guest.id);
  assert.equal(room.join({ key: 'made-up', name: 'X', conn: {} }).member.isHost, false);
});

test('the queue has a limit', () => {
  const { room, host } = setup();
  assert.equal(room.add(host, Array.from({ length: MAX_QUEUE + 5 }, (_, i) => track(i))), MAX_QUEUE);
});
