import test from 'node:test';
import assert from 'node:assert/strict';
import { recordOpen, decayedScore, recentSites, byUse, createUsageStore, HALF_LIFE_MS, RECENT_COUNT, USAGE_KEY } from '../public/usage.js';
import { searchableLinks, omniboxSuggestions, omniboxTarget } from '../public/omnibox.js';

const DAY = 24 * 60 * 60 * 1000;

test('opens fade with a two-week half-life, so frequent means lately', () => {
  let usage = {};
  const start = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < 4; i += 1) usage = recordOpen(usage, 'old', start + i);
  usage = recordOpen(usage, 'new', start + 28 * DAY);
  usage = recordOpen(usage, 'new', start + 28 * DAY + 1);
  const now = start + 28 * DAY + 2;
  assert.ok(Math.abs(decayedScore(usage.old, now) - 1) < 0.01, 'four opens a month ago weigh one');
  assert.ok(decayedScore(usage.new, now) > 1.99);
  assert.equal(usage.old.count, 4);
  const links = [{ id: 'old' }, { id: 'never' }, { id: 'new' }];
  assert.deepEqual(byUse(links, usage, now).map((link) => link.id), ['new', 'old', 'never']);
  assert.equal(decayedScore(undefined), 0);
  assert.equal(HALF_LIFE_MS, 14 * DAY);
});

const sites = (...ids) => ids.map((id) => ({ id }));
const rowIds = (usage, links, now) => recentSites(usage, links, now).row.map((link) => link.id);

test('a new site joins 最近使用 at the front, and opening one that is there moves nothing', () => {
  const links = [...sites('a', 'b', 'c'), { id: 'star', pinned: true }];
  let usage = {};
  let now = Date.parse('2026-11-01T00:00:00Z');
  const open = (id) => { now += 1000; usage = recordOpen(usage, id, now, links); };
  ['a', 'b', 'c', 'star', 'gone'].forEach(open);
  assert.deepEqual(rowIds(usage, links, now), ['c', 'b', 'a'], 'without 常用 and deleted sites');
  ['a', 'b', 'a'].forEach(open);
  assert.deepEqual(rowIds(usage, links, now), ['c', 'b', 'a']);
  assert.deepEqual(rowIds(usage, links, now + 90 * DAY), ['c', 'b', 'a'], 'time alone takes nothing away');
  // Records from before the joining time was kept.
  const old = { a: { score: 1, count: 1, last: 1000 }, b: { score: 1, count: 1, last: 2000 } };
  assert.deepEqual(rowIds(recordOpen(old, 'a', 3000, links), links, 3000), ['b', 'a']);
});

test('one-off visits do not push regular sites out of 最近使用', () => {
  const regular = Array.from({ length: RECENT_COUNT - 4 }, (_, index) => 'regular' + index);
  const once = Array.from({ length: 10 }, (_, index) => 'once' + index);
  const links = sites(...regular, ...once);
  let usage = {};
  let now = Date.parse('2026-11-01T00:00:00Z');
  const open = (id) => { now += 1000; usage = recordOpen(usage, id, now, links); };
  [...regular, ...regular, ...once].forEach(open);
  const { row, earlier } = recentSites(usage, links, now);
  assert.equal(row.length, RECENT_COUNT);
  assert.deepEqual(row.map((link) => link.id), ['once9', 'once8', 'once7', 'once6', ...regular.toReversed()]);
  assert.deepEqual(earlier.map((link) => link.id), ['once5', 'once4', 'once3', 'once2', 'once1', 'once0'], 'the others are under 更多');
  open('once0');
  assert.equal(rowIds(usage, links, now)[0], 'once0', 'one that had left comes back at the front');
  // Much used once, but not for two weeks: makes room for what is used now.
  for (const id of once) { now += DAY * 2; open(id); }
  assert.ok(once.every((id) => rowIds(usage, links, now).includes(id)));
});

test('a storage that fails keeps the known opens, and a clear can be taken back', async () => {
  const data = {};
  let full = false;
  const area = { async get(key) { return key in data ? { [key]: structuredClone(data[key]) } : {}; }, async set(items) { if (full) throw new Error('QUOTA_BYTES'); Object.assign(data, structuredClone(items)); } };
  let time = 1000;
  const store = createUsageStore(area, () => time++);
  await store.record('a');
  full = true;
  assert.deepEqual(Object.keys(await store.record('b')), ['a', 'b']);
  full = false;
  const before = await store.record('b');
  await store.clear();
  await store.record('c');
  assert.deepEqual(Object.keys(await store.restore(before)).sort(), ['a', 'b', 'c']);
  assert.deepEqual(Object.keys(data[USAGE_KEY]).sort(), ['a', 'b', 'c']);
});

test('the usage store counts quick opens one after another and can be cleared', async () => {
  const data = {};
  const area = { async get(key) { return key in data ? { [key]: structuredClone(data[key]) } : {}; }, async set(items) { Object.assign(data, structuredClone(items)); } };
  let time = 1000;
  const store = createUsageStore(area, () => time++);
  await Promise.all([store.record('a'), store.record('a'), store.record('b')]);
  const usage = await store.load();
  assert.equal(usage.a.count, 2);
  assert.equal(usage.b.count, 1);
  assert.deepEqual(await store.clear(), {});
  assert.deepEqual(data[USAGE_KEY], {});
  // Clearing right after an open: the open does not come back.
  const [, cleared] = await Promise.all([store.record('a'), store.clear()]);
  assert.deepEqual([cleared, data[USAGE_KEY]], [{}, {}]);
});

test('the address bar suggests 轻航 sites, escaped, and opens the best match', () => {
  const state = {
    categories: [{ id: 'dev', name: '开发' }, { id: 'shelf', name: '杂', area: 'archive' }],
    links: [
      { id: 'gh', name: 'GitHub <Code> & more', url: 'https://github.com/', kind: 'website', categoryId: 'dev', order: 0 },
      { id: 'gl', name: 'GitLab', url: 'https://gitlab.com/', kind: 'website', categoryId: 'shelf', order: 1 },
      { id: 'nas', name: '群晖', url: 'http://nas.lan:5000/', kind: 'service', categoryId: null, order: 2 },
    ],
  };
  const links = searchableLinks(state);
  assert.equal(links.find((link) => link.id === 'gl').archived, true);
  const suggestions = omniboxSuggestions(links, 'git');
  assert.deepEqual(suggestions.map((item) => item.content), ['https://github.com/', 'https://gitlab.com/']);
  assert.equal(suggestions[0].description, '<match>GitHub &lt;Code&gt; &amp; more</match> <dim>github.com</dim>');
  assert.match(omniboxSuggestions(links, 'qh')[0].description, /· 服务/, 'pinyin initials find 群晖');
  assert.equal(omniboxTarget(links, 'https://gitlab.com/').id, 'gl');
  assert.equal(omniboxTarget(links, 'hub').id, 'gh');
  assert.equal(omniboxTarget(links, 'nothing-like-this'), null);
});
