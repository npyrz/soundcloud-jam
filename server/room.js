// A single jam. The server is the only owner of this state: clients send
// commands, and every client follows the clock described by `snapshot()`.
import { randomBytes, randomInt } from 'node:crypto';

export const MAX_QUEUE = 200;
export const MAX_MEMBERS = 50;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

// A new track starts slightly in the future so every browser has time to load it.
export const START_LEAD_MS = 1500;
// How long after the expected end we wait before moving on without a "finished" report.
const END_GRACE_MS = 5000;
const EMPTY_PAUSE_MS = 15_000;
const MAX_TRACK_MS = 24 * 60 * 60 * 1000;

const id = (bytes = 6) => randomBytes(bytes).toString('hex');

export function newRoomCode() {
  return Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

export class CommandError extends Error {}

export class Room {
  constructor(code, now = Date.now) {
    this.code = code;
    this.now = now;
    this.members = new Map(); // secret key -> { id, name, isHost, conns:Set }
    this.queue = [];
    this.current = null;
    this.playing = false;
    this.anchorPos = 0;
    this.anchorAt = now();
    this.rev = 0; // bumped on every playback change; stale client reports are ignored
    this.durationMs = 0;
    this.guestControls = false;
    this.done = new Map(); // conn -> 'finish' | 'error', for the current rev
    this.emptySince = now();
  }

  // --- members -------------------------------------------------------------

  join({ key, name, conn }) {
    let member = key ? this.members.get(key) : undefined;
    if (!member) {
      if (this.onlineMembers().length >= MAX_MEMBERS) throw new CommandError('This jam is full.');
      key = randomBytes(18).toString('base64url');
      member = { id: id(), name, isHost: this.members.size === 0, conns: new Set() };
      this.members.set(key, member);
      this.pruneMembers();
    }
    member.name = name;
    member.conns.add(conn);
    this.emptySince = null;
    return { key, member };
  }

  leave(member, conn) {
    member.conns.delete(conn);
    this.done.delete(conn);
    if (this.onlineMembers().length === 0) this.emptySince = this.now();
  }

  // Remember people who dropped out so they can reconnect, but not forever.
  pruneMembers() {
    if (this.members.size <= MAX_MEMBERS * 4) return;
    for (const [key, m] of this.members) {
      if (!m.isHost && m.conns.size === 0) return void this.members.delete(key);
    }
  }

  onlineMembers() {
    return [...this.members.values()].filter((m) => m.conns.size > 0);
  }

  connections() {
    return this.onlineMembers().flatMap((m) => [...m.conns]);
  }

  // --- permissions ---------------------------------------------------------

  canControl(member) {
    return member.isHost || this.guestControls;
  }

  requireControl(member) {
    if (!this.canControl(member)) throw new CommandError('Only the host can do that right now.');
  }

  setGuestControls(member, on) {
    if (!member.isHost) throw new CommandError('Only the host can change guest controls.');
    this.guestControls = Boolean(on);
  }

  // --- playback clock ------------------------------------------------------

  position() {
    return this.playing ? this.anchorPos + (this.now() - this.anchorAt) : this.anchorPos;
  }

  anchor(pos, playing) {
    this.anchorPos = pos;
    this.anchorAt = this.now();
    this.playing = playing;
    this.rev++;
    this.done.clear();
  }

  startNext() {
    this.current = this.queue.shift() ?? null;
    this.durationMs = 0;
    this.anchor(this.current ? -START_LEAD_MS : 0, Boolean(this.current));
  }

  play(member) {
    this.requireControl(member);
    if (!this.current || this.playing) return;
    this.anchor(this.anchorPos, true);
  }

  pause(member) {
    this.requireControl(member);
    if (!this.current || !this.playing) return;
    this.anchor(Math.max(0, this.position()), false);
  }

  seek(member, pos) {
    this.requireControl(member);
    if (!this.current || !Number.isFinite(pos)) return;
    const max = this.durationMs || MAX_TRACK_MS;
    this.anchor(Math.min(Math.max(0, pos), max), this.playing);
  }

  // `itemId` is what the user saw when they clicked, so two people pressing
  // skip at the same moment only skip one song.
  skip(member, itemId) {
    this.requireControl(member);
    if (this.current && this.current.id === itemId) this.startNext();
  }

  // --- queue ---------------------------------------------------------------

  add(member, tracks) {
    const free = MAX_QUEUE - this.queue.length;
    const added = tracks.slice(0, Math.max(0, free)).map((t) => ({
      id: id(),
      url: t.url,
      title: t.title,
      artist: t.artist,
      artwork: t.artwork,
      link: t.link,
      addedBy: { id: member.id, name: member.name },
    }));
    this.queue.push(...added);
    if (!this.current && added.length) this.startNext();
    return added.length;
  }

  remove(member, itemId) {
    const index = this.queue.findIndex((q) => q.id === itemId);
    if (index === -1) return;
    if (this.queue[index].addedBy.id !== member.id) this.requireControl(member);
    this.queue.splice(index, 1);
  }

  // Moves an item to sit before `beforeId`, or to the end when it is null.
  move(member, itemId, beforeId) {
    this.requireControl(member);
    const from = this.queue.findIndex((q) => q.id === itemId);
    if (from === -1 || itemId === beforeId) return;
    const [item] = this.queue.splice(from, 1);
    const to = beforeId ? this.queue.findIndex((q) => q.id === beforeId) : -1;
    this.queue.splice(to === -1 ? this.queue.length : to, 0, item);
  }

  // --- reports from players ------------------------------------------------

  reportDuration(itemId, ms) {
    if (this.current?.id !== itemId || !Number.isFinite(ms) || ms <= 0) return false;
    const next = Math.min(ms, MAX_TRACK_MS);
    if (next <= this.durationMs) return false;
    this.durationMs = next;
    return true;
  }

  reportDone(member, conn, rev, kind) {
    if (rev !== this.rev || !this.current || !this.playing) return false;
    this.done.set(conn, kind === 'error' ? 'error' : 'finish');
    if (member.isHost && kind === 'finish') {
      this.startNext();
      return true;
    }
    return this.advanceIfOver();
  }

  // One person's blocked track or early finish must not cut the song off for
  // everyone, so we move on only when the song is really over for the room.
  advanceIfOver() {
    if (!this.current || !this.playing) return false;
    const conns = this.connections();
    const everyoneDone = conns.length > 0 && conns.every((c) => this.done.has(c));
    const pos = this.position();
    const someoneFinished = [...this.done.values()].includes('finish');
    const atEnd = this.durationMs > 0 && pos >= this.durationMs - 1500;
    const overdue = this.durationMs > 0 && pos >= this.durationMs + END_GRACE_MS;
    if (!(everyoneDone || (someoneFinished && atEnd) || overdue)) return false;
    this.startNext();
    return true;
  }

  // Called about once a second. Returns true when clients need a new snapshot.
  tick() {
    if (this.emptySince !== null) {
      if (this.playing && this.now() - this.emptySince > EMPTY_PAUSE_MS) {
        this.anchor(Math.max(0, this.position()), false);
      }
      return false;
    }
    return this.advanceIfOver();
  }

  // --- view ----------------------------------------------------------------

  snapshot() {
    return {
      code: this.code,
      rev: this.rev,
      playing: this.playing,
      pos: this.anchorPos,
      at: this.anchorAt,
      durationMs: this.durationMs,
      guestControls: this.guestControls,
      current: this.current,
      queue: this.queue,
      members: this.onlineMembers().map(({ id, name, isHost }) => ({ id, name, isHost })),
    };
  }
}
