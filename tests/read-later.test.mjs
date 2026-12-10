import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { addReadLater, pruneReadLater, readLaterLeft } from '../public/read-later.js';
import { createLocalStore, memoryLock } from '../public/local-store.js';
import { mergeDocuments } from '../public/sync-merge.js';
import { createChromeSyncChannel } from '../public/sync-chrome.js';
import { createSyncEngine } from '../public/sync-engine.js';

const seed = JSON.parse(await readFile(new URL('../seed.json', import.meta.url), 'utf8'));
const DAY = 86_400_000;
const at = (text) => new Date(text);

function fakeArea() {
  const data = {};
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return structuredClone(data);
      const result = {};
      for (const key of [].concat(keys)) if (key in data) result[key] = structuredClone(data[key]);
      return result;
    },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
  };
}

function clock(start) {
  let time = Date.parse(start);
  const now = () => new Date(time);
  now.tick = (ms = 1000) => { time += ms; };
  return now;
}

function device(syncArea, now) {
  const area = fakeArea();
  const store = createLocalStore({ area, withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  const engine = createSyncEngine({ store, channel: createChromeSyncChannel({ area: syncArea }), area, withLock: memoryLock(), now });
  const edit = async (change) => {
    now.tick();
    const draft = await store.state();
    change(draft);
    return store.save(draft);
  };
  return { store, engine, edit, now };
}

const urls = (entries) => entries.map((entry) => entry.url);

test('adding a page puts it in front; adding it again moves it up and restarts its countdown', () => {
  let { entries, existed } = addReadLater([], { url: 'example.com/a', title: ' 第一篇 ', icon: 'data:text/html,<b>x</b>' }, { id: 'a', now: at('2026-11-01T00:00:00Z') });
  assert.equal(existed, false);
  assert.deepEqual(entries, [{ id: 'a', url: 'https://example.com/a', title: '第一篇', addedAt: '2026-11-01T00:00:00.000Z' }]);
  ({ entries } = addReadLater(entries, { url: 'https://example.com/b', title: '第二篇', icon: 'https://example.com/i.png' }, { id: 'b', now: at('2026-11-02T00:00:00Z') }));
  assert.deepEqual(urls(entries), ['https://example.com/b', 'https://example.com/a']);
  assert.equal(entries[0].icon, 'https://example.com/i.png');
  assert.equal(addReadLater([], { url: 'https://example.com/c', icon: 'data:image/svg+xml,%3Csvg%3E' }, { id: 'c', now: at('2026-11-02T00:00:00Z') }).entries[0].icon, 'data:image/svg+xml,%3Csvg%3E', 'an inlined picture is kept');
  ({ entries, existed } = addReadLater(entries, { url: 'https://example.com/a/', title: '换了标题' }, { id: 'c', now: at('2026-11-03T00:00:00Z') }));
  assert.equal(existed, true);
  assert.deepEqual(entries.map((entry) => [entry.id, entry.title, entry.addedAt]), [['a', '第一篇', '2026-11-03T00:00:00.000Z'], ['b', '第二篇', '2026-11-02T00:00:00.000Z']]);
  assert.throws(() => addReadLater(entries, { url: 'chrome://settings' }, { id: 'x' }), /网址格式不正确|仅支持/);
});

test('cleanup drops pages added more than the chosen days ago, and only when it is on', () => {
  const entries = [{ id: 'new', addedAt: '2026-11-25T00:00:00.000Z' }, { id: 'old', addedAt: '2026-10-01T00:00:00.000Z' }];
  const now = at('2026-11-30T00:00:00Z');
  assert.deepEqual(pruneReadLater(entries, { readLaterCleanup: true, readLaterDays: 30 }, now).map((entry) => entry.id), ['new']);
  assert.deepEqual(pruneReadLater(entries, { readLaterCleanup: true, readLaterDays: 3 }, now), []);
  assert.equal(pruneReadLater(entries, { readLaterCleanup: false, readLaterDays: 3 }, now).length, 2);
  // Settings from before 稍后读: on, 30 days.
  assert.deepEqual(pruneReadLater(entries, {}, now).map((entry) => entry.id), ['new']);
  const entry = { addedAt: '2026-11-25T00:00:00.000Z' };
  assert.equal(readLaterLeft(entry, { readLaterDays: 30 }, Date.parse('2026-11-25T00:00:00Z')), '30 天后清理');
  assert.equal(readLaterLeft(entry, { readLaterDays: 30 }, Date.parse('2026-12-24T12:00:00Z')), '1 天内清理');
  assert.equal(readLaterLeft(entry, { readLaterCleanup: false }, 0), '');
});

test('the local store keeps 稍后读 for pages and backups that do not know it, and hides expired pages', async () => {
  const now = clock('2026-11-26T08:00:00Z');
  const store = createLocalStore({ area: fakeArea(), withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  let state = await store.state();
  assert.deepEqual(state.readLater, []);
  assert.equal(state.settings.readLaterDays, 30);
  state = await store.save({ ...state, readLater: addReadLater([], { url: 'https://example.com/a' }, { id: 'a', now: now() }).entries });
  assert.deepEqual(urls(state.readLater), ['https://example.com/a']);
  // An older page saves without readLater: it stays.
  const { readLater, ...older } = state;
  assert.equal(readLater.length, 1);
  state = await store.save(older);
  assert.equal(state.readLater.length, 1);
  // 31 days later it is gone, even before the next save.
  now.tick(31 * DAY);
  assert.deepEqual((await store.state()).readLater, []);
  // Turned off, nothing is cleaned.
  now.tick(-31 * DAY);
  state = await store.save({ ...(await store.state()), settings: { ...state.settings, readLaterCleanup: false } });
  now.tick(400 * DAY);
  assert.equal((await store.state()).readLater.length, 1);
});

test('sync merges 稍后读 page by page: added on one device, read on another', async () => {
  const cloud = fakeArea();
  const laptop = device(cloud, clock('2026-11-26T08:00:00Z'));
  const desk = device(cloud, clock('2026-11-26T09:00:00Z'));
  await laptop.edit((state) => { state.readLater = addReadLater(state.readLater, { url: 'https://example.com/one' }, { id: 'one', now: laptop.now() }).entries; });
  await laptop.engine.enable();
  await desk.engine.enable();
  assert.deepEqual(urls((await desk.store.state()).readLater), ['https://example.com/one']);
  // Offline on both: the laptop adds a page, the desk reads the first one.
  await laptop.edit((state) => { state.readLater = addReadLater(state.readLater, { url: 'https://example.com/two' }, { id: 'two', now: laptop.now() }).entries; });
  await desk.edit((state) => { state.readLater = state.readLater.filter((entry) => entry.id !== 'one'); });
  await laptop.engine.run();
  await desk.engine.run();
  await laptop.engine.run();
  for (const side of [laptop, desk]) assert.deepEqual(urls((await side.store.state()).readLater), ['https://example.com/two']);
});

test('a copy without 稍后读 (an older build or server) changes nothing in it', () => {
  const page = { id: 'p', url: 'https://example.com/p', title: '', addedAt: '2026-11-20T00:00:00.000Z' };
  const base = { categories: [], links: [], settings: {}, readLater: [page] };
  const local = { ...base, readLater: [page] };
  const remote = { categories: [], links: [], settings: {} };
  assert.deepEqual(mergeDocuments(base, local, remote).document.readLater, [page]);
  // The same page added on both devices is kept once, the later one.
  const a = { id: 'a', url: 'https://example.com/x', title: 'A', addedAt: '2026-11-21T00:00:00.000Z' };
  const b = { id: 'b', url: 'https://example.com/x/', title: 'B', addedAt: '2026-11-22T00:00:00.000Z' };
  assert.deepEqual(mergeDocuments(null, { ...remote, readLater: [a] }, { ...remote, readLater: [b] }).document.readLater, [b]);
});
