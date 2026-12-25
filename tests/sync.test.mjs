import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLocalStore, memoryLock, STATE_KEY, BACKUP_KEEP } from '../public/local-store.js';
import { mergeDocuments, emptyDocument, withoutMarks } from '../public/sync-merge.js';
import { createChromeSyncChannel, encodeDocument, decodeDocument, META_KEY, SyncQuotaError } from '../public/sync-chrome.js';
import { createSyncEngine } from '../public/sync-engine.js';
import { createLocalBackend } from '../public/local-backend.js';

const seed = JSON.parse(await readFile(new URL('../seed.json', import.meta.url), 'utf8'));
const knownSites = JSON.parse(await readFile(new URL('../public/known-sites.json', import.meta.url), 'utf8'));

// chrome.storage.local / .sync stand-in.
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

function clock(start = '2026-11-26T08:00:00Z') {
  let time = Date.parse(start);
  const now = () => new Date(time);
  now.tick = (ms = 1000) => { time += ms; };
  return now;
}

// One browser: its own local storage, a shared sync area.
function device(syncArea, now = clock()) {
  const area = fakeArea();
  const store = createLocalStore({ area, withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  const engine = createSyncEngine({ store, channel: createChromeSyncChannel({ area: syncArea }), area, withLock: memoryLock(), now });
  const edit = async (change) => {
    now.tick();
    const draft = await store.state();
    change(draft);
    return store.save(draft);
  };
  return { area, store, engine, edit, now };
}

const site = (id, url, extra = {}) => ({ id, name: id, url, icon: '', kind: 'website', categoryId: 'ai', pinned: false, order: 9, pinnedOrder: 9, monitorEnabled: false, ...extra });
const ids = (state) => state.links.map((link) => link.id).sort();

test('local store keeps revisions and refuses stale saves like the server', async () => {
  const { store, edit } = device(fakeArea());
  const first = await store.state();
  assert.equal(first.revision, 1);
  const saved = await edit((state) => { state.links.push(site('extra', 'https://extra.example')); });
  assert.equal(saved.revision, 2);
  await assert.rejects(store.save({ ...first }), (error) => error.status === 409);
  await assert.rejects(store.save({ ...saved, links: [{ id: 'x' }] }), (error) => error.status === 400);
});

test('local store backs up before the day\'s first change and big removals, keeping 30', async () => {
  const { store, edit, now } = device(fakeArea());
  await edit((state) => { state.settings.timeout = 7; });
  assert.deepEqual((await store.backups()).map((item) => item.reason), ['daily']);
  await edit((state) => { state.settings.timeout = 8; });
  assert.equal((await store.backups()).length, 1);
  await edit((state) => { state.categories = state.categories.slice(1); state.links = state.links.filter((link) => link.categoryId !== 'ai'); });
  assert.equal((await store.backups())[0].reason, 'bulk');
  for (let index = 0; index < BACKUP_KEEP + 3; index += 1) { now.tick(); await store.backupNow(); }
  const listed = await store.backups();
  assert.equal(listed.length, BACKUP_KEEP);
  const restored = await store.restoreBackup(listed.at(-1).id);
  assert.equal((await store.backups())[0].reason, 'before-restore');
  assert.ok(restored.revision > 1);
});

test('merge keeps edits made to different items on each side', () => {
  const base = { ...emptyDocument(), categories: [{ id: 'ai', name: 'AI' }], links: [site('a', 'https://a.com'), site('b', 'https://b.com')], settings: { timeout: 5, openInNewTab: true } };
  const local = structuredClone(base);
  local.links[0].name = 'A local';
  local.links.push(site('c', 'https://c.com'));
  local.settings.timeout = 9;
  const remote = structuredClone(base);
  remote.links = remote.links.filter((link) => link.id !== 'b');
  remote.settings.openInNewTab = false;
  const { document, conflicts } = mergeDocuments(base, local, remote);
  assert.deepEqual(ids(document), ['a', 'c']);
  assert.equal(document.links.find((link) => link.id === 'a').name, 'A local');
  assert.deepEqual(document.settings, { timeout: 9, openInNewTab: false });
  assert.deepEqual(conflicts, []);
});

test('a copy from an older build without a setting leaves it as it is', () => {
  // 浅色 chosen here and synced; a server from before 外观 stores the copy without it.
  const base = { ...emptyDocument(), settings: { timeout: 5, theme: 'light' } };
  const local = structuredClone(base);
  const remote = { ...structuredClone(base), settings: { timeout: 7 } };
  const { document, conflicts } = mergeDocuments(base, local, remote);
  assert.deepEqual(document.settings, { timeout: 7, theme: 'light' });
  assert.deepEqual(conflicts, []);
  // The same from this side, and a change made where the setting exists still wins.
  assert.deepEqual(mergeDocuments(base, remote, local).document.settings, { timeout: 7, theme: 'light' });
  assert.equal(mergeDocuments(base, { ...local, settings: { timeout: 5, theme: 'dark' } }, remote).document.settings.theme, 'dark');
});

test('merge resolves a field both sides changed by the newer edit, field by field', () => {
  const base = { ...emptyDocument(), categories: [{ id: 'ai', name: 'AI' }], links: [site('a', 'https://a.com')] };
  const local = structuredClone(base);
  local.links[0].name = 'local name';
  local.links[0].pinned = true;
  const remote = structuredClone(base);
  remote.links[0].name = 'remote name';
  remote.links[0].order = 3;
  const remoteWins = mergeDocuments(base, local, remote, { preferLocal: false });
  assert.deepEqual({ ...remoteWins.document.links[0] }, { ...site('a', 'https://a.com'), name: 'remote name', pinned: true, order: 3 });
  assert.equal(remoteWins.conflicts.length, 1);
  assert.equal(mergeDocuments(base, local, remote, { preferLocal: true }).document.links[0].name, 'local name');
});

test('merge keeps an item edited on one side and deleted on the other, and its category', () => {
  const base = { ...emptyDocument(), categories: [{ id: 'ai', name: 'AI' }, { id: 'x', name: 'X' }], links: [site('a', 'https://a.com', { categoryId: 'x' })] };
  const local = structuredClone(base);
  local.links[0].name = 'renamed';
  const remote = { ...structuredClone(base), categories: [{ id: 'ai', name: 'AI' }], links: [] };
  const { document, conflicts } = mergeDocuments(base, local, remote);
  assert.equal(document.links[0].name, 'renamed');
  assert.ok(document.categories.some((item) => item.id === 'x'));
  assert.equal(conflicts[0].kind, 'kept-edited');
  // A site added on one side into a category deleted on the other brings it back.
  const added = structuredClone(base);
  added.links.push(site('b', 'https://b.com', { categoryId: 'x' }));
  const merged = mergeDocuments(base, added, remote).document;
  assert.deepEqual(ids(merged), ['b']);
  assert.ok(merged.categories.some((item) => item.id === 'x'));
});

test('merge keeps one copy of an address added on both devices', () => {
  const base = { ...emptyDocument(), categories: [{ id: 'ai', name: 'AI' }] };
  const local = { ...structuredClone(base), links: [site('l1', 'https://same.com')] };
  const remote = { ...structuredClone(base), links: [site('r1', 'https://same.com/')] };
  assert.deepEqual(ids(mergeDocuments(base, local, remote).document), ['r1']);
});

test('the sync document survives gzip, chunks and hash checks', async () => {
  // Real ids are random UUIDs, which compress far less than counters.
  const document = { ...emptyDocument(), links: Array.from({ length: 400 }, (_, index) => site(crypto.randomUUID(), 'https://' + crypto.randomUUID().slice(0, 8) + '.example.com/' + index)) };
  const encoded = await encodeDocument(document);
  assert.ok(encoded.chunks.length > 1);
  assert.ok(encoded.chunks.every((chunk) => chunk.length <= 7000));
  assert.ok(encoded.bytes < encoded.rawBytes / 3, 'gzip keeps it well under the raw size');
  assert.deepEqual(await decodeDocument(encoded.chunks, encoded.hash), document);
  assert.equal(await decodeDocument(encoded.chunks, 'f'.repeat(64)), null);
});

test('the channel waits for missing chunks, replaces old ones and refuses oversize documents', async () => {
  const area = fakeArea();
  const channel = createChromeSyncChannel({ area });
  assert.equal(await channel.read(), null);
  await channel.write({ ...emptyDocument(), settings: { timeout: 1 } }, { editedAt: 'e1', deviceId: 'd1' });
  await channel.write({ ...emptyDocument(), settings: { timeout: 2 } }, { editedAt: 'e2', deviceId: 'd1' });
  assert.equal(Object.keys(area.data).filter((key) => key !== META_KEY).length, 1, 'old generation removed');
  const read = await channel.read();
  assert.equal(read.document.settings.timeout, 2);
  assert.equal(read.editedAt, 'e2');
  // The meta arrived from another device before its chunk.
  for (const key of Object.keys(area.data)) if (key !== META_KEY) delete area.data[key];
  assert.deepEqual((await channel.read()).incomplete, true);
  // Random text does not compress: 200 KB of it cannot fit.
  const noise = Array.from({ length: 4000 }, () => crypto.randomUUID()).join('');
  await assert.rejects(channel.write({ ...emptyDocument(), prefs: { noise } }, {}), SyncQuotaError);
});

test('a failed write leaves the synced copy readable', async () => {
  // Random text stays large: 20,000 characters leave room for old and new together, 80,000 do not.
  for (const size of [20_000, 80_000]) {
    const area = fakeArea();
    const channel = createChromeSyncChannel({ area });
    const noise = () => Array.from({ length: size / 36 }, () => crypto.randomUUID()).join('');
    const document = (timeout) => ({ ...emptyDocument(), settings: { timeout }, prefs: { noise: noise() } });
    await channel.write(document(1), { editedAt: 'e1', deviceId: 'd1' });
    const { set } = area;
    area.set = async () => { area.set = set; throw new Error('MAX_WRITE_OPERATIONS_PER_MINUTE'); };
    await assert.rejects(channel.write(document(2), { editedAt: 'e2', deviceId: 'd1' }), /MAX_WRITE/);
    assert.equal((await channel.read()).document.settings.timeout, 1, size + ' characters');
    await channel.write(document(3), { editedAt: 'e3', deviceId: 'd1' });
    assert.equal((await channel.read()).document.settings.timeout, 3);
  }
});

test('two devices converge, keeping offline edits from both', async () => {
  const cloud = fakeArea();
  const laptop = device(cloud, clock('2026-11-26T08:00:00Z'));
  const desktop = device(cloud, clock('2026-11-26T08:00:30Z'));

  // The laptop has its own sites and turns sync on first: they go up.
  await laptop.edit((state) => { state.links.push(site('laptop', 'https://laptop.example')); });
  assert.equal((await laptop.engine.enable()).state, 'idle');
  // A fresh desktop with only the starter sites takes the synced copy as is.
  await desktop.engine.enable();
  assert.deepEqual(ids(await desktop.store.state()), ids(await laptop.store.state()));

  // Both change things without syncing (offline), then sync in turn.
  await laptop.edit((state) => { state.links.push(site('only-laptop', 'https://l.example')); state.settings.timeout = 12; });
  await desktop.edit((state) => {
    state.links = state.links.filter((link) => link.id !== 'chatgpt');
    state.links.push(site('only-desktop', 'https://d.example'));
    state.settings.openInNewTab = false;
  });
  await laptop.engine.run();
  await desktop.engine.run();
  await laptop.engine.run();
  const [a, b] = [await laptop.store.state(), await desktop.store.state()];
  assert.deepEqual(ids(a), ids(b));
  assert.ok(ids(a).includes('only-laptop') && ids(a).includes('only-desktop') && !ids(a).includes('chatgpt'));
  assert.deepEqual(a.settings, b.settings);
  assert.equal(a.settings.timeout, 12);
  assert.equal(a.settings.openInNewTab, false);

  // A run with nothing new writes nothing.
  const before = JSON.stringify(cloud.data);
  const revision = (await laptop.store.state()).revision;
  await laptop.engine.run();
  assert.equal(JSON.stringify(cloud.data), before);
  assert.equal((await laptop.store.state()).revision, revision);
});

test('companion preferences older builds shared stay on the channel untouched', async () => {
  const cloud = fakeArea();
  const one = device(cloud);
  await one.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
  await one.engine.enable();
  const channel = createChromeSyncChannel({ area: cloud });
  const prefs = { enabled: true, games: ['bd2'] };
  await channel.write({ ...(await channel.read()).document, prefs }, { editedAt: '2026-11-26T08:00:00.000Z', deviceId: 'old-build' });
  const before = JSON.stringify(cloud.data);
  await one.engine.run();
  assert.equal(JSON.stringify(cloud.data), before, 'they alone are no reason to write');
  await one.edit((state) => { state.settings.timeout = 6; });
  await one.engine.run();
  const { document } = await channel.read();
  assert.deepEqual([document.settings.timeout, document.prefs], [6, prefs]);
  assert.ok(!JSON.stringify(one.area.data[STATE_KEY]).includes('bd2'), 'and none reach this computer');
});

test('turning sync on with data on both sides can replace either one', async () => {
  const cloud = fakeArea();
  const first = device(cloud);
  await first.edit((state) => { state.links.push(site('cloud-only', 'https://cloud.example')); });
  await first.engine.enable();
  const second = device(cloud);
  await second.edit((state) => { state.links.push(site('local-only', 'https://local.example')); });

  const view = await second.engine.inspect();
  assert.equal(view.remote.same, false);
  assert.equal(view.local.links, seed.links.length + 1);

  await second.engine.enable('remote');
  assert.ok(ids(await second.store.state()).includes('cloud-only'));
  assert.ok(!ids(await second.store.state()).includes('local-only'));
  assert.equal((await second.store.backups())[0].reason, 'sync', 'the replaced copy was backed up');

  await second.engine.disable();
  await second.edit((state) => { state.links.push(site('mine', 'https://mine.example')); });
  await second.engine.enable('local');
  await first.engine.run();
  assert.ok(ids(await first.store.state()).includes('mine'));
});

test('a failed write is reported in the status and retried by the next run', async () => {
  const cloud = fakeArea();
  const one = device(cloud);
  await one.edit((state) => { state.settings.timeout = 6; });
  const set = cloud.set;
  cloud.set = async () => { throw new Error('MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded'); };
  const failed = await one.engine.enable();
  assert.equal(failed.state, 'error');
  assert.match(failed.lastError, /quota/);
  cloud.set = set;
  const ok = await one.engine.run();
  assert.equal(ok.state, 'idle');
  assert.ok(cloud.data[META_KEY]);
});

test('the local backend answers the page\'s API like the server', async () => {
  const cloud = fakeArea();
  const one = device(cloud);
  const backend = createLocalBackend({ store: one.store, knownSites, sync: one.engine, area: one.area,
    linkCheck: { status: async () => ({ job: null, results: {} }), start: async () => ({ job: { running: true }, results: {} }) } });
  const state = await backend.request('/api/state');
  assert.equal(state.revision, 1);
  const saved = await backend.request('/api/state', { method: 'PUT', body: JSON.stringify({ ...state, settings: { ...state.settings, timeout: 3 } }) });
  assert.equal(saved.settings.timeout, 3);
  const recognized = await backend.request('/api/metadata', { method: 'POST', body: JSON.stringify({ url: 'https://unknown.example/x' }) });
  assert.equal(recognized.icon, 'https://unknown.example/favicon.ico');
  const batch = await backend.request('/api/metadata', { method: 'POST', body: JSON.stringify({ urls: ['github.com', 'not a url'] }) });
  assert.equal(batch.items[0].name, 'GitHub');
  assert.equal(batch.items[1], null);
  const { backups } = await backend.request('/api/backups', { method: 'POST', body: '{}' });
  assert.ok(backups.length >= 1);
  assert.equal((await backend.request('/api/backups/' + backups[0].id)).version, 1);
  assert.deepEqual(await backend.request('/api/link-check'), { job: null, results: {} });
  // Without permission to reach websites, the link check is refused.
  await assert.rejects(backend.request('/api/link-check', { method: 'POST', body: '{}' }), (error) => error.status === 403);
  await assert.rejects(backend.request('/api/nope'), (error) => error.status === 404);
  assert.equal((await backend.request('/api/sync')).status.enabled, false);
  assert.equal((await backend.request('/api/sync', { method: 'POST', body: JSON.stringify({ action: 'enable' }) })).status.enabled, true);
  assert.ok(one.area.data[STATE_KEY]);
});

test('a fresh browser shares nothing while the cloud is empty, then takes the other device\'s copy', async () => {
  const cloud = fakeArea();
  const laptop = device(cloud);
  const fresh = device(cloud, clock('2026-11-27T09:00:00Z'));
  // Turned on before the laptop's copy arrived (Chrome sync takes a while).
  const waiting = await fresh.engine.enable();
  assert.equal(waiting.state, 'empty');
  assert.deepEqual(Object.keys(cloud.data), [], 'starter sites are not shared');
  await laptop.edit((state) => { state.links = state.links.filter((link) => link.id !== 'chatgpt'); state.links.push(site('laptop', 'https://laptop.example')); });
  await laptop.engine.enable();
  // The laptop's copy arrives: the fresh browser takes it as it is.
  const status = await fresh.engine.run();
  assert.equal(status.state, 'idle');
  assert.equal(status.remote.thisDevice, false);
  const ids_ = ids(await fresh.store.state());
  assert.ok(ids_.includes('laptop') && !ids_.includes('chatgpt'), 'a starter site deleted elsewhere stays deleted');
  assert.equal((await laptop.engine.status()).remote.thisDevice, true);
});

test('starter sites that reached the cloud first never remove edited data', async () => {
  const cloud = fakeArea();
  const laptop = device(cloud);
  await laptop.edit((state) => { state.links = state.links.filter((link) => link.id !== 'chatgpt'); state.links.push(site('laptop', 'https://laptop.example')); });
  await laptop.engine.enable();
  const mine = ids(await laptop.store.state());
  // An older build on another device wrote its unedited starter copy over it.
  const channel = createChromeSyncChannel({ area: cloud });
  const starter = { ...structuredClone(seed), prefs: null };
  delete starter.revision;
  await channel.write({ categories: starter.categories, links: starter.links, settings: starter.settings, prefs: null }, { editedAt: null, configEditedAt: null, deviceId: 'old-build' });
  await laptop.engine.run();
  assert.deepEqual(ids(await laptop.store.state()), mine, 'the laptop keeps its sites');
  assert.ok(ids((await channel.read()).document).includes('laptop'), 'and puts them back in the cloud');
  // Turning sync on with edits against such a copy keeps them too, without asking.
  const desk = device(cloud, clock('2026-11-27T10:00:00Z'));
  await channel.write({ categories: starter.categories, links: starter.links, settings: starter.settings, prefs: null }, { configEditedAt: null, deviceId: 'old-build' });
  await desk.edit((state) => { state.links.push(site('desk', 'https://desk.example')); });
  assert.equal((await desk.engine.inspect()).remote.editedAt, null, 'the page skips the choice for an unedited copy');
  await desk.engine.enable();
  assert.ok(ids(await desk.store.state()).includes('desk'));
});

test('回收站 keeps what a save removes and syncs with deletions and restores', async () => {
  const cloud = fakeArea();
  const laptop = device(cloud);
  const desk = device(cloud, clock('2026-11-27T09:00:00Z'));
  await laptop.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
  await laptop.engine.enable();
  await desk.engine.enable();
  // Deleted on the laptop: in its 回收站, with its category.
  await laptop.edit((state) => { state.links = state.links.filter((link) => link.id !== 'keep'); });
  const trash = (await laptop.store.state()).trash;
  assert.deepEqual(trash.map((entry) => [entry.id, entry.category?.id]), [['keep', 'ai']]);
  await laptop.engine.run();
  await desk.engine.run();
  let deskState = await desk.store.state();
  assert.ok(!ids(deskState).includes('keep'));
  assert.deepEqual(deskState.trash.map((entry) => entry.id), ['keep'], 'the desk sees it in 回收站 too');
  // Restored on the desk: back everywhere, gone from 回收站.
  await desk.edit((state) => { state.links.push(state.trash[0].link); });
  await desk.engine.run();
  await laptop.engine.run();
  for (const side of [laptop, desk]) {
    const state = await side.store.state();
    assert.ok(ids(state).includes('keep'));
    assert.equal(state.trash, undefined);
  }
  // Emptied on one device, empty on the other.
  await desk.edit((state) => { state.links = state.links.filter((link) => link.id !== 'keep'); });
  await desk.edit((state) => { state.trash = []; });
  await desk.engine.run();
  await laptop.engine.run();
  assert.equal((await laptop.store.state()).trash, undefined);
  assert.ok(!ids(await laptop.store.state()).includes('keep'));
});

test('undoing an import leaves 回收站 alone', async () => {
  const one = device(fakeArea());
  const state = await one.store.state();
  state.links.push(site('imported', 'https://imported.example'));
  await one.store.save(state);
  const next = await one.store.state();
  await one.store.save({ ...next, links: next.links.filter((link) => link.id !== 'imported'), trashRemoved: false });
  assert.equal((await one.store.state()).trash, undefined);
});

// Each Chrome has its own copy of the sync storage, and the last to write wins.
async function lossyPair() {
  const [first, second] = [fakeArea(), fakeArea()];
  const now = clock();
  const [a, b] = [device(first, now), device(second, now)];
  const deliver = (from, to) => {
    for (const key of Object.keys(to.data)) delete to.data[key];
    Object.assign(to.data, structuredClone(from.data));
  };
  await a.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
  await a.engine.enable();
  deliver(first, second);
  await b.engine.enable();
  return { a, b, toA: () => deliver(second, first), toB: () => deliver(first, second) };
}
const without = (id) => (state) => { state.links = state.links.filter((link) => link.id !== id); };
const has = async (side, id) => ids(await side.store.state()).includes(id);

test('arranging sites or pinning one does not bring back what another device deleted', async () => {
  for (const arrange of [
    (state) => { state.links.filter((link) => link.categoryId === 'ai').reverse().forEach((link, index) => { link.order = index; }); },
    (state) => { state.links.find((link) => link.id === 'keep').pinned = true; },
  ]) {
    const cloud = fakeArea();
    const now = clock();
    const [a, b] = [device(cloud, now), device(cloud, now)];
    await a.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
    await a.engine.enable();
    await b.engine.enable();
    await a.edit(without('keep'));
    await b.edit(arrange);
    for (const side of [a, b, a]) await side.engine.run();
    for (const side of [a, b]) {
      assert.equal(await has(side, 'keep'), false);
      assert.deepEqual((await side.store.state()).trash.map((entry) => entry.id), ['keep']);
    }
  }
});

test('an edit made after the deletion elsewhere keeps the site, an earlier one does not', async () => {
  for (const editFirst of [true, false]) {
    const cloud = fakeArea();
    const now = clock();
    const [a, b] = [device(cloud, now), device(cloud, now)];
    await a.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
    await a.engine.enable();
    await b.engine.enable();
    const steps = [() => b.edit((state) => { state.links.find((link) => link.id === 'keep').name = 'renamed'; }), () => a.edit(without('keep'))];
    for (const step of editFirst ? steps : steps.reverse()) await step();
    for (const side of [a, b, a]) await side.engine.run();
    for (const side of [a, b]) assert.equal(await has(side, 'keep'), !editFirst);
  }
});

test('a device writing over another\'s write in Chrome sync undoes neither its deletion nor its addition', async () => {
  for (const change of [(b) => b.edit((state) => { state.settings.openInNewTab = false; }), (b) => b.edit((state) => { state.links.push(site('theirs', 'https://theirs.example')); })]) {
    const { a, b, toA, toB } = await lossyPair();
    await a.edit((state) => { without('keep')(state); state.links.push(site('mine', 'https://mine.example')); state.settings.timeout = 13; });
    await a.edit((state) => { state.trash = []; });
    await a.engine.run();
    await change(b);
    await b.engine.run();
    toA();
    await a.engine.run();
    toB();
    await b.engine.run();
    for (const side of [a, b]) {
      assert.equal(await has(side, 'keep'), false, 'deleted, though 回收站 was emptied');
      assert.equal(await has(side, 'mine'), true);
      assert.equal((await side.store.state()).settings.timeout, 13);
      assert.equal((await side.store.state()).trash, undefined);
    }
    assert.deepEqual(ids(await a.store.state()), ids(await b.store.state()));
  }
});

test('turning sync off and on again with 合并 keeps deletions', async () => {
  const cloud = fakeArea();
  const now = clock();
  const [a, b] = [device(cloud, now), device(cloud, now)];
  await a.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
  await a.engine.enable();
  await b.engine.enable();
  await b.engine.disable();
  await a.edit(without('keep'));
  await a.engine.run();
  await b.edit((state) => { state.links.push(site('new', 'https://new.example')); });
  await b.engine.enable('merge');
  await a.engine.run();
  for (const side of [a, b]) assert.deepEqual([await has(side, 'keep'), await has(side, 'new')], [false, true]);
});

test('a copy from a build without deletion marks is not rewritten just to add them', async () => {
  const cloud = fakeArea();
  const one = device(cloud);
  await one.edit((state) => { state.links.push(site('keep', 'https://keep.example')); });
  await one.engine.enable();
  const channel = createChromeSyncChannel({ area: cloud });
  const { document } = await channel.read();
  // What an older build leaves after its own run: the same, without stamps and marks.
  await channel.write(withoutMarks(document), { editedAt: '2026-11-26T08:00:00.000Z', deviceId: 'old-build' });
  const before = JSON.stringify(cloud.data);
  await one.engine.run();
  await one.engine.run();
  assert.equal(JSON.stringify(cloud.data), before);
});

test('random edits on three devices over a lossy channel end up as last decided', async () => {
  for (let seedNumber = 1; seedNumber <= 40; seedNumber += 1) {
    let random = seedNumber;
    const next = (limit) => { random = (random * 1103515245 + 12345) & 0x7fffffff; return Math.floor(random / 0x80000000 * limit); };
    const central = fakeArea();
    const now = clock();
    const deliver = (from, to) => {
      for (const key of Object.keys(to.data)) delete to.data[key];
      Object.assign(to.data, structuredClone(from.data));
    };
    const sides = Array.from({ length: 3 }, () => ({ cloud: fakeArea() })).map(({ cloud }) => ({ cloud, dirty: false, ...device(cloud, now) }));
    const expected = new Map([['s0', true]]);
    const sync = async (side) => {
      const before = JSON.stringify(side.cloud.data);
      assert.equal((await side.engine.run()).state, 'idle');
      const wrote = JSON.stringify(side.cloud.data) !== before;
      side.dirty ||= wrote;
      return wrote;
    };
    await sides[0].edit((state) => { state.links.push(site('s0', 'https://s0.example')); });
    await sides[0].engine.enable();
    deliver(sides[0].cloud, central);
    for (const side of sides.slice(1)) { deliver(central, side.cloud); await side.engine.enable(); }
    for (let step = 1; step <= 50; step += 1) {
      const side = sides[next(3)];
      const action = next(10);
      const mine = (await side.store.state()).links.filter((link) => expected.has(link.id));
      const picked = mine[next(mine.length || 1)]?.id;
      if (action < 2) { await side.edit((state) => { state.links.push(site('s' + step, 'https://s' + step + '.example')); }); expected.set('s' + step, true); }
      else if (action === 2 && picked) { await side.edit(without(picked)); expected.set(picked, false); }
      else if (action === 3 && picked) { await side.edit((state) => { state.links.find((link) => link.id === picked).name = 'edit ' + step; }); expected.set(picked, true); }
      else if (action === 4) await side.edit((state) => { [...state.links].reverse().forEach((link, index) => { link.order = index; }); });
      else if (action === 5) await side.edit((state) => { state.trash = []; });
      else if (action < 8) await sync(side);
      // The account keeps what arrives last; now and then this device's write is the one lost.
      else if (side.dirty && next(4)) { deliver(side.cloud, central); side.dirty = false; }
      else { deliver(central, side.cloud); side.dirty = false; }
    }
    let quiet = 0;
    for (let round = 0; quiet < 2; round += 1) {
      assert.ok(round < 20, 'seed ' + seedNumber + ': the devices keep rewriting each other');
      let wrote = false;
      for (const side of sides) {
        deliver(central, side.cloud);
        if (await sync(side)) { wrote = true; deliver(side.cloud, central); }
      }
      quiet = wrote ? 0 : quiet + 1;
    }
    const present = [...expected].filter(([, kept]) => kept).map(([id]) => id).sort();
    for (const side of sides) assert.deepEqual(ids(await side.store.state()).filter((id) => expected.has(id)), present, 'seed ' + seedNumber);
  }
});
