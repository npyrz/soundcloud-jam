// Drives SoundCloud's embedded player so it follows the server's clock.
//
// Widget events never become jam commands. They only tell us what this browser
// is doing, so programmatic seeks can't echo back and move everyone else.

const WIDGET = 'https://w.soundcloud.com/player/';
const OPTIONS = {
  auto_play: false,
  visual: false,
  show_artwork: true,
  show_comments: false,
  show_teaser: false,
  hide_related: true,
  buying: false,
  sharing: false,
  download: false,
};

const HARD_DRIFT_MS = 1000; // re-seek if we wander this far while playing
const TIGHT_DRIFT_MS = 300; // right after a start or seek we aim tighter
const SETTLE_MS = 1500; // ignore drift while audio is still buffering
const BLOCKED_AFTER_MS = 5000;

const iframeSrc = (url) =>
  `${WIDGET}?url=${encodeURIComponent(url)}&${Object.entries(OPTIONS).map(([k, v]) => `${k}=${v}`).join('&')}`;

export class JamPlayer {
  // on: { status(text), duration(id, ms), done(rev, kind), preview(isPreview) }
  constructor(mount, serverNow, on) {
    this.mount = mount;
    this.serverNow = serverNow;
    this.on = on;
    this.volume = 80;
    this.room = null;
    this.item = null;
    // Learned: how long a start or seek takes to become audible in this browser.
    this.lead = { start: 400, seek: 500 };
    this.settling = null; // 'start' | 'seek' until we've measured where it landed
    this.localPaused = false;
    this.reset();
    setInterval(() => this.watch(), 1000);
  }

  reset() {
    this.ready = false;
    this.broken = false;
    this.finished = false;
    this.seekTries = 0;
    clearTimeout(this.startTimer);
  }

  expected() {
    const { playing, pos, at } = this.room;
    return playing ? pos + (this.serverNow() - at) : pos;
  }

  apply(room) {
    const previous = this.room;
    this.room = room;
    if (!room.current) {
      if (this.widget && this.item) this.pauseWidget();
      this.item = null;
      this.reset();
      return this.on.status('idle');
    }
    if (room.current.id !== this.item?.id) return this.load(room.current);
    if (room.rev !== previous?.rev) {
      this.finished = false;
      this.seekTries = 0;
      this.sync();
    }
  }

  load(item) {
    this.item = item;
    this.reset();
    this.on.status('loading');
    this.on.preview(false);
    this.quietUntil = Date.now() + 1000;
    if (!this.widget) {
      const frame = document.createElement('iframe');
      frame.allow = 'autoplay; encrypted-media';
      frame.title = 'SoundCloud player';
      frame.src = iframeSrc(item.url);
      this.mount.replaceChildren(frame);
      this.widget = SC.Widget(frame);
      const E = SC.Widget.Events;
      this.widget.bind(E.READY, () => this.onReady(item));
      this.widget.bind(E.PLAY_PROGRESS, (e) => this.onProgress(e.currentPosition));
      this.widget.bind(E.PLAY, () => this.onPlay());
      this.widget.bind(E.PAUSE, () => this.onPause());
      this.widget.bind(E.FINISH, () => this.onFinish());
      this.widget.bind(E.ERROR, () => this.onError());
    } else {
      // Events from the old track keep arriving until this callback runs.
      this.widget.load(encodeURIComponent(item.url), { ...OPTIONS, callback: () => this.onReady(item) });
    }
  }

  onReady(item) {
    if (item !== this.item) return;
    this.ready = true;
    this.widget.setVolume(this.volume);
    this.widget.getDuration((ms) => {
      if (item === this.item && ms > 0) this.on.duration(item.id, ms);
    });
    this.widget.getCurrentSound((sound) => {
      if (item === this.item) this.on.preview(sound?.policy === 'SNIP');
    });
    this.sync();
  }

  // Bring the widget in line with the room.
  sync() {
    clearTimeout(this.startTimer);
    if (!this.ready || this.broken) return;
    if (this.localPaused) return this.on.status('left');
    if (!this.room.playing) {
      this.pauseWidget();
      return this.on.status('paused');
    }
    const untilStart = -this.expected();
    const wait = Math.max(0, untilStart - this.lead.start);
    this.askedAt = Date.now() + wait;
    this.lastProgress = 0;
    if (untilStart > 0) {
      this.pauseWidget();
      this.settling = 'start';
      this.startTimer = setTimeout(() => this.widget.play(), wait);
      this.settleUntil = Date.now() + wait + SETTLE_MS;
    } else {
      this.seek();
      this.widget.play();
    }
  }

  seek() {
    const target = this.expected() + this.lead.seek;
    this.settleUntil = Date.now() + SETTLE_MS;
    // Seeking past the end would count as finishing the song.
    if (this.room.durationMs && target > this.room.durationMs - 500) return;
    this.lastSeek = Date.now();
    this.settling = 'seek';
    this.widget.seekTo(Math.max(0, target));
  }

  pauseWidget() {
    this.quietUntil = Date.now() + 1000;
    this.widget.pause();
  }

  onProgress(position) {
    if (!this.ready || this.finished || this.broken || !this.room.current) return;
    const now = Date.now();
    if (!this.room.playing) {
      // Someone pressed play inside the SoundCloud player while the jam is paused.
      if (now > this.quietUntil) this.pauseWidget();
      return;
    }
    if (this.localPaused) return;
    this.lastProgress = now;
    if (now < this.settleUntil || now - (this.lastCheck ?? 0) < 250) return;
    this.lastCheck = now;

    const drift = position - this.expected();
    if (this.settling) {
      const kind = this.settling;
      this.settling = null;
      this.lead[kind] = Math.min(3000, Math.max(0, this.lead[kind] - drift));
      if (Math.abs(drift) > TIGHT_DRIFT_MS && this.seekTries++ < 3) return this.seek();
    } else if (Math.abs(drift) > HARD_DRIFT_MS && (this.seekTries < 3 || now - this.lastSeek > 10_000)) {
      this.seekTries++;
      return this.seek();
    }
    this.on.status(Math.abs(drift) <= HARD_DRIFT_MS ? 'synced' : 'syncing', drift);
  }

  onPlay() {
    if (!this.localPaused || !this.ready) return;
    this.localPaused = false;
    this.sync();
  }

  // A pause we didn't ask for means this listener paused in the SoundCloud
  // player. That only affects them. SoundCloud also sends one just before
  // "finish", so wait a moment to tell the two apart.
  onPause() {
    if (!this.ready || !this.room.playing || Date.now() < this.quietUntil || this.expected() < 0) return;
    const { rev } = this.room;
    setTimeout(() => {
      if (this.finished || this.broken || rev !== this.room.rev || !this.room.playing) return;
      this.widget.isPaused((paused) => {
        if (!paused || this.finished || rev !== this.room.rev) return;
        this.localPaused = true;
        this.on.status('left');
      });
    }, 500);
  }

  onFinish() {
    if (!this.ready || this.finished || !this.room.playing) return;
    this.finished = true;
    this.on.done(this.room.rev, 'finish');
  }

  onError() {
    if (!this.item || this.broken) return;
    this.broken = true;
    this.on.status('broken');
    const { rev } = this.room;
    // Leave the message up long enough to read before the jam moves on.
    setTimeout(() => rev === this.room.rev && this.on.done(rev, 'error'), 2500);
  }

  // Call from a click, so the browser counts it as permission to play audio.
  rejoin() {
    this.localPaused = false;
    this.seekTries = 0;
    if (this.room?.current) this.sync();
  }

  setVolume(volume) {
    this.volume = volume;
    if (this.ready) this.widget.setVolume(volume);
  }

  // Browsers can refuse to start audio without telling us, so notice silence.
  watch() {
    if (!this.ready || !this.room?.playing || this.finished || this.broken || this.localPaused) return;
    if (Date.now() - Math.max(this.askedAt, this.lastProgress) > BLOCKED_AFTER_MS) this.on.status('blocked');
  }
}

// Reads the track IDs in a playlist with a throwaway, silent widget.
export function readPlaylist(url) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.className = 'offscreen';
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.src = iframeSrc(url);
    document.body.append(frame);
    const finish = (settle, value) => {
      clearTimeout(timer);
      frame.remove();
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('timeout')), 15_000);
    const widget = SC.Widget(frame);
    widget.bind(SC.Widget.Events.READY, () =>
      widget.getSounds((sounds) => finish(resolve, (sounds ?? []).map((s) => s?.id).filter(Boolean))),
    );
  });
}
