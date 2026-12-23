// A single jam. The server is the only owner of this state: clients send
// commands, and every client follows the clock described by `snapshot()`.
import { randomBytes, randomInt } from 'node:crypto';

export const MAX_QUEUE = 200;
export const MAX_MEMBERS = 50;
const MAX_TABS = 5; // connections per person
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

// A new track starts slightly in the future so every browser has time to load it.
export const START_LEAD_MS = 1500;
// How long after the expected end we wait before moving on without a "finished" report.
const END_GRACE_MS = 5000;
const EMPTY_PAUSE_MS = 15_000;
// One guest's word on how long a song is only counts once others have had time to load it.
const LONE_REPORT_MS = 10_000;
const MAX_TRACK_MS = 24 * 60 * 60 * 1000;

const id = (bytes = 6) => randomBytes(bytes).toString('hex');

export function newRoomCode() {
  return Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

export class CommandError extends Error {}

export class Room {
  // The main jam is the one shown on the home page. It lasts as long as the server.
  constructor(code, { now = Date.now, main = false } = {}) {
    this.code = code;
    this.main = main;
    this.now = now;
    this.members = new Map(); // secret key -> { id, name, isHost, conns:Set }
    this.queue = [];
    this.current = null;
    this.playing = false;
    this.anchorPos = 0;
    this.anchorAt = now();
    this.rev = 0; // bumped on every playback change; stale client reports are ignored
    this.durationMs = 0;
    this.durations = new Map(); // member -> length they reported for the current song
    this.songSince = now();
    this.guestControls = false;
    this.done = new Map(); // conn -> 'finish' | 'error', for the current rev
    this.emptySince = now();
  }

  // --- members -------------------------------------------------------------

  join({ key, name, conn, host = false }) {
    let member = key ? this.members.get(key) : undefined;
    if (!member) {
      if (!host && this.onlineMembers().length >= MAX_MEMBERS) throw new CommandError('This jam is full.');
      key = randomBytes(18).toString('base64url');
      member = { id: id(), name, isHost: host, conns: new Set() };
      this.members.set(key, member);
      this.pruneMembers();
    }
    if (member.conns.size >= MAX_TABS) throw new CommandError('You have this jam open in too many tabs.');
    if (host) member.isHost = true; // a guest who later opens the host link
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
    this.durations.clear();
    this.songSince = this.now();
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

  // The host's figure wins. Without one, take the middle of what everyone says,
  // so a single guest can't make a song look over or endless.
  reportDuration(member, itemId, ms) {
    if (this.current?.id !== itemId || !Number.isFinite(ms) || ms <= 0) return;
    this.durations.set(member, Math.min(ms, MAX_TRACK_MS));
    const sorted = [...this.durations.values()].sort((a, b) => a - b);
    const host = [...this.durations].find(([m]) => m.isHost)?.[1];
    this.durationMs = host ?? sorted[Math.floor(sorted.length / 2)];
  }

  durationTrusted() {
    if (!this.durationMs) return false;
    const reporters = [...this.durations.keys()];
    return (
      reporters.some((m) => m.isHost) ||
      reporters.length > 1 ||
      this.onlineMembers().length === 1 ||
      this.now() - this.songSince > LONE_REPORT_MS
    );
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
    const known = this.durationTrusted();
    const atEnd = known && pos >= this.durationMs - 1500;
    const overdue = known && pos >= this.durationMs + END_GRACE_MS;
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

  // What someone sees before they join.
  summary() {
    const online = this.onlineMembers();
    const host = online.find((m) => m.isHost) ?? [...this.members.values()].find((m) => m.isHost);
    const { title, artist, artwork } = this.current ?? {};
    return {
      code: this.code,
      main: this.main,
      host: host?.name ?? null,
      people: online.length,
      playing: this.playing,
      current: this.current ? { title, artist, artwork } : null,
    };
  }

  snapshot() {
    return {
      code: this.code,
      main: this.main,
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
