// Turns a pasted SoundCloud link into something the widget can play, using
// SoundCloud's public oEmbed endpoint (no API key needed).
const OEMBED = 'https://soundcloud.com/oembed';
const HOSTS = new Set(['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com']);
const CACHE_MAX = 1000;
const cache = new Map();

export class LinkError extends Error {}

export function parseLink(input) {
  // Phone share sheets often paste text around the link, so look for the URL inside it.
  const match = /(?<![\w./-])(?:https?:\/\/)?(?:[a-z]+\.)?soundcloud\.com\/[^\s<>"]+/i.exec(String(input ?? ''));
  if (!match) throw new LinkError("That doesn't look like a SoundCloud link.");
  let url;
  try {
    url = new URL(/^https?:/i.test(match[0]) ? match[0] : `https://${match[0]}`);
  } catch {
    throw new LinkError("That doesn't look like a SoundCloud link.");
  }
  if (!HOSTS.has(url.hostname)) throw new LinkError("That doesn't look like a SoundCloud link.");
  url.protocol = 'https:';
  return url.href;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

export function parseOembed(data, sourceUrl) {
  const src = /src="([^"]+)"/.exec(data?.html ?? '')?.[1]?.replaceAll('&amp;', '&');
  const target = src ? new URL(src).searchParams.get('url') : null;
  if (!target) throw new LinkError("SoundCloud doesn't allow that link to be played here.");
  const api = new URL(target);
  const [, type, id] = /^\/(tracks|playlists|users)\/(?:soundcloud(?::|%3A)\w+(?::|%3A))?(\d+)$/i.exec(api.pathname) ?? [];
  if (api.hostname !== 'api.soundcloud.com' || !id) {
    throw new LinkError("SoundCloud doesn't allow that link to be played here.");
  }
  if (type === 'users') throw new LinkError('That link is a profile. Paste a track or playlist link instead.');

  const secret = /^[\w-]{1,64}$/.exec(api.searchParams.get('secret_token') ?? '')?.[0];
  const artist = str(data.author_name, 200);
  let title = str(data.title, 300) || 'Untitled';
  if (artist && title.endsWith(` by ${artist}`)) title = title.slice(0, -` by ${artist}`.length) || title;
  const artwork = str(data.thumbnail_url, 500);
  return {
    kind: type === 'tracks' ? 'track' : 'playlist',
    url: `https://api.soundcloud.com/${type}/${id}${secret ? `?secret_token=${secret}` : ''}`,
    title,
    artist,
    artwork: /^https:\/\/[\w.-]+\.sndcdn\.com\//.test(artwork) ? artwork : '',
    link: sourceUrl,
  };
}

async function oembed(url, link) {
  const hit = cache.get(url);
  if (hit) return hit;
  let res;
  try {
    res = await fetch(`${OEMBED}?${new URLSearchParams({ format: 'json', url })}`, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new LinkError("Couldn't reach SoundCloud. Try again in a moment.");
  }
  if (res.status === 429 || res.status >= 500) throw new LinkError('SoundCloud is busy. Try again in a moment.');
  if (!res.ok) throw new LinkError("SoundCloud couldn't find that, or it's private.");
  const parsed = parseOembed(await res.json(), link);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(url, parsed);
  return parsed;
}

export const resolveLink = (input) => {
  const url = parseLink(input);
  return oembed(url, url);
};

export const resolveTrackId = (trackId) => oembed(`https://api.soundcloud.com/tracks/${trackId}`, '');
