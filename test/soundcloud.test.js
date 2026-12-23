import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, parseOembed } from '../server/soundcloud.js';

const embed = (target, extra = {}) => ({
  title: 'Flickermood by Forss',
  author_name: 'Forss',
  thumbnail_url: 'https://i1.sndcdn.com/artworks-1-t500x500.jpg',
  html: `<iframe src="https://w.soundcloud.com/player/?visual=true&url=${encodeURIComponent(target)}&show_artwork=true"></iframe>`,
  ...extra,
});

test('accepts the link shapes people actually paste', () => {
  assert.equal(parseLink('https://soundcloud.com/forss/flickermood?si=1'), 'https://soundcloud.com/forss/flickermood?si=1');
  assert.equal(parseLink('soundcloud.com/forss/flickermood'), 'https://soundcloud.com/forss/flickermood');
  assert.equal(parseLink('Listen to this https://on.soundcloud.com/abcde now'), 'https://on.soundcloud.com/abcde');
});

test('rejects other sites', () => {
  for (const bad of ['', null, 'hello', 'https://example.com/a', 'https://soundcloud.com.evil.test/a', 'https://evilsoundcloud.com/a']) {
    assert.throws(() => parseLink(bad), /doesn't look like/, String(bad));
  }
});

test('reads tracks, private tracks and playlists', () => {
  const track = parseOembed(embed('https://api.soundcloud.com/tracks/293'), 'link');
  assert.deepEqual(
    [track.kind, track.url, track.title, track.artist],
    ['track', 'https://api.soundcloud.com/tracks/293', 'Flickermood', 'Forss'],
  );
  assert.equal(
    parseOembed(embed('https://api.soundcloud.com/tracks/293?secret_token=s-abc'), '').url,
    'https://api.soundcloud.com/tracks/293?secret_token=s-abc',
  );
  assert.equal(parseOembed(embed('https://api.soundcloud.com/playlists/18'), '').kind, 'playlist');
});

test('rejects profiles and drops untrusted artwork', () => {
  assert.throws(() => parseOembed(embed('https://api.soundcloud.com/users/183'), ''), /profile/);
  assert.equal(parseOembed(embed('https://api.soundcloud.com/tracks/1', { thumbnail_url: 'https://evil.test/x.jpg' }), '').artwork, '');
});
