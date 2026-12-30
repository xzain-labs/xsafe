/**
 * Media hosts, behind a flag.
 *
 * A player's media is not a document. `googlevideo.com` URLs are signed, host
 * mapped and served in byte ranges, so the only safe treatment is: keep the
 * query string exactly as it arrived (the signature is part of it), forward
 * `Range` and `If-Range`, return the 206 and its `Content-Range` untouched, and
 * never look at the body. The same goes for the redirect chain a media request
 * starts with, and for the static hosts a player pulls its images and modules
 * from.
 *
 * Off by default: the engine streams and preserves those responses already, and
 * this flag is what makes the guarantee explicit and testable before it is ever
 * relied on for a real player.
 */

const MEDIA_HOSTS = [
  /(?:^|\.)googlevideo\.com$/i,
  /(?:^|\.)ytimg\.com$/i,
  /(?:^|\.)ggpht\.com$/i,
  /(?:^|\.)googleusercontent\.com$/i,
  /(?:^|\.)youtube-nocookie\.com$/i,
];

function extraHosts() {
  const raw = process.env.XSAFE_RW_MEDIA_EXTRA_HOSTS || '';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return new RegExp(entry, 'i');
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function mediaEnabled() {
  return process.env.XSAFE_RW_MEDIA === '1';
}

export function isMediaHost(host) {
  const value = String(host || '').replace(/:\d+$/, '');
  if (!value) return false;
  const patterns = MEDIA_HOSTS.concat(extraHosts());
  return patterns.some((pattern) => pattern.test(value));
}

/** Media is only media when the flag is on. */
export function isMediaTarget(target) {
  if (!mediaEnabled()) return false;
  try {
    return isMediaHost(new URL(target).hostname);
  } catch {
    return false;
  }
}

/** Response headers a media response must keep exactly as they came. */
export const MEDIA_PASSTHROUGH_HEADERS = [
  'accept-ranges',
  'content-range',
  'content-length',
  'content-type',
  'content-encoding',
  'etag',
  'last-modified',
  'cache-control',
];
