import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

import { startOrigin } from './origin.mjs';

/**
 * The media flag, proven against a stand-in origin before it is ever switched on
 * for a real player.
 *
 * The stand-in serves a real ranged MP4 over a query string that looks like a
 * signature and must arrive byte for byte, plus one HTML response from a media
 * host to prove the body is never touched.
 *
 * Run: node tests/rw/media.mjs
 */

process.env.XSAFE_DATA_DIR = '/tmp/xsafe-rw-media';
process.env.XSAFE_CONFIGS_DIR = '/tmp/xsafe-rw-media-configs';
// The stand-in is on 127.0.0.1; the flag's host list is what has to match.
process.env.XSAFE_RW_MEDIA = '1';
process.env.XSAFE_RW_MEDIA_EXTRA_HOSTS = '^127\\.0\\.0\\.1$';

fs.rmSync('/tmp/xsafe-rw-media', { recursive: true, force: true });

const { createWorkerApp } = await import('../../src/worker.js');
const { SessionStore } = await import('../../src/store.js');

const origin = await startOrigin();
const store = await new SessionStore({ dir: '/tmp/xsafe-rw-media', config: 'direct' }).load();
const session = store.create({ label: 'media' });
const app = createWorkerApp({ configId: 'direct', store, base: '/direct', internalToken: '' });
const server = http.createServer((req, res) => app(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const site = `http://127.0.0.1:${port}/direct/${session.hash}/rw/http/127.0.0.1:${origin.port}`;
const size = fs.statSync('tests/rw/fixtures/sample.mp4').size;

const results = [];
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    results.push({ name, ok: true });
  } catch (err) {
    console.log(`FAIL ${name}: ${err.message}`);
    results.push({ name, ok: false, error: err.message });
  }
}

const get = (path, options = {}) => fetch(`${site}${path}`, { redirect: 'manual', ...options });

// A signed-looking query: order, case and encoding all matter.
const signature = 'expire=1767225600&ei=abcDEF123&ip=0.0.0.0&id=o-AGb3&itag=18&source=youtube&requiressl=yes&mh=xy&mm=31&mn=sn-abc&ms=au&mv=m&mvi=3&pl=20&sig=AOq0QJ8wRgIhAJ&lsparams=mh,mm&lsig=AG3C_xAwRQIg';

const full = await get(`/videoplayback?${signature}`);
check('media URL returns 200', () => assert.equal(full.status, 200));
check('signed query arrives byte for byte', () => assert.equal(origin.lastQuery, `?${signature}`));
const fullBytes = Buffer.from(await full.arrayBuffer());
check('whole body is the file', () => assert.equal(fullBytes.length, size));
check('accept-ranges is kept', () => assert.equal(full.headers.get('accept-ranges'), 'bytes'));
check('etag is kept', () => assert.equal(full.headers.get('etag'), '"media-standin"'));

const ranged = await get(`/videoplayback?${signature}`, { headers: { range: 'bytes=1000-1499' } });
const rangedBytes = Buffer.from(await ranged.arrayBuffer());
check('range returns 206', () => assert.equal(ranged.status, 206));
check('range returns exactly 500 bytes', () => assert.equal(rangedBytes.length, 500));
check('content-range is exact', () => assert.equal(ranged.headers.get('content-range'), `bytes 1000-1499/${size}`));
check('signed query still byte for byte', () => assert.equal(origin.lastQuery, `?${signature}`));

const openEnded = await get(`/videoplayback?${signature}`, { headers: { range: 'bytes=5000-' } });
check('open-ended range returns 206', () => assert.equal(openEnded.status, 206));
check('open-ended content-range is exact', () =>
  assert.equal(openEnded.headers.get('content-range'), `bytes 5000-${size - 1}/${size}`));

const head = await fetch(`${site}/videoplayback?${signature}`, { method: 'HEAD' });
check('head request answers with the length', () => assert.equal(head.headers.get('content-length'), String(size)));

// The redirect chain a media request starts with must keep the query.
const redirect = await get(`/videoplayback?redirect=1&${signature}`);
check('media redirect answers 302', () => assert.equal(redirect.status, 302));
const location = redirect.headers.get('location') || '';
check('redirect location keeps the signature', () => assert.equal(location, `/direct/${session.hash}/rw/http/127.0.0.1:${origin.port}/videoplayback2?redirect=1&${signature}`));

const followed = await fetch(`http://127.0.0.1:${port}${location}`, { headers: { range: 'bytes=0-99' } });
check('following the redirect returns 206', () => assert.equal(followed.status, 206));
check('the signature survives the redirect', () => assert.equal(origin.lastQuery, `?redirect=1&${signature}`));

// A media host serving a document: the flag must not rewrite it either.
const documentResponse = await get('/media-document');
const documentBody = await documentResponse.text();
check('a media host document is not rewritten', () => assert.equal(documentBody, '<!doctype html><title>media document</title><p>untouched</p>'));
check('a media host document has no shim', () => assert.doesNotMatch(documentBody, /_xsafe/));

server.close();
await origin.close();
await store.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.error}`);
  process.exit(1);
}
process.exit(0);
