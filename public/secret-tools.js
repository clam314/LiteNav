// 密码生成: passwords, tokens, keys and UUIDs from the browser's
// cryptographic random source, and the list of generated values the toolbox
// keeps for a while. Pure: the random source and the clock are passed in, so
// tests can pin them. Nothing here leaves the browser.

export const CHAR_CLASSES = [
  ['upper', '大写字母', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
  ['lower', '小写字母', 'abcdefghijklmnopqrstuvwxyz'],
  ['digits', '数字', '0123456789'],
  ['symbols', '符号', null],
];

// 常用 avoids quotes, backslash, backtick and brackets; 配置安全 also avoids
// what .env files, shells and URLs treat specially ($ # & ! ? and so on).
export const SYMBOL_SETS = {
  common: '!@#$%^&*-_=+?.:~',
  safe: '-_.@%+=',
  all: '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
};

// Characters easily misread for one another.
const AMBIGUOUS = new Set('0O1lI|`\'"');

export const TOKEN_FORMATS = {
  alnum: ['字母和数字', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'],
  hex: ['十六进制', '0123456789abcdef'],
  base64url: ['Base64URL', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'],
  numeric: ['纯数字', '0123456789'],
};

export const KEY_BITS = ['128', '192', '256', '384', '512'];
export const KEY_ENCODINGS = { hex: '十六进制', base64: 'Base64', base64url: 'Base64URL' };

export const RETENTIONS = [['1', '1 天'], ['7', '7 天'], ['30', '30 天'], ['90', '90 天'], ['forever', '永久']];
export const HISTORY_LIMIT = 300;
const DAY = 86_400_000;

export const SECRET_DEFAULTS = {
  kind: 'password',
  length: '20',
  upper: true,
  lower: true,
  digits: true,
  symbols: true,
  symbolSet: 'common',
  noAmbiguous: false,
  tokenFormat: 'alnum',
  tokenLength: '32',
  keyBits: '256',
  keyEncoding: 'hex',
  count: '1',
  retention: '7',
};

export const KIND_NAMES = { password: '密码', token: 'Token', key: '密钥', uuid: 'UUID' };

/** { int(max), bytes(n) } from crypto.getRandomValues, without modulo bias. */
export function createRandom(getRandomValues = (array) => globalThis.crypto.getRandomValues(array)) {
  const words = new Uint32Array(1);
  return {
    int(max) {
      if (!(max >= 1 && max <= 2 ** 32)) throw new RangeError('max out of range');
      // Reject the top sliver of 2^32 that does not divide evenly by max.
      const limit = 2 ** 32 - (2 ** 32 % max);
      for (;;) {
        getRandomValues(words);
        if (words[0] < limit) return words[0] % max;
      }
    },
    bytes(n) {
      const array = new Uint8Array(n);
      getRandomValues(array);
      return array;
    },
  };
}

const clamp = (value, min, max, fallback) => {
  const number = Math.round(Number(value));
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};
const pick = (random, chars) => chars[random.int(chars.length)];
const strip = (chars, noAmbiguous) => (noAmbiguous ? [...chars].filter((c) => !AMBIGUOUS.has(c)).join('') : chars);

export function passwordClasses(o) {
  return CHAR_CLASSES
    .filter(([key]) => o[key])
    .map(([key, label, chars]) => [key, label, strip(chars ?? SYMBOL_SETS[o.symbolSet] ?? SYMBOL_SETS.common, o.noAmbiguous)])
    .filter(([, , chars]) => chars.length);
}

/** A password with at least one character from each chosen class. */
export function generatePassword(o, random = createRandom()) {
  const classes = passwordClasses(o);
  if (!classes.length) throw new RangeError('至少选择一种字符');
  const length = clamp(o.length, Math.max(4, classes.length), 256, 20);
  const pool = classes.map(([, , chars]) => chars).join('');
  const chars = classes.map(([, , set]) => pick(random, set));
  while (chars.length < length) chars.push(pick(random, pool));
  // Fisher–Yates, so the guaranteed characters are not always in front.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = random.int(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function generateToken(o, random = createRandom()) {
  const chars = (TOKEN_FORMATS[o.tokenFormat] ?? TOKEN_FORMATS.alnum)[1];
  const length = clamp(o.tokenLength, 4, 512, 32);
  let text = '';
  for (let i = 0; i < length; i += 1) text += pick(random, chars);
  return text;
}

export function encodeBytes(bytes, encoding) {
  if (encoding === 'hex') return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const base64 = btoa(String.fromCharCode(...bytes));
  return encoding === 'base64url' ? base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : base64;
}

export function generateKey(o, random = createRandom()) {
  const bits = KEY_BITS.includes(o.keyBits) ? Number(o.keyBits) : 256;
  return encodeBytes(random.bytes(bits / 8), KEY_ENCODINGS[o.keyEncoding] ? o.keyEncoding : 'hex');
}

/** A version 4 (random) UUID. */
export function generateUuid(random = createRandom()) {
  const bytes = random.bytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = encodeBytes(bytes, 'hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** Bits of randomness in one value made with these options. */
export function entropyBits(o) {
  switch (o.kind) {
    case 'token': {
      const size = (TOKEN_FORMATS[o.tokenFormat] ?? TOKEN_FORMATS.alnum)[1].length;
      return clamp(o.tokenLength, 4, 512, 32) * Math.log2(size);
    }
    case 'key': return KEY_BITS.includes(o.keyBits) ? Number(o.keyBits) : 256;
    case 'uuid': return 122;
    default: {
      const classes = passwordClasses(o);
      if (!classes.length) return 0;
      const size = classes.reduce((sum, [, , chars]) => sum + chars.length, 0);
      return clamp(o.length, Math.max(4, classes.length), 256, 20) * Math.log2(size);
    }
  }
}

export function strengthLabel(bits) {
  if (bits < 40) return '弱';
  if (bits < 64) return '中等';
  if (bits < 100) return '强';
  return '很强';
}

export function generateSecrets(o, random = createRandom()) {
  const count = clamp(o.count, 1, 50, 1);
  const one = {
    password: () => generatePassword(o, random),
    token: () => generateToken(o, random),
    key: () => generateKey(o, random),
    uuid: () => generateUuid(random),
  }[o.kind] ?? (() => generatePassword(o, random));
  return Array.from({ length: count }, one);
}

/** A short description of what the options make, for the saved list. */
export function describeSecret(o) {
  switch (o.kind) {
    case 'token': return 'Token · ' + (TOKEN_FORMATS[o.tokenFormat] ?? TOKEN_FORMATS.alnum)[0] + ' · ' + clamp(o.tokenLength, 4, 512, 32) + ' 位';
    case 'key': return '密钥 · ' + (KEY_BITS.includes(o.keyBits) ? o.keyBits : '256') + ' 位 · ' + (KEY_ENCODINGS[o.keyEncoding] ?? KEY_ENCODINGS.hex);
    case 'uuid': return 'UUID v4';
    default: return '密码 · ' + clamp(o.length, 4, 256, 20) + ' 位';
  }
}

// ---------------------------------------------------------------------------
// Saved values: [{ id, value, kind, note, createdAt, expiresAt }], newest
// first; expiresAt is null for 永久.
// ---------------------------------------------------------------------------

export function expiryFor(retention, now) {
  if (retention === 'forever') return null;
  const days = Number(retention);
  return now + (Number.isFinite(days) && days > 0 ? days : 7) * DAY;
}

export function retentionOf(entry) {
  if (entry.expiresAt === null) return 'forever';
  const days = Math.round((entry.expiresAt - entry.createdAt) / DAY);
  return RETENTIONS.find(([key]) => Number(key) === days)?.[0] ?? '';
}

/** The entries that have not expired, dropping anything malformed. */
export function pruneHistory(entries, now) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => entry && typeof entry.value === 'string' && entry.value && typeof entry.id === 'string' &&
    Number.isFinite(entry.createdAt) && (entry.expiresAt === null || (Number.isFinite(entry.expiresAt) && entry.expiresAt > now)));
}

/**
 * Saves values in front of the list. A value already saved moves to the
 * front and keeps its note; its expiry only ever gets later.
 */
export function addToHistory(entries, values, { kind, retention, now, makeId }) {
  const expiresAt = expiryFor(retention, now);
  const later = (a, b) => (a === null || b === null ? null : Math.max(a, b));
  const byValue = new Map(entries.map((entry) => [entry.value, entry]));
  const added = values.map((value) => {
    const existing = byValue.get(value);
    if (existing) return { ...existing, expiresAt: later(existing.expiresAt, expiresAt) };
    return { id: makeId(), value, kind, note: '', createdAt: now, expiresAt };
  });
  const saved = new Set(values);
  return [...added, ...entries.filter((entry) => !saved.has(entry.value))].slice(0, HISTORY_LIMIT);
}

/** Keeps an entry for `retention` counted from now. */
export function setRetention(entries, id, retention, now) {
  return entries.map((entry) => (entry.id === id ? { ...entry, createdAt: now, expiresAt: expiryFor(retention, now) } : entry));
}

export function remainingText(entry, now) {
  if (entry.expiresAt === null) return '永久保存';
  const left = entry.expiresAt - now;
  if (left <= 0) return '已过期';
  // Rounded up, so a value saved for 30 days reads 还剩 30 天.
  if (left >= DAY) return '还剩 ' + Math.ceil(left / DAY) + ' 天';
  const hours = Math.floor(left / 3_600_000);
  return hours >= 1 ? '还剩 ' + hours + ' 小时' : '不到 1 小时后删除';
}

// Hidden values show no characters at all, only a hint of their length.
export const maskSecret = (value) => '•'.repeat(Math.min(24, value.length));
