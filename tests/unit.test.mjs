import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  newSessionHash,
  isSessionHash,
  isConfigId,
  slugify,
  safeEqual,
  normaliseTarget,
  hostOf,
} from '../src/util.js';
import { SessionStore } from '../src/store.js';
import { listConfigs } from '../src/router.js';
import { CookieJar, domainMatches, pathMatches } from '../src/cookies.js';
import { uvConfigScript } from '../src/uv.js';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `xsafe-${name}-`));
}

test('session hashes are 128-bit, lowercase base32 and unique', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) {
    const hash = newSessionHash();
    assert.match(hash, /^[a-z2-7]{26}$/);
    assert.equal(isSessionHash(hash), true);
    seen.add(hash);
  }
  assert.equal(seen.size, 500);
});

test('session hash validation rejects junk', () => {
  for (const bad of ['', 'abc', 'has space', '../etc', 'ABC12345678', 'a'.repeat(65), null, undefined]) {
    assert.equal(isSessionHash(bad), false, `expected ${String(bad)} to be rejected`);
  }
  assert.equal(isSessionHash('a'.repeat(20)), true);
});

test('config ids come from file names and stay routable', () => {
  assert.equal(slugify('us-21.conf'), 'us-21');
  assert.equal(slugify('DE Frankfurt.conf'), 'de-frankfurt');
  assert.equal(slugify('  weird__name.conf '), 'weird-name');
  assert.equal(isConfigId('us-21'), true);
  assert.equal(isConfigId('US 21'), false);
  assert.equal(isConfigId('-bad'), false);
});

test('address bar input becomes a target URL', () => {
  assert.equal(normaliseTarget('example.com'), 'https://example.com');
  assert.equal(normaliseTarget('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normaliseTarget('localhost:3000'), 'http://localhost:3000');
  assert.equal(normaliseTarget('instinct proxy'), 'https://duckduckgo.com/?q=instinct%20proxy');
  assert.equal(normaliseTarget('   '), '');
  assert.equal(hostOf('https://duckduckgo.com/?q=1'), 'duckduckgo.com');
});

test('constant time compare only accepts identical non-empty values', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

test('per-session ultraviolet config carries config and session', () => {
  const script = uvConfigScript({ base: '/us-21', session: 'a'.repeat(26) });
  assert.match(script, /prefix: "\/us-21\/a{26}\/service\/"/);
  assert.match(script, /handler: "\/us-21\/a{26}\/uv\/uv.handler.js"/);
  assert.match(script, /sw: "\/us-21\/a{26}\/uv\/uv.sw.js"/);
  assert.match(script, /construct: function \(core\)/);
  assert.match(script, /_cookies/);
});

test('config discovery reads the configs directory and its metadata', async () => {
  const dir = tmpDir('configs');
  await fsp.writeFile(path.join(dir, 'us-21.conf'), '[Interface]\nPrivateKey = redacted\n');
  await fsp.writeFile(path.join(dir, 'de-1.conf'), '[Interface]\nPrivateKey = redacted\n');
  await fsp.writeFile(path.join(dir, 'de-1.json'), JSON.stringify({ label: 'Frankfurt', expectIp: '1.2.3.4', expectCountry: 'DE' }));
  await fsp.writeFile(path.join(dir, 'notes.txt'), 'ignore me');

  const configs = listConfigs(dir);
  assert.deepEqual(configs.map((c) => c.id), ['de-1', 'us-21']);
  assert.equal(configs[0].label, 'Frankfurt');
  assert.equal(configs[0].expectCountry, 'DE');
  assert.equal(configs[1].label, 'us-21');
});

test('session store persists, reloads and enforces lifecycle', async () => {
  const dir = tmpDir('store');
  const store = await new SessionStore({ dir, config: 'us-21' }).load();

  const session = store.create({ label: 'work' });
  assert.match(session.hash, /^[a-z2-7]{26}$/);
  assert.equal(store.active(session.hash).label, 'work');

  store.touch(session.hash, { host: 'example.com' });
  store.addHistory(session.hash, { url: 'https://example.com/a?b=1' });
  store.recordConnection(session.hash);
  store.recordBytes(session.hash, { bytesUp: 100, bytesDown: 900 });

  const summary = store.summary().find((s) => s.hash === session.hash);
  assert.equal(summary.stats.requests, 1);
  assert.equal(summary.stats.connects, 1);
  assert.equal(summary.stats.bytesDown, 900);
  assert.equal(summary.topHosts[0].host, 'example.com');

  await store.flush();
  const file = path.join(dir, 'sessions-us-21.json');
  assert.ok(fs.existsSync(file));
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  const reloaded = await new SessionStore({ dir, config: 'us-21' }).load();
  const again = reloaded.get(session.hash);
  assert.equal(again.stats.bytesUp, 100);
  assert.equal(again.history[0].host, 'example.com');
  assert.equal(again.history[0].path, '/a?b=1');

  reloaded.revoke(session.hash);
  assert.equal(reloaded.active(session.hash), null);
  assert.equal(reloaded.get(session.hash).revoked, true);

  assert.equal(reloaded.remove(session.hash), true);
  assert.equal(reloaded.get(session.hash), null);
  await reloaded.close();
});

test('history is bounded so one noisy session cannot grow forever', async () => {
  const dir = tmpDir('history');
  const store = await new SessionStore({ dir, config: 'us-21' }).load();
  const session = store.create({});
  for (let i = 0; i < 620; i += 1) {
    store.addHistory(session.hash, { url: `https://example.com/${i}` });
  }
  assert.equal(store.get(session.hash).history.length, 500);
  await store.close();
});

test('cookie jar follows domain, path and secure rules', () => {
  assert.equal(domainMatches('www.example.com', '.example.com'), true);
  assert.equal(domainMatches('example.com', 'example.com'), true);
  assert.equal(domainMatches('badexample.com', 'example.com'), false);
  assert.equal(pathMatches('/a/b', '/a'), true);
  assert.equal(pathMatches('/ab', '/a'), false);

  const jar = CookieJar.from([]);
  jar.set({ name: 'a', value: '1', domain: 'example.com', path: '/' });
  jar.set({ name: 'b', value: '2', domain: 'example.com', path: '/admin' });
  jar.set({ name: 'c', value: '3', domain: 'example.com', path: '/', secure: true });

  assert.deepEqual(jar.matching('https://example.com/').map((c) => c.name).sort(), ['a', 'c']);
  assert.deepEqual(jar.matching('http://example.com/').map((c) => c.name), ['a']);
  assert.deepEqual(jar.matching('https://example.com/admin/x').map((c) => c.name).sort(), ['a', 'b', 'c']);
  assert.equal(jar.header('http://example.com/'), 'a=1');
});

test('set-cookie headers land in the jar and replay as a Cookie header', () => {
  const jar = CookieJar.from([]);
  jar.addSetCookie(['sid=abc123; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/; Max-Age=3600'], 'https://example.com/login');
  assert.equal(jar.size, 2);
  assert.equal(jar.header('https://example.com/'), 'sid=abc123; theme=dark');
  assert.equal(jar.toJSON().find((c) => c.name === 'sid').httpOnly, true);
});

test('expired cookies are pruned and replaced by name', () => {
  const jar = CookieJar.from([]);
  jar.set({ name: 'sid', value: 'old', domain: 'example.com', path: '/' });
  jar.set({ name: 'sid', value: 'new', domain: 'example.com', path: '/' });
  assert.equal(jar.size, 1);
  assert.equal(jar.header('https://example.com/'), 'sid=new');

  jar.set({ name: 'gone', value: 'x', domain: 'example.com', path: '/', expires: '2000-01-01T00:00:00.000Z' });
  assert.equal(jar.matching('https://example.com/').some((c) => c.name === 'gone'), false);
});
