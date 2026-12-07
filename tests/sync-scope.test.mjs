import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLocalStore, memoryLock } from '../public/local-store.js';
import { createChromeSyncChannel, decodeDocument, META_KEY, PERSONAL_SYNC_KEY } from '../public/sync-chrome.js';
import { createSyncEngine } from '../public/sync-engine.js';
import { createPersonalStore } from '../public/personal-sync.js';
import { normalizeScope, takeSections, newerPersonal, joinedSections } from '../public/sync-scope.js';
import { validateState } from '../public/state-model.js';
import { sameDocument } from '../public/sync-merge.js';

const seed = JSON.parse(await readFile(new URL('../seed.json', import.meta.url), 'utf8'));

function fakeArea() {
  const data = {};
  let writes = 0;
  return {
    data,
    get writes() { return writes; },
    async get(keys) {
      if (keys === null || keys === undefined) return structuredClone(data);
      const result = {};
      for (const key of [].concat(keys)) if (key in data) result[key] = structuredClone(data[key]);
      return result;
    },
    async set(items) { writes += 1; Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
  };
}

function clock(start = '2026-12-01T08:00:00Z') {
  let time = Date.parse(start);
  const now = () => new Date(time);
  now.tick = (ms = 1000) => { time += ms; };
  return now;
}

function device(syncArea, now) {
  const area = fakeArea();
  const store = createLocalStore({ area, withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  const personal = createPersonalStore({ area, withLock: memoryLock() });
  const engine = createSyncEngine({ store, channel: createChromeSyncChannel({ area: syncArea }), area, personal, withLock: memoryLock(), now });
  const edit = async (change) => {
    now.tick();
    const draft = await store.state();
    change(draft);
    return store.save(draft);
  };
  const setPersonal = (section, value, edited = true) => personal.update((record) => ({ ...record, [section]: { value, editedAt: edited ? now().toISOString() : null }, origin: 'local' }));
  return { area, store, engine, edit, personal, setPersonal };
}

const service = (id, url, extra = {}) => ({ id, name: id, url, icon: '', kind: 'service', categoryId: null, pinned: false, order: 50, pinnedOrder: 50, monitorEnabled: true, ...extra });
const site = (id, url) => ({ id, name: id, url, icon: '', kind: 'website', categoryId: 'ai', pinned: false, order: 9, pinnedOrder: 9, monitorEnabled: false });
const serviceIds = (state) => state.links.filter((link) => link.kind === 'service').map((link) => link.id).sort();
const has = (state, id) => state.links.some((link) => link.id === id);

// Two computers both syncing, then a few rounds so everything has arrived.
async function pair() {
  const now = clock();
  const channel = fakeArea();
  const a = device(channel, now);
  const b = device(channel, now);
  await a.edit((state) => { state.links.push(site('shared-site', 'https://shared.example')); });
  await a.engine.enable('merge');
  await b.engine.enable('merge');
  return { now, channel, a, b, settle: async () => { for (let round = 0; round < 3; round += 1) { now.tick(); await a.engine.run(); now.tick(); await b.engine.run(); } } };
}

test('scope defaults sync the configuration but not the look and the companion', () => {
  assert.deepEqual(normalizeScope(undefined), { services: true, readLater: true, display: true, appearance: false, companion: false });
  assert.deepEqual(normalizeScope({ services: false, companion: 'yes' }).services, false);
  assert.deepEqual(joinedSections({ services: false }, normalizeScope({ services: true, companion: true })), ['services', 'companion']);
});

test('a computer that leaves out 服务集 neither sends nor takes services, while sites still sync', async () => {
  const { a, b, channel, settle } = await pair();
  await a.engine.setScope({ services: false });
  await a.edit((state) => { state.links.push(service('nas-a', 'http://nas.lan')); });
  await b.edit((state) => { state.links.push(service('router-b', 'http://router.lan')); state.links.push(site('site-b', 'https://b.example')); });
  await settle();
  const stateA = await a.store.state();
  const stateB = await b.store.state();
  assert.deepEqual(serviceIds(stateA), ['nas-a']);
  assert.deepEqual(serviceIds(stateB), ['router-b']);
  assert.ok(has(stateA, 'site-b'), 'sites still arrive');
  // Nothing left to send: the copies have settled.
  const writes = channel.writes;
  await settle();
  assert.equal(channel.writes, writes);
});

test('deleting a service on a computer that leaves services out does not delete it elsewhere, and the reverse', async () => {
  const { a, b, settle } = await pair();
  await b.edit((state) => { state.links.push(service('nas', 'http://nas.lan'), service('printer', 'http://printer.lan')); });
  await settle();
  assert.deepEqual(serviceIds(await a.store.state()), ['nas', 'printer']);
  await a.engine.setScope({ services: false });
  await a.edit((state) => { state.links = state.links.filter((link) => link.id !== 'nas'); });
  await b.edit((state) => { state.links = state.links.filter((link) => link.id !== 'printer'); });
  await settle();
  assert.deepEqual(serviceIds(await b.store.state()), ['nas']);
  assert.deepEqual(serviceIds(await a.store.state()), ['printer']);
});

test('turning 服务集 back on merges both copies and loses neither', async () => {
  const { a, b, settle } = await pair();
  await b.edit((state) => { state.links.push(service('shared', 'http://shared.lan')); });
  await settle();
  await a.engine.setScope({ services: false });
  await a.edit((state) => { state.links.push(service('only-a', 'http://a.lan')); });
  await b.edit((state) => { state.links.push(service('only-b', 'http://b.lan')); });
  await settle();
  assert.deepEqual(serviceIds(await a.store.state()), ['only-a', 'shared']);
  const status = await a.engine.setScope({ services: true });
  assert.equal(status.state, 'idle');
  assert.equal(status.scope.services, true);
  await settle();
  assert.deepEqual(serviceIds(await a.store.state()), ['only-a', 'only-b', 'shared']);
  assert.deepEqual(serviceIds(await b.store.state()), ['only-a', 'only-b', 'shared']);
});

test('稍后读 and 显示设置 left out stay this computer’s own', async () => {
  const { a, b, settle } = await pair();
  await a.engine.setScope({ readLater: false, display: false });
  await a.edit((state) => { state.settings.openInNewTab = false; state.readLater.push({ id: 'r-a', url: 'https://read-a.example', title: 'A', addedAt: '2026-12-01T08:00:00.000Z' }); });
  await b.edit((state) => { state.settings.showRecent = false; state.settings.checkInterval = 120; state.readLater.push({ id: 'r-b', url: 'https://read-b.example', title: 'B', addedAt: '2026-12-01T08:00:00.000Z' }); });
  await settle();
  const stateA = await a.store.state();
  const stateB = await b.store.state();
  assert.equal(stateA.settings.openInNewTab, false);
  assert.equal(stateA.settings.showRecent, true);
  assert.equal(stateA.settings.checkInterval, 120, '服务集 still syncs its 检测设置');
  assert.equal(stateB.settings.openInNewTab, true);
  assert.deepEqual(stateA.readLater.map((entry) => entry.id), ['r-a']);
  assert.deepEqual(stateB.readLater.map((entry) => entry.id), ['r-b']);
});

test('外观 and 角色陪伴 follow the computer that changed them last, only where they are synced', async () => {
  const { a, b, settle } = await pair();
  await a.setPersonal('appearance', { theme: 'light' });
  await b.setPersonal('appearance', { theme: 'dark' }, false);
  await a.setPersonal('companion', { preferences: { random: false, characterId: 'x' }, button: true });
  // Only A shares them at first: B keeps its own.
  await a.engine.setScope({ appearance: true, companion: true });
  await settle();
  assert.equal((await b.personal.read()).appearance.value.theme, 'dark');
  // B turns 外观 on: A's edit is newer than B's never-edited value.
  await b.engine.setScope({ appearance: true });
  await settle();
  const recordB = await b.personal.read();
  assert.equal(recordB.appearance.value.theme, 'light');
  assert.equal(recordB.origin, 'sync');
  assert.equal(recordB.companion, undefined, '角色陪伴 is still off on B');
  // A later change on B goes the other way.
  await b.setPersonal('appearance', { theme: 'system' });
  await settle();
  assert.equal((await a.personal.read()).appearance.value.theme, 'system');
});

test('takeSections keeps a copy valid when a service clashes with a site or lost its category', () => {
  const target = { categories: [{ id: 'ai', name: 'AI', icon: 'folder', column: 0, order: 0 }], links: [site('s', 'https://same.example')], settings: {}, trash: [], readLater: [], deleted: { categories: {}, links: {}, trash: {}, readLater: {} } };
  const source = { ...target, links: [service('svc', 'https://same.example/'), service('grouped', 'http://g.lan', { categoryId: 'gone' })], deleted: { categories: {}, links: { old: '2026-12-01T00:00:00.000Z', 'svc-deleted': '2026-12-01T00:00:00.000Z' }, trash: {}, readLater: {} } };
  const result = takeSections(target, source, ['services']);
  assert.deepEqual(result.links.map((link) => link.id), ['s', 'grouped']);
  assert.equal(result.links[1].categoryId, null);
  assert.doesNotThrow(() => validateState(result));
  // Marks of ids nobody knows as a service stay the target's (here: none).
  assert.deepEqual(result.deleted.links, {});
});

test('newerPersonal prefers the synced copy unless this one was changed later', () => {
  const mine = { value: { theme: 'light' }, editedAt: '2026-12-02T00:00:00.000Z' };
  const theirs = { value: { theme: 'dark' }, editedAt: '2026-12-01T00:00:00.000Z' };
  assert.equal(newerPersonal(mine, theirs), mine);
  assert.equal(newerPersonal({ ...mine, editedAt: null }, theirs), theirs);
  assert.equal(newerPersonal({ value: { theme: 'light' }, editedAt: null }, { value: { theme: 'dark' }, editedAt: null }).value.theme, 'dark');
  assert.equal(newerPersonal(mine, null), mine);
  assert.equal(newerPersonal(null, null), null);
});

// ---- Data-loss cases ----

test('turning 服务集 back on keeps services deleted elsewhere while it was off, and spreads no deletions made here', async () => {
  const { a, b, settle } = await pair();
  await b.edit((state) => { state.links.push(service('kept-on-a', 'http://x.lan'), service('kept-on-b', 'http://y.lan')); });
  await settle();
  await a.engine.setScope({ services: false });
  // While A does not sync services: B deletes one A still has, A deletes one B still has.
  await b.edit((state) => { state.links = state.links.filter((link) => link.id !== 'kept-on-a'); });
  await a.edit((state) => { state.links = state.links.filter((link) => link.id !== 'kept-on-b'); });
  await settle();
  await a.engine.setScope({ services: true });
  await settle();
  // Nothing either computer still had is lost: both come back on both.
  assert.deepEqual(serviceIds(await a.store.state()), ['kept-on-a', 'kept-on-b']);
  assert.deepEqual(serviceIds(await b.store.state()), ['kept-on-a', 'kept-on-b']);
  // And a deletion after that spreads as usual.
  await b.edit((state) => { state.links = state.links.filter((link) => link.id !== 'kept-on-b'); });
  await settle();
  assert.deepEqual(serviceIds(await a.store.state()), ['kept-on-a']);
});

test('a cleared channel never makes a computer that leaves services out wipe them elsewhere', async () => {
  const { a, b, channel, settle } = await pair();
  await b.edit((state) => { state.links.push(service('nas', 'http://nas.lan')); });
  await settle();
  await a.engine.setScope({ services: false });
  await settle();
  // Chrome sync data reset (e.g. from the Google dashboard): A writes first.
  for (const key of Object.keys(channel.data)) delete channel.data[key];
  await a.edit((state) => { state.links.push(site('after-reset', 'https://after.example')); });
  await a.engine.run();
  await settle();
  assert.deepEqual(serviceIds(await b.store.state()), ['nas']);
  assert.ok(has(await b.store.state(), 'after-reset'));
});

test('a build without 外观/角色陪伴 sync and a newer one do not keep overwriting each other', async () => {
  const { a, channel, settle } = await pair();
  await a.setPersonal('appearance', { theme: 'light' });
  await a.engine.setScope({ appearance: true });
  await settle();
  // What an older build reads: the chunked document, which never carries them.
  const meta = channel.data[META_KEY];
  const chunks = Array.from({ length: meta.chunks }, (_, index) => channel.data['ln.' + meta.generation + '.' + index]);
  const oldView = await decodeDocument(chunks, meta.hash);
  assert.equal('personal' in oldView, false);
  assert.equal(channel.data[PERSONAL_SYNC_KEY].appearance.value.theme, 'light');
  // An older build writes its copy (as it is: nothing to add) and drops the ln. keys it does not know.
  const old = createChromeSyncChannel({ area: channel });
  await old.write(oldView, { editedAt: meta.editedAt, deviceId: 'old-build', seen: { ...meta.seen, 'old-build': 1 } });
  await settle();
  const writes = channel.writes;
  await settle();
  assert.equal(channel.writes, writes, 'the newer build has nothing to write back');
  assert.equal(channel.data[PERSONAL_SYNC_KEY].appearance.value.theme, 'light', 'and 外观 is still there');
});

test('turning 稍后读 back on keeps pages either computer still has', async () => {
  const { a, b, settle } = await pair();
  const page = (id, at) => ({ id, url: 'https://' + id + '.example', title: id, addedAt: at });
  await b.edit((state) => { state.readLater.push(page('p1', '2026-12-01T08:00:00.000Z'), page('p2', '2026-12-01T08:00:00.000Z')); });
  await settle();
  await a.engine.setScope({ readLater: false });
  await b.edit((state) => { state.readLater = state.readLater.filter((entry) => entry.id !== 'p1'); });
  await a.edit((state) => { state.readLater = state.readLater.filter((entry) => entry.id !== 'p2'); });
  await settle();
  await a.engine.setScope({ readLater: true });
  await settle();
  const pages = async (dev) => (await dev.store.state()).readLater.map((entry) => entry.id).sort();
  assert.deepEqual(await pages(a), ['p1', 'p2']);
  assert.deepEqual(await pages(b), ['p1', 'p2']);
});

test('a server from before 外观/角色陪伴 sync is sent none, so nothing is rewritten each time', async () => {
  const now = clock();
  const area = fakeArea();
  const store = createLocalStore({ area, withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  const personal = createPersonalStore({ area, withLock: memoryLock() });
  await personal.update(() => ({ appearance: { value: { theme: 'light' }, editedAt: now().toISOString() } }));
  let state = { ...structuredClone(seed), revision: 1, updatedAt: '2026-12-01T00:00:00Z', deleted: { categories: {}, links: {}, trash: {}, readLater: {} } };
  let puts = 0;
  const channel = {
    async read() { return { document: { categories: state.categories, links: state.links, settings: state.settings, trash: [], readLater: [], deleted: state.deleted, prefs: null }, editedAt: state.updatedAt, configEditedAt: state.updatedAt, supportsPersonal: false }; },
    async write(document) { puts += 1; const { personal: dropped, ...kept } = document; assert.equal(dropped, undefined); state = { ...state, ...kept }; return { bytes: 0 }; },
  };
  const engine = createSyncEngine({ store, channel, area, personal, withLock: memoryLock(), now });
  await store.save({ ...(await store.state()), links: [...(await store.state()).links, site('x', 'https://x.example')] });
  await engine.enable('merge');
  await engine.setScope({ appearance: true });
  const after = puts;
  await engine.run();
  await engine.run();
  assert.equal(puts, after);
});

test('takeSections never drops an id one side has as a site and the other as a service', () => {
  const marks = { categories: {}, links: {}, trash: {}, readLater: {} };
  const category = { id: 'ai', name: 'AI', icon: 'folder', column: 0, order: 0 };
  const local = { categories: [category], links: [service('x', 'http://x.lan')], settings: {}, trash: [], readLater: [], deleted: marks };
  const channel = { categories: [category], links: [site('x', 'https://x.example')], settings: {}, trash: [], readLater: [], deleted: marks };
  assert.deepEqual(takeSections(local, channel, ['services']).links.map((link) => [link.id, link.kind]), [['x', 'website']]);
  assert.deepEqual(takeSections(channel, local, ['services']).links.map((link) => [link.id, link.kind]), [['x', 'website']]);
});

// ---- The page side of 外观 and 角色陪伴 ----

function fakeLocalStorage() {
  const data = new Map();
  return { data, getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => { data.set(key, String(value)); }, removeItem: (key) => { data.delete(key); } };
}

test('a page records changes made here with their time, and applies what sync brought only when it is newer', async () => {
  const personalSync = await import('../public/personal-sync.js');
  const storage = fakeLocalStorage();
  globalThis.localStorage = storage;
  globalThis.StorageEvent ??= class extends Event { constructor(type, init) { super(type); Object.assign(this, init); } };
  globalThis.window ??= globalThis;
  try {
    storage.setItem('litenav.theme', 'light');
    // A change made before any bridge listened: the marker keeps it.
    personalSync.markPersonalEdit('appearance', new Date('2026-12-03T00:00:00Z'));
    const synced = { appearance: { value: { theme: 'dark' }, editedAt: '2026-12-02T00:00:00.000Z' }, pending: ['appearance'] };
    let { next } = personalSync.reconcilePersonal(synced);
    assert.equal(next.appearance.value.theme, 'light', 'the newer change here is kept');
    assert.equal(next.appearance.editedAt, '2026-12-03T00:00:00.000Z');
    assert.equal(storage.getItem('litenav.theme'), 'light');
    // Without a newer change here, sync's value is applied.
    storage.removeItem(personalSync.PERSONAL_EDITS_KEY);
    ({ next } = personalSync.reconcilePersonal(synced));
    assert.equal(storage.getItem('litenav.theme'), 'dark');
    assert.deepEqual(next.pending, []);
    // A companion never set up elsewhere does not replace this one's settings.
    storage.setItem(personalSync.PREFERENCES_KEY, JSON.stringify({ random: false, characterId: 'mine' }));
    const blank = { companion: { value: { preferences: null, button: true }, editedAt: '2026-12-05T00:00:00.000Z' }, pending: ['companion'] };
    ({ next } = personalSync.reconcilePersonal(blank));
    assert.equal(JSON.parse(storage.getItem(personalSync.PREFERENCES_KEY)).characterId, 'mine');
    assert.equal(personalSync.reconcilePersonal({ ...blank, ...next, pending: [] }).next?.companion?.value.preferences ?? null, null, 'and it settles');
  } finally {
    delete globalThis.localStorage;
  }
});

// ---- Random edits and section changes on three computers ----

function random(seedValue) {
  let x = seedValue;
  return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
}

test('random edits and sections turned off and on never lose anything nobody deleted', async () => {
  for (const seedValue of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    const rand = random(seedValue);
    const now = clock();
    const channel = fakeArea();
    const reader = createChromeSyncChannel({ area: channel });
    const devices = [device(channel, now), device(channel, now), device(channel, now)];
    await devices[0].edit((state) => { state.links.push(site('start', 'https://start.example')); });
    for (const dev of devices) await dev.engine.enable('merge');
    const added = new Set(['start']);
    // Deleted where that deletion is meant to spread: a site, or a service on
    // a computer syncing 服务集. Others only leave that computer's copy.
    const deleted = new Set();
    const localOnly = [];
    // Who ever had each item: the computers, and the cloud (-1).
    const holders = new Map();
    const note = async () => {
      for (const [index, dev] of devices.entries()) for (const link of (await dev.store.state()).links) (holders.get(link.id) || holders.set(link.id, new Set()).get(link.id)).add(index);
      const remote = await reader.read();
      for (const link of remote?.document?.links || []) (holders.get(link.id) || holders.set(link.id, new Set()).get(link.id)).add(-1);
    };
    let counter = 0;
    for (let step = 0; step < 80; step += 1) {
      const index = Math.floor(rand() * 3);
      const dev = devices[index];
      const roll = rand();
      if (roll < 0.3) {
        const id = 'svc-' + (counter += 1);
        added.add(id);
        await dev.edit((state) => { state.links.push(service(id, 'http://' + id + '.lan')); });
      } else if (roll < 0.42) {
        const id = 'site-' + (counter += 1);
        added.add(id);
        await dev.edit((state) => { state.links.push(site(id, 'https://' + id + '.example')); });
      } else if (roll < 0.57) {
        const state = await dev.store.state();
        const victims = state.links.filter((link) => added.has(link.id));
        if (victims.length) {
          const victim = victims[Math.floor(rand() * victims.length)];
          const syncsIt = victim.kind !== 'service' || (await dev.engine.status()).scope.services;
          if (syncsIt) deleted.add(victim.id);
          else localOnly.push({ id: victim.id, index });
          await dev.edit((draft) => { draft.links = draft.links.filter((link) => link.id !== victim.id); });
        }
      } else if (roll < 0.65) {
        const state = await dev.store.state();
        const target = state.links.filter((link) => link.kind === 'service')[0];
        if (target) await dev.edit((draft) => { draft.links.find((link) => link.id === target.id).name = 'renamed ' + step; });
      } else if (roll < 0.78) {
        const status = await dev.engine.status();
        await dev.engine.setScope({ services: !status.scope.services });
      } else {
        now.tick(5000);
        await dev.engine.run();
      }
      await note();
    }
    for (const dev of devices) await dev.engine.setScope({ services: true });
    for (let round = 0; round < 4; round += 1) for (const dev of devices) { now.tick(); const status = await dev.engine.run(); assert.equal(status.state, 'idle', status.lastError); }
    // Gone legitimately: deleted where it spreads, or deleted on the only computer that ever had it.
    const gone = new Set(deleted);
    for (const { id, index } of localOnly) if ([...(holders.get(id) || [])].every((holder) => holder === index)) gone.add(id);
    const finals = await Promise.all(devices.map(async (dev) => (await dev.store.state()).links.map((link) => link.id).sort()));
    for (const ids of finals) {
      for (const id of added) if (!gone.has(id)) assert.ok(ids.includes(id), 'seed ' + seedValue + ': lost ' + id);
      assert.deepEqual(ids, finals[0], 'seed ' + seedValue + ': computers disagree');
    }
  }
});
