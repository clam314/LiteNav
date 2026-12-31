// Several computers on one Google account, synced the way Chrome does it: item
// by item, each computer with its own copy, a change made on two of them kept
// from whichever reached the account first. The meta and the chunks it names
// are separate items, so they can come apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLocalStore, memoryLock } from '../public/local-store.js';
import { createChromeSyncChannel, META_KEY, PERSONAL_SYNC_KEY } from '../public/sync-chrome.js';
import { createPersonalStore, PERSONAL_KEY } from '../public/personal-sync.js';
import { createSyncEngine, SYNC_KEY, WAIT_MS } from '../public/sync-engine.js';

const seed = JSON.parse(await readFile(new URL('../seed.json', import.meta.url), 'utf8'));
const MINUTE = 60_000;

function clock(start = '2026-12-01T08:00:00Z') {
  let time = Date.parse(start);
  const now = () => new Date(time);
  now.tick = (ms = 1000) => { time += ms; };
  return now;
}

function area(data = {}) {
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return structuredClone(data);
      return Object.fromEntries([].concat(keys).filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
  };
}

// The account's copy: key -> { value, version }, value undefined once removed.
const account = () => new Map();

// chrome.storage.sync on one computer.
function chromeSync(server) {
  const local = area();
  const known = new Map();
  const pending = new Set();
  const versionOf = (key) => server.get(key)?.version || 0;
  return {
    data: local.data,
    pending,
    get: local.get,
    async set(items) {
      for (const [key, value] of Object.entries(items)) if (JSON.stringify(local.data[key]) !== JSON.stringify(value)) pending.add(key);
      await local.set(items);
    },
    async remove(keys) {
      for (const key of [].concat(keys)) if (key in local.data) pending.add(key);
      await local.remove(keys);
    },
    // What another computer changed meanwhile is refused until it was downloaded here.
    upload(keys = [...pending]) {
      for (const key of keys) {
        if (versionOf(key) > (known.get(key) || 0)) continue;
        server.set(key, { value: structuredClone(local.data[key]), version: versionOf(key) + 1 });
        known.set(key, versionOf(key));
        pending.delete(key);
      }
    },
    // The account's value wins over a change not uploaded yet, unless it was removed there.
    download() {
      for (const [key, { value, version }] of server) {
        if (version <= (known.get(key) || 0)) continue;
        known.set(key, version);
        if (value === undefined) { if (!pending.has(key)) delete local.data[key]; continue; }
        pending.delete(key);
        local.data[key] = structuredClone(value);
      }
    },
  };
}

function computer(server, now) {
  const local = area();
  const cloud = chromeSync(server);
  const store = createLocalStore({ area: local, withLock: memoryLock(), seed: async () => structuredClone(seed), now });
  const personal = createPersonalStore({ area: local, withLock: memoryLock() });
  const engine = createSyncEngine({ store, channel: createChromeSyncChannel({ area: cloud }), area: local, personal, withLock: memoryLock(), now });
  return {
    local, cloud, store, engine, personal,
    async edit(change) {
      now.tick();
      const draft = await store.state();
      change(draft);
      return store.save(draft);
    },
    async theme(theme) {
      now.tick();
      await local.set({ [PERSONAL_KEY]: { appearance: { value: { theme }, editedAt: now().toISOString() }, origin: 'local' } });
    },
    // As it goes with the computer online: receive, merge, send.
    async sync() {
      cloud.download();
      const status = await engine.run();
      cloud.upload();
      return status;
    },
  };
}

const site = (id) => ({ id, name: id, url: 'https://' + id + '.example', icon: '', kind: 'website', categoryId: 'ai', pinned: false, order: 9, pinnedOrder: 9, monitorEnabled: false });
const add = (id) => (state) => { state.links.push(site(id)); };
const sites = async (side) => (await side.store.state()).links.map((link) => link.id).sort();
const has = async (side, id) => (await sites(side)).includes(id);

async function threeComputers(scope = null) {
  const [server, now] = [account(), clock()];
  const sides = [computer(server, now), computer(server, now), computer(server, now)];
  await sides[0].edit(add('first'));
  for (const side of sides) {
    side.cloud.download();
    if (scope) await side.engine.setScope(scope);
    await side.engine.enable();
    side.cloud.upload();
  }
  for (const side of sides) assert.equal((await side.sync()).state, 'idle');
  return { server, now, sides };
}

// Everyone online, one after another, until nobody has anything left to send.
async function settle(sides, now, message = '') {
  for (let round = 0, quiet = 0; quiet < 2; round += 1) {
    assert.ok(round < 25, message + 'the computers never agree');
    let busy = false;
    for (const side of sides) {
      side.cloud.download();
      const status = await side.engine.run();
      busy ||= status.state !== 'idle' || side.cloud.pending.size > 0;
      side.cloud.upload();
    }
    now.tick(MINUTE);
    quiet = busy ? 0 : quiet + 1;
  }
}

const dropChunks = (server) => {
  for (const [key, item] of server) if (key !== META_KEY && key !== PERSONAL_SYNC_KEY) server.set(key, { value: undefined, version: item.version + 1 });
};

test('a synced copy whose chunks are gone is written again instead of being waited for', async () => {
  const { server, now, sides } = await threeComputers();
  const [a, b, c] = sides;
  // The third computer is off while the others go on, then the chunks are lost.
  await a.edit(add('newer'));
  await a.sync();
  await b.sync();
  dropChunks(server);
  assert.equal((await c.sync()).state, 'waiting', 'they may still be on their way');
  await settle(sides, now);
  for (const side of sides) assert.equal(await has(side, 'newer'), true);
});

test('damage left by an earlier build is repaired without losing what any computer changed', async () => {
  const { server, now, sides } = await threeComputers();
  const [a, b, c] = sides;
  await a.edit(add('from-a'));
  await a.sync();
  await b.edit(add('from-b'));
  await c.edit((state) => { state.links = state.links.filter((link) => link.id !== 'first'); });
  // That build kept no hash of the copy last synced.
  for (const side of sides) {
    const stored = (await side.local.get(SYNC_KEY))[SYNC_KEY];
    delete stored.hash;
    await side.local.set({ [SYNC_KEY]: stored });
  }
  dropChunks(server);
  for (const side of [c, b, a]) assert.equal((await side.sync()).state, 'waiting');
  await settle([c, b, a], now);
  for (const side of sides) assert.deepEqual([await has(side, 'from-a'), await has(side, 'from-b'), await has(side, 'first')], [true, true, false]);
});

test('a computer nobody edited anything on repairs the copy with what it last synced', async () => {
  const { server, now, sides } = await threeComputers();
  const [a, b, c] = sides;
  await a.edit((state) => { add('newer')(state); state.settings.timeout = 13; });
  await a.sync();
  dropChunks(server);
  await settle([c], now);
  assert.equal(await has(c, 'first'), true);
  // Its older copy undoes nothing on the computers that come back later.
  await settle([b, a, c], now);
  for (const side of sides) {
    assert.deepEqual([await has(side, 'first'), await has(side, 'newer')], [true, true]);
    assert.equal((await side.store.state()).settings.timeout, 13);
  }
});

test('sync can be turned on while the synced copy is damaged, and a browser without data leaves it alone', async () => {
  const { server, now, sides } = await threeComputers();
  dropChunks(server);
  const [fresh, own] = [computer(server, now), computer(server, now)];
  await own.edit(add('own'));
  for (const side of [fresh, own]) {
    side.cloud.download();
    assert.deepEqual(await side.engine.inspect(), { remote: { incomplete: true } });
  }
  now.tick(WAIT_MS);
  for (const side of [fresh, own]) assert.deepEqual(await side.engine.inspect(), { remote: null });
  assert.equal((await fresh.engine.enable()).state, 'waiting');
  assert.equal(fresh.cloud.pending.size, 0, 'starter sites are not shared');
  assert.equal((await own.engine.enable()).state, 'idle');
  own.cloud.upload();
  await settle([...sides, fresh, own], now);
  for (const side of [...sides, fresh, own]) assert.deepEqual([await has(side, 'first'), await has(side, 'own')], [true, true]);
});

test('changing 外观 while another computer saves does not leave the copy without its chunks', async () => {
  const { now, sides } = await threeComputers({ appearance: true });
  const [a, b, c] = sides;
  // Both change something before hearing of the other; the site's computer uploads last.
  await b.theme('light');
  await a.edit(add('mine'));
  await a.engine.run();
  await b.engine.run();
  b.cloud.upload();
  a.cloud.download();
  a.cloud.upload();
  c.cloud.download();
  assert.notEqual((await c.engine.run()).state, 'waiting');
  await settle(sides, now);
  for (const side of sides) {
    assert.equal(await has(side, 'mine'), true);
    assert.equal((await side.personal.read()).appearance.value.theme, 'light');
  }
});

test('random edits on three computers that upload and download item by item end up everywhere, even when chunks are lost', async () => {
  for (let seedNumber = 1; seedNumber <= 30; seedNumber += 1) {
    let random = seedNumber;
    const next = (limit) => { random = (random * 1103515245 + 12345) & 0x7fffffff; return Math.floor(random / 0x80000000 * limit); };
    const { server, now, sides } = await threeComputers({ appearance: true });
    const expected = new Map([['first', true]]);
    for (let step = 1; step <= 40; step += 1) {
      const side = sides[next(3)];
      const action = next(13);
      if (action < 2) { await side.edit(add('s' + step)); expected.set('s' + step, true); }
      else if (action === 2) {
        const mine = (await sites(side)).filter((id) => expected.has(id));
        const picked = mine[next(mine.length || 1)];
        if (picked) { await side.edit((state) => { state.links = state.links.filter((link) => link.id !== picked); }); expected.set(picked, false); }
      }
      else if (action === 3) await side.theme(['dark', 'light', 'system'][next(3)]);
      else if (action < 8) await side.engine.run();
      // Part of what is waiting goes up first, in any order.
      else if (action < 10) side.cloud.upload([...side.cloud.pending].filter(() => next(3)));
      else if (action < 12) side.cloud.download();
      else if (!next(4)) { dropChunks(server); now.tick(MINUTE); }
    }
    await settle(sides, now, 'seed ' + seedNumber + ': ');
    const present = [...expected].filter(([, kept]) => kept).map(([id]) => id).sort();
    for (const side of sides) assert.deepEqual((await sites(side)).filter((id) => expected.has(id)), present, 'seed ' + seedNumber);
  }
});
