import test from 'node:test';
import assert from 'node:assert/strict';
import { NAV_PAGES, orderedPages, isDefaultOrder } from '../public/nav-order.js';

const ids = (saved) => orderedPages(saved).map((page) => page.id);
const all = NAV_PAGES.map((page) => page.id);

test('the sidebar follows the saved order', () => {
  const saved = [...all].reverse();
  assert.deepEqual(ids(JSON.stringify(saved)), saved);
  assert.ok(!isDefaultOrder(orderedPages(JSON.stringify(saved))));
});

test('without a usable order the default one shows', () => {
  for (const saved of [null, '', '{', '7', '{"a":1}', '[]']) assert.deepEqual(ids(saved), all);
  assert.ok(isDefaultOrder(orderedPages(null)));
});

test('every page shows exactly once, whatever was saved', () => {
  assert.deepEqual(ids('["tools","gone","tools",3,"home"]'), ['tools', 'home', ...all.filter((id) => id !== 'tools' && id !== 'home')]);
});
