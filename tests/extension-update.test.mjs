import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, releaseBuild, latestFromRelease, latestFromVersionFile, createUpdateChecker, RELEASE_API, VERSION_FILE, UPDATE_KEY } from '../public/extension-update.js';

function fakeArea() {
  const data = {};
  return {
    data,
    async get(key) { return key in data ? { [key]: structuredClone(data[key]) } : {}; },
    async set(items) { Object.assign(data, structuredClone(items)); },
  };
}

const release = (version, extra = {}) => ({
  html_url: 'https://github.com/clam314/LiteNav/releases/tag/extension-latest', published_at: '2026-11-27T02:51:56Z',
  assets: [
    { name: `litenav-extension-${version}.zip`, browser_download_url: `https://example.test/litenav-extension-${version}.zip` },
    { name: 'litenav-extension.zip', browser_download_url: 'https://example.test/litenav-extension.zip' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.test/SHA256SUMS.txt' },
  ],
  ...extra,
});

test('versions compare number by number', () => {
  assert.equal(compareVersions('0.1.0.10', '0.1.0.9'), 1);
  assert.equal(compareVersions('0.1.0.1', '0.1.0.1'), 0);
  assert.equal(compareVersions('0.1.0', '0.1.0.0'), 0);
  assert.equal(compareVersions('0.2.0.1', '0.10.0.1'), -1);
  assert.equal(releaseBuild('0.1.0.4'), true);
  assert.equal(releaseBuild('0.1.0'), false, 'built by hand');
});

test('the release names its version through the numbered zip', () => {
  assert.deepEqual(latestFromRelease(release('0.1.0.7')), {
    version: '0.1.0.7', zipUrl: 'https://example.test/litenav-extension.zip',
    pageUrl: 'https://github.com/clam314/LiteNav/releases/tag/extension-latest', publishedAt: '2026-11-27T02:51:56Z',
  });
  assert.equal(latestFromRelease({ assets: [{ name: 'other.zip' }] }), null);
  assert.equal(latestFromRelease(null), null);
});

// GitHub from before there was a version file, or where only its API is reachable.
const apiOnly = (answer) => async (url, options) => (url === VERSION_FILE ? new Response('404: Not Found', { status: 404 }) : answer(url, options));

test('the version file is asked, and the API only when it cannot be read', async () => {
  const calls = [];
  let file = () => new Response('{"version":"0.1.0.9","publishedAt":"2026-12-25T02:00:00Z"}');
  const checker = createUpdateChecker({ area: fakeArea(), currentVersion: '0.1.0.3', fetchImpl: async (url, options) => {
    calls.push(url);
    assert.ok(options.signal, 'a request never hangs');
    return url === VERSION_FILE ? file() : new Response(JSON.stringify(release('0.1.0.8')));
  } });
  const status = await checker.check();
  assert.deepEqual(calls, [VERSION_FILE], 'the limited API is left alone');
  assert.deepEqual([status.available, status.error, status.latest], [true, null, {
    version: '0.1.0.9', publishedAt: '2026-12-25T02:00:00Z',
    zipUrl: 'https://github.com/clam314/LiteNav/releases/download/extension-latest/litenav-extension.zip',
    pageUrl: 'https://github.com/clam314/LiteNav/releases/tag/extension-latest',
  }]);
  for (const unreadable of [() => { throw new TypeError('Failed to fetch'); }, () => new Response('', { status: 404 }), () => new Response('<html>'), () => new Response('{"version":"9"}')]) {
    file = unreadable;
    calls.length = 0;
    assert.equal((await checker.check({ force: true })).latest.version, '0.1.0.8');
    assert.deepEqual(calls, [VERSION_FILE, RELEASE_API]);
  }
  assert.equal(latestFromVersionFile(null), null);
  assert.equal(latestFromVersionFile({ version: '0.1.0' }), null);
});

test('a newer published build is offered; checks are kept for a day unless forced', async () => {
  const area = fakeArea();
  let time = Date.parse('2026-11-27T08:00:00Z');
  const calls = [];
  let published = '0.1.0.5';
  const checker = createUpdateChecker({ area, currentVersion: '0.1.0.3', now: () => time,
    fetchImpl: apiOnly(async (url, options) => { calls.push([url, options.headers.Accept]); return new Response(JSON.stringify(release(published))); }) });
  assert.deepEqual(await checker.status(), { current: '0.1.0.3', releaseBuild: true, checkedAt: null, error: null, latest: null, available: false });
  const first = await checker.check();
  assert.deepEqual([first.available, first.latest.version, calls.length], [true, '0.1.0.5', 1]);
  assert.deepEqual(calls[0], [RELEASE_API, 'application/vnd.github+json']);
  time += 60 * 60 * 1000;
  await checker.check();
  assert.equal(calls.length, 1, 'asked at most once a day');
  published = '0.1.0.6';
  assert.equal((await checker.check({ force: true })).latest.version, '0.1.0.6');
  assert.equal(calls.length, 2);
  // Same version: nothing to offer.
  published = '0.1.0.3';
  assert.equal((await checker.check({ force: true })).available, false);
});

test('a build made by hand is never told to update; failures keep what was known', async () => {
  const area = fakeArea();
  const handmade = createUpdateChecker({ area, currentVersion: '0.1.0', fetchImpl: apiOnly(async () => new Response(JSON.stringify(release('0.1.0.9')))) });
  const status = await handmade.check();
  assert.deepEqual([status.releaseBuild, status.latest.version, status.available], [false, '0.1.0.9', false]);

  const known = fakeArea();
  let fail = null;
  const checker = createUpdateChecker({ area: known, currentVersion: '0.1.0.1', fetchImpl: apiOnly(async () => { if (fail) return fail(); return new Response(JSON.stringify(release('0.1.0.2'))); }) });
  await checker.check();
  fail = () => { throw new TypeError('Failed to fetch'); };
  const offline = await checker.check({ force: true });
  assert.deepEqual([offline.error, offline.latest.version, offline.available], ['无法连接 GitHub', '0.1.0.2', true]);
  fail = () => new Response('{}', { status: 403 });
  assert.match((await checker.check({ force: true })).error, /限制/);
  fail = () => new Response('{}', { status: 404 });
  const gone = await checker.check({ force: true });
  assert.deepEqual([gone.error, gone.latest, gone.available], [null, null, false]);
  assert.ok(known.data[UPDATE_KEY].checkedAt);
});
