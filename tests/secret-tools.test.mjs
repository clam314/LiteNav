import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SECRET_DEFAULTS, SYMBOL_SETS, TOKEN_FORMATS, createRandom, generatePassword, generateToken, generateKey, generateUuid,
  generateSecrets, entropyBits, strengthLabel, encodeBytes, expiryFor, pruneHistory, addToHistory, setRetention,
  retentionOf, remainingText, maskSecret, describeSecret,
} from '../public/secret-tools.js';
import { TOOLS, resolveTool, toolsMarkup } from '../public/tools.js';

const DAY = 86_400_000;
const options = (extra) => ({ ...SECRET_DEFAULTS, ...extra });

test('random integers are uniform and never biased by the modulo', () => {
  // A fake source that returns words in the rejected top range first.
  const words = [2 ** 32 - 1, 2 ** 32 - 2, 7];
  const random = createRandom((array) => { array[0] = words.shift(); return array; });
  assert.equal(random.int(10), 7);
  const real = createRandom();
  const counts = new Array(6).fill(0);
  for (let i = 0; i < 60_000; i += 1) counts[real.int(6)] += 1;
  for (const count of counts) assert.ok(Math.abs(count - 10_000) < 600, 'count ' + count);
  assert.throws(() => real.int(0), RangeError);
});

test('passwords have the chosen length and at least one character of each chosen class', () => {
  for (let i = 0; i < 300; i += 1) {
    const value = generatePassword(options({ length: '8' }));
    assert.equal(value.length, 8);
    assert.match(value, /[A-Z]/);
    assert.match(value, /[a-z]/);
    assert.match(value, /[0-9]/);
    assert.ok([...value].some((c) => SYMBOL_SETS.common.includes(c)));
    assert.ok([...value].every((c) => /[A-Za-z0-9]/.test(c) || SYMBOL_SETS.common.includes(c)));
  }
  assert.match(generatePassword(options({ symbols: false, upper: false, length: '30' })), /^[a-z0-9]{30}$/);
  // Too short or not a number falls back within range.
  assert.equal(generatePassword(options({ length: '1' })).length, 4);
  assert.equal(generatePassword(options({ length: '9999' })).length, 256);
  assert.equal(generatePassword(options({ length: 'abc' })).length, 20);
  assert.throws(() => generatePassword(options({ upper: false, lower: false, digits: false, symbols: false })), /至少选择一种字符/);
});

test('ambiguous characters and unsafe symbols can be left out', () => {
  const value = Array.from({ length: 50 }, () => generatePassword(options({ length: '64', noAmbiguous: true, symbolSet: 'all' }))).join('');
  assert.doesNotMatch(value, /[0O1lI|`'"]/);
  const safe = Array.from({ length: 50 }, () => generatePassword(options({ length: '64', symbolSet: 'safe' }))).join('');
  assert.match(safe, /^[A-Za-z0-9\-_.@%+=]+$/);
});

test('tokens, keys and UUIDs have the expected shape', () => {
  assert.match(generateToken(options({ tokenFormat: 'hex', tokenLength: '40' })), /^[0-9a-f]{40}$/);
  assert.match(generateToken(options({ tokenFormat: 'base64url', tokenLength: '43' })), /^[A-Za-z0-9_-]{43}$/);
  assert.match(generateToken(options({ tokenFormat: 'numeric', tokenLength: '6' })), /^\d{6}$/);
  assert.match(generateKey(options({ keyBits: '256', keyEncoding: 'hex' })), /^[0-9a-f]{64}$/);
  assert.match(generateKey(options({ keyBits: '256', keyEncoding: 'base64' })), /^[A-Za-z0-9+/]{43}=$/);
  assert.match(generateKey(options({ keyBits: '512', keyEncoding: 'base64url' })), /^[A-Za-z0-9_-]{86}$/);
  for (let i = 0; i < 50; i += 1) assert.match(generateUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(encodeBytes(new Uint8Array([0xfb, 0xff, 0x00]), 'base64'), '+/8A');
  assert.equal(encodeBytes(new Uint8Array([0xfb, 0xff, 0x00]), 'base64url'), '-_8A');
  const many = generateSecrets(options({ kind: 'uuid', count: '20' }));
  assert.equal(new Set(many).size, 20);
});

test('strength is measured in bits of randomness', () => {
  assert.equal(Math.round(entropyBits(options({ length: '20' }))), Math.round(20 * Math.log2(26 + 26 + 10 + SYMBOL_SETS.common.length)));
  assert.equal(entropyBits(options({ kind: 'token', tokenFormat: 'hex', tokenLength: '32' })), 128);
  assert.equal(entropyBits(options({ kind: 'key', keyBits: '384' })), 384);
  assert.equal(entropyBits(options({ kind: 'uuid' })), 122);
  assert.equal(strengthLabel(30), '弱');
  assert.equal(strengthLabel(128), '很强');
  assert.equal(TOKEN_FORMATS.base64url[1].length, 64);
  assert.equal(describeSecret(options({ kind: 'key', keyBits: '256', keyEncoding: 'base64' })), '密钥 · 256 位 · Base64');
});

test('saved values expire after their retention, and 永久 never does', () => {
  const now = Date.UTC(2026, 11, 1);
  let next = 0;
  const makeId = () => 'id' + (next += 1);
  let entries = addToHistory([], ['a', 'b'], { kind: '密码 · 20 位', retention: '7', now, makeId });
  assert.deepEqual(entries.map((entry) => entry.value), ['a', 'b']);
  assert.equal(entries[0].expiresAt, now + 7 * DAY);
  assert.equal(retentionOf(entries[0]), '7');
  entries = addToHistory(entries, ['c'], { kind: 'UUID v4', retention: 'forever', now, makeId });
  assert.equal(entries[0].expiresAt, null);
  assert.equal(retentionOf(entries[0]), 'forever');
  assert.equal(remainingText(entries[0], now), '永久保存');
  assert.equal(remainingText(entries[1], now), '还剩 7 天');
  assert.equal(remainingText(entries[1], now + DAY * 1.5), '还剩 6 天');
  assert.equal(remainingText(entries[1], now + 7 * DAY - 2 * 3_600_000), '还剩 2 小时');
  // Eight days later only the permanent one is left.
  assert.deepEqual(pruneHistory(entries, now + 8 * DAY).map((entry) => entry.value), ['c']);
  assert.deepEqual(pruneHistory([null, { value: 'x' }, 'junk'], now), []);
  assert.deepEqual(pruneHistory('nope', now), []);
});

test('saving a value again moves it to the front, keeps its note, and never shortens its life', () => {
  const now = 1_000_000;
  let id = 0;
  const makeId = () => 'id' + (id += 1);
  let entries = addToHistory([], ['a', 'b'], { kind: 'k', retention: '30', now, makeId });
  entries = entries.map((entry) => (entry.value === 'b' ? { ...entry, note: 'NAS' } : entry));
  entries = addToHistory(entries, ['b'], { kind: 'k', retention: '1', now: now + DAY, makeId });
  assert.deepEqual(entries.map((entry) => entry.value), ['b', 'a']);
  assert.equal(entries[0].note, 'NAS');
  assert.equal(entries[0].id, 'id2');
  assert.equal(entries[0].expiresAt, now + 30 * DAY);
  // Changing the retention counts from now.
  entries = setRetention(entries, 'id2', '1', now + 2 * DAY);
  assert.equal(entries[0].expiresAt, now + 3 * DAY);
  assert.equal(retentionOf(entries[0]), '1');
  assert.equal(expiryFor('bogus', 0), 7 * DAY);
  assert.equal(maskSecret('hunter2-secret'), '•'.repeat(14));
});

test('the generator is a tool in 实用工具', () => {
  assert.ok(TOOLS.some((item) => item.id === 'secret' && item.group === 'util'));
  assert.equal(resolveTool('secret'), 'secret');
  const html = toolsMarkup('secret');
  assert.match(html, /data-secret-history/);
  assert.match(html, /复制后在本机保存/);
});
