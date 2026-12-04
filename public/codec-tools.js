// 编码解码 tools: 编码解码 (with automatic recognition), JWT 解析, 哈希计算 and
// 进制转换. Pure functions, no DOM access. The hashes are written out here
// because crypto.subtle is missing on plain-HTTP pages, which is how a
// self-hosted 轻航 is usually opened.
import { ToolError, decodeUrl, parseJson, stringifyJson, isMap, Num } from './tools-core.js';

const utf8 = (text) => new TextEncoder().encode(text);

/** Bytes as text; null when they are not valid in that charset. */
function bytesToText(bytes, charset = 'utf-8') {
  try { return new TextDecoder(charset, { fatal: true }).decode(bytes); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Bytes ⇄ text alphabets
// ---------------------------------------------------------------------------

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

// Takes Base64 and Base64URL, with or without padding and line breaks.
function fromBase64(text) {
  const body = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!body || !/^[A-Za-z0-9+/]+$/.test(body) || body.length % 4 === 1) return null;
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

function toBase32(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += BASE32[(value >>> bits) & 31]; }
    value &= (1 << bits) - 1;
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31];
  return out.padEnd(Math.ceil(out.length / 8) * 8, '=');
}

function fromBase32(text) {
  const body = text.replace(/\s+/g, '').replace(/=+$/, '').toUpperCase();
  if (!body || !/^[A-Z2-7]+$/.test(body) || [1, 3, 6].includes(body.length % 8)) return null;
  const out = [];
  let bits = 0;
  let value = 0;
  for (const c of body) {
    value = (value << 5) | BASE32.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 255); value &= (1 << bits) - 1; }
  }
  return Uint8Array.from(out);
}

// Base58 works on the whole input as one number, so its cost is quadratic.
const BASE58_LIMIT = 10_000;

function convertBase(digits, from, to) {
  const out = [];
  for (const digit of digits) {
    let carry = digit;
    for (let i = 0; i < out.length; i += 1) { carry += out[i] * from; out[i] = carry % to; carry = Math.floor(carry / to); }
    while (carry) { out.push(carry % to); carry = Math.floor(carry / to); }
  }
  let zeros = 0;
  while (zeros < digits.length && digits[zeros] === 0) zeros += 1;
  return [...new Array(zeros).fill(0), ...out.reverse()];
}

function toBase58(bytes) {
  if (bytes.length > BASE58_LIMIT) throw new ToolError('Base58 只适合短内容，请不要超过 ' + BASE58_LIMIT + ' 字节');
  return convertBase([...bytes], 256, 58).map((digit) => BASE58[digit]).join('');
}

function fromBase58(text) {
  const body = text.replace(/\s+/g, '');
  if (!body || body.length > BASE58_LIMIT || /[^1-9A-HJ-NP-Za-km-z]/.test(body)) return null;
  return Uint8Array.from(convertBase([...body].map((c) => BASE58.indexOf(c)), 58, 256));
}

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// e4bda0, E4 BD A0, e4:bd:a0, 0xe4,0xbd and \xe4\xbd.
function fromHex(text) {
  const body = text.replace(/0x|\\x/gi, '').replace(/[\s,:;-]+/g, '');
  if (!body || body.length % 2 || /[^0-9a-f]/i.test(body)) return null;
  return Uint8Array.from(body.match(/../g), (pair) => parseInt(pair, 16));
}

function fromBinary(text) {
  const body = text.replace(/[\s,]+/g, '');
  if (!body || body.length % 8 || /[^01]/.test(body)) return null;
  return Uint8Array.from(body.match(/.{8}/g), (byte) => parseInt(byte, 2));
}

// ---------------------------------------------------------------------------
// Character codes, Morse, 核心价值观
// ---------------------------------------------------------------------------

const LINK_START = /^(?:https?|ftp|magnet|ed2k|thunder|flashget|qqdl):/i;
const validCode = (code) => code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);

// Code points, as "104 116 116 112" or "20320,22909".
function fromDecimal(text) {
  const codes = text.trim().split(/[\s,;]+/).filter(Boolean);
  if (!codes.length || !codes.every((code) => /^\d{1,7}$/.test(code) && validCode(Number(code)))) return null;
  return codes.map((code) => String.fromCodePoint(Number(code))).join('');
}

// \u4f60, \u{1f600}, \x41, %u4f60 and U+4F60.
const UNICODE_ESCAPE = /\\u\{([0-9a-f]{1,6})\}|(?:\\u|%u|U\+)([0-9a-f]{4})|\\x([0-9a-f]{2})/gi;
function fromUnicode(text) {
  // Consecutive \x bytes are UTF-8, as C, Python and nginx logs write them.
  const joined = text.replace(/(?:\\x[0-9a-f]{2})+/gi, (run) => bytesToText(fromHex(run)) ?? run);
  return joined.replace(UNICODE_ESCAPE, (all, long, short, byte) => {
    const code = parseInt(long ?? short ?? byte, 16);
    return code <= 0x10ffff ? (code > 0xffff ? String.fromCodePoint(code) : String.fromCharCode(code)) : all;
  });
}

const toUnicode = (text) => text.replace(/[^\x00-\x7f]/g, (unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', bull: '•', times: '×', divide: '÷', deg: '°', yen: '¥', euro: '€', pound: '£',
  cent: '¢', sect: '§', laquo: '«', raquo: '»', larr: '←', rarr: '→', uarr: '↑', darr: '↓', ensp: '\u2002', emsp: '\u2003', plusmn: '±',
};
const fromHtml = (text) => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex, decimal, name) => {
  if (name) return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : all;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return code && validCode(code) ? String.fromCodePoint(code) : all;
});
const toHtml = (text) => text.replace(/[&<>"']|[^\x00-\x7f]/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? '&#' + c.codePointAt(0) + ';');

const MORSE = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--',
  N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
  0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', "'": '.----.', '!': '-.-.--', '/': '-..-.', '(': '-.--.', ')': '-.--.-', '&': '.-...',
  ':': '---...', ';': '-.-.-.', '=': '-...-', '+': '.-.-.', '-': '-....-', _: '..--.-', '"': '.-..-.', $: '...-..-', '@': '.--.-.',
};
const MORSE_LETTERS = new Map(Object.entries(MORSE).map(([letter, code]) => [code, letter]));

// Chinese has no Morse of its own here: online tools write the character's
// code point in binary, 0 as a dot and 1 as a dash. This does the same.
function toMorse(text) {
  const letter = (c) => {
    if (MORSE[c]) return MORSE[c];
    if (c.codePointAt(0) < 0x80) throw new ToolError('摩斯密码里没有「' + c + '」这个符号');
    return c.codePointAt(0).toString(2).replace(/0/g, '.').replace(/1/g, '-');
  };
  return text.trim().split(/\s+/).filter(Boolean).map((word) => [...word.toUpperCase()].map(letter).join(' ')).join(' / ');
}

function fromMorse(text) {
  const source = text.trim().replace(/[·•・。]/g, '.').replace(/[—–−_－]/g, '-');
  if (!source || /[^.\-/|\s]/.test(source)) return null;
  // Where spaces are used a slash parts words; otherwise it parts letters.
  const spaced = /\s/.test(source);
  const words = spaced ? source.split(/\s*[/|]\s*|\s{3,}|\n/) : [source.replace(/[/|]/g, ' ')];
  const letters = words.map((word) => word.split(/\s+/).filter(Boolean).map((code) => {
    if (MORSE_LETTERS.has(code)) return MORSE_LETTERS.get(code);
    const point = code.length >= 8 && code.length <= 21 ? parseInt(code.replace(/\./g, '0').replace(/-/g, '1'), 2) : 0;
    return point > 0x7f && validCode(point) ? String.fromCodePoint(point) : null;
  }));
  if (letters.some((word) => word.includes(null))) return null;
  return letters.filter((word) => word.length).map((word) => word.join('')).join(' ');
}

// Each hex digit of the UTF-8 bytes is one of the twelve words, or for A–F a
// pair: 诚信 + (n − 10) or 友善 + (n − 6).
const VALUES = ['富强', '民主', '文明', '和谐', '自由', '平等', '公正', '法治', '爱国', '敬业', '诚信', '友善'];
const toValues = (text) => [...toHex(utf8(text))].map((c) => {
  const n = parseInt(c, 16);
  return n < 10 ? VALUES[n] : VALUES[10] + VALUES[n - 10];
}).join('');

function fromValues(text) {
  const body = text.replace(/[\s,，、。]+/g, '');
  if (!body || body.length % 2) return null;
  const numbers = body.match(/../g).map((word) => VALUES.indexOf(word));
  if (numbers.includes(-1)) return null;
  let hex = '';
  for (let i = 0; i < numbers.length; i += 1) {
    let n = numbers[i];
    if (n >= 10) { i += 1; n = numbers[i] + (n === 10 ? 10 : 6); }
    if (!(n < 16)) return null;
    hex += n.toString(16);
  }
  return fromHex(hex);
}

const rot13 = (text) => text.replace(/[a-z]/gi, (c) => {
  const base = c <= 'Z' ? 65 : 97;
  return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
});
const reverse = (text) => [...text].reverse().join('');

// thunder://, flashget:// and qqdl:// wrap an ordinary link in Base64.
const DOWNLOAD_LINK = /\b(thunder|flashget|qqdl):\/\/([A-Za-z0-9+/=_-]+)(?:%3D)*/gi;
function openDownloadLink(scheme, body) {
  const bytes = fromBase64(body) ?? fromBase64(body.replace(/\/+$/, ''));
  if (!bytes) return null;
  const link = bytesToText(bytes) ?? bytesToText(bytes, 'gbk');
  if (link === null) return null;
  return scheme.toLowerCase() === 'thunder' ? link.replace(/^AA([\s\S]*)ZZ$/, '$1') : link.replace(/^\[FLASHGET\]([\s\S]*)\[FLASHGET\]$/i, '$1');
}

// Opens every such link in a text and keeps the words around them.
function fromDownloadLink(text, accept = (link) => link) {
  let found = false;
  const result = text.replace(DOWNLOAD_LINK, (all, scheme, body) => {
    const link = accept(openDownloadLink(scheme, body));
    if (link === null) return all;
    found = true;
    return link;
  });
  return found ? result : null;
}

// ---------------------------------------------------------------------------
// The formats. `bytes` decodes to bytes (then to text in the chosen charset),
// `text` straight to text; both answer null for input that is not this format.
// ---------------------------------------------------------------------------

const FORMATS = {
  base64: { label: 'Base64', bytes: fromBase64, encode: (text) => toBase64(utf8(text)) },
  base64url: { label: 'Base64URL', bytes: fromBase64, encode: (text) => toBase64(utf8(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') },
  base32: { label: 'Base32', bytes: fromBase32, encode: (text) => toBase32(utf8(text)) },
  base58: { label: 'Base58', bytes: fromBase58, encode: (text) => toBase58(utf8(text)) },
  hex: { label: '十六进制', bytes: fromHex, encode: (text) => toHex(utf8(text)) },
  binary: { label: '二进制', bytes: fromBinary, encode: (text) => Array.from(utf8(text), (byte) => byte.toString(2).padStart(8, '0')).join(' ') },
  decimal: { label: '十进制字符码', text: fromDecimal, encode: (text) => Array.from(text, (c) => c.codePointAt(0)).join(' ') },
  unicode: { label: 'Unicode 转义（\\u4f60）', text: fromUnicode, encode: toUnicode },
  html: { label: 'HTML 实体（&#20320;）', text: fromHtml, encode: toHtml },
  morse: { label: '摩斯密码', text: fromMorse, encode: toMorse },
  values: { label: '核心价值观编码', bytes: fromValues, encode: toValues },
  thunder: { label: '迅雷 / 快车 / 旋风链接', text: fromDownloadLink, encode: (text) => 'thunder://' + toBase64(utf8('AA' + text.trim() + 'ZZ')) },
  rot13: { label: 'ROT13', text: rot13, encode: rot13 },
  reverse: { label: '倒序文字', text: reverse, encode: reverse },
};
const ENCODE_LABELS = { thunder: '迅雷链接' };

export const DECODE_FORMATS = [['auto', '自动识别'], ...Object.entries(FORMATS).filter(([key]) => key !== 'base64url').map(([key, { label }]) => [key, key === 'base64' ? 'Base64 / Base64URL' : label])];
export const ENCODE_FORMATS = Object.entries(FORMATS).map(([key, { label }]) => [key, ENCODE_LABELS[key] ?? label]);

export function encodeText(text, format) {
  return FORMATS[format].encode(text);
}

/** Decodes one chosen format. `invalid` marks bytes the charset could not read. */
export function decodeText(text, format, charset = 'utf-8') {
  const { label, bytes: decodeBytes, text: decodeString } = FORMATS[format];
  if (format === 'base64') {
    const parts = base64Parts(text);
    if (parts.length > 1) {
      const decoded = parts.map((part) => decodeText(part, format, charset));
      return { text: decoded.map((part) => part.text).join('\n'), invalid: decoded.some((part) => part.invalid) };
    }
  }
  const result = decodeBytes ? decodeBytes(text) : decodeString(text);
  if (result === null) throw new ToolError('这段内容不是有效的' + (/^[A-Za-z]/.test(label) ? ' ' : '') + label);
  if (!decodeBytes) return { text: result, invalid: false };
  const decoded = bytesToText(result, charset);
  return decoded === null ? { text: new TextDecoder(charset).decode(result), invalid: true } : { text: decoded, invalid: false };
}

// Several lines are either one value wrapped at a fixed width, or one value
// each, as when somebody sends a list of links.
function base64Parts(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return [text];
  const decoded = lines.map((line) => { const bytes = fromBase64(line); return bytes && bytesToText(bytes); });
  if (decoded.some((line) => line === null)) return fromBase64(text) || !lines.every(fromBase64) ? [text] : lines;
  const width = lines[0].length;
  const wrapped = lines.slice(0, -1).every((line) => line.length === width) && lines.at(-1).length <= width && !lines[0].endsWith('=');
  return wrapped && !decoded.slice(1).every((line) => LINK_START.test(line)) ? [text] : lines;
}

// ---------------------------------------------------------------------------
// 自动识别
// ---------------------------------------------------------------------------

// Decoding random letters gives control characters or scripts nobody here
// writes; real content is ASCII, Chinese, Japanese, Korean, symbols or emoji.
const READABLE = /^(?:[\t\n\r\x20-\x7e\u00a0-\u00ff\u2000-\u206f\u20a0-\u27bf\u3000-\u30ff\u3400-\u9fff\uac00-\ud7a3\ufe0f\uff00-\uffef]|[\u{1f000}-\u{1faff}\u{20000}-\u{323af}])+$/u;
const readable = (text) => (typeof text === 'string' && text.trim() && READABLE.test(text) ? text : null);
const readableBytes = (bytes) => (bytes ? readable(bytesToText(bytes)) : null);

const changed = (decoded, source) => (decoded !== null && decoded !== source ? decoded : null);

function base64Lines(text) {
  const parts = base64Parts(text).map(base64Candidate);
  return parts.includes(null) ? null : parts.join('\n');
}

function base64Candidate(text) {
  const body = text.replace(/\s+/g, '');
  // Plain words and numbers are made of the same letters: real Base64 of this
  // length mixes capitals and small letters, or ends in padding.
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(body)) return null;
  if (!body.endsWith('=') && (body.length < 8 || !/[A-Z]/.test(body) || !/[a-z]/.test(body) || /^[A-Z][a-z]+$/.test(body))) return null;
  return readableBytes(fromBase64(body));
}

// In order: formats with an unmistakable look first.
const DETECTORS = [
  ['下载工具链接', (text) => fromDownloadLink(text, readable)],
  ['Data URL', (text) => {
    const match = /^data:[^,]*?(;base64)?,([\s\S]+)$/i.exec(text);
    return match ? (match[1] ? readableBytes(fromBase64(match[2])) : readable(decodeUrl(match[2]).text)) : null;
  }],
  // The slogan itself, or a line of it, is not a code.
  ['核心价值观编码', (text) => (VALUES.join('').includes(text.replace(/[\s,，、。]+/g, '')) ? null : readableBytes(fromValues(text)))],
  ['摩斯密码', (text) => {
    // Not a Markdown rule or a row of dots: at least three letters, with both signs.
    const decoded = fromMorse(text);
    return decoded && decoded.replace(/\s/g, '').length >= 3 && /[.·•・。]/.test(text) && /[-—–−_－]/.test(text) ? readable(decoded) : null;
  }],
  ['二进制', (text) => readableBytes(fromBinary(text))],
  ['Unicode 转义', (text) => changed(readable(fromUnicode(text)), text)],
  ['HTML 实体', (text) => changed(readable(fromHtml(text)), text)],
  ['URL 编码', (text) => {
    if (!/%[0-9a-f]{2}/i.test(text)) return null;
    const result = decodeUrl(text);
    const decoded = result.invalid ? decodeUrl(text, { charset: 'gbk' }) : result;
    return decoded.invalid ? null : changed(readable(decoded.text), text);
  }],
  ['十六进制', (text) => {
    const digits = text.replace(/[^0-9a-f]/gi, '').length;
    if (digits < 12 && !/0x|\\x/i.test(text)) return null;
    const decoded = readableBytes(fromHex(text));
    // A card or order number has no letters either, and can happen to decode.
    return decoded && (digits >= 24 || /[a-fx]/i.test(text) || /^\d+$/.test(decoded)) ? decoded : null;
  }],
  ['十进制字符码', (text) => {
    const codes = text.trim().split(/[\s,;]+/).map(Number);
    // Marks out of 100 are not characters; small letters and Chinese are above.
    return codes.length >= 5 && codes.every((code) => code >= 32) && codes.some((code) => code > 100) ? readable(fromDecimal(text)) : null;
  }],
  // Words in capitals are made of the same letters; a code has digits too.
  ['Base32', (text) => (/^[A-Z2-7\s]{8,}=*$/.test(text) && (/[2-7]/.test(text) || text.endsWith('=')) ? readableBytes(fromBase32(text)) : null)],
  ['Base64', base64Lines],
  ['Base58', (text) => (/^[1-9A-HJ-NP-Za-km-z]{12,512}$/.test(text) && /[A-Z]/.test(text) && /[a-z]/.test(text) ? readableBytes(fromBase58(text)) : null)],
  ['ROT13', (text) => (LINK_START.test(rot13(text)) ? rot13(text) : null)],
  ['倒序文字', (text) => (LINK_START.test(reverse(text)) ? reverse(text) : null)],
  // aHR0cHM6Ly9w去掉中文YW4uYmFpZHUuY29t: filler put in to get past filters.
  ['Base64（已去掉混入的文字）', (text) => {
    if (/\s/.test(text) || !/^[A-Za-z0-9+/_-]/.test(text) || !/[^\x00-\x7f]/.test(text)) return null;
    const decoded = base64Candidate(text.replace(/[^A-Za-z0-9+/=_-]/g, ''));
    return decoded && LINK_START.test(decoded) ? decoded : null;
  }],
  // 链接：aHR0cHM6Ly9… 提取码：ab12: only the encoded parts are replaced.
  ['文中的 Base64', (text) => changed(text.replace(/(?<![A-Za-z0-9+/=_.%-])[A-Za-z0-9+/_-]{12,}={0,2}(?![A-Za-z0-9+/=_%-]|\.[A-Za-z0-9])/g, (run) => base64Candidate(run) ?? run), text)],
];

const MAX_LAYERS = 12;
const AUTO_LIMIT = 500_000;

/** Opens `text` layer by layer until nothing more is recognized. */
export function autoDecode(text) {
  let current = String(text).trim();
  const steps = [];
  if (current.length > AUTO_LIMIT) throw new ToolError('内容太长，无法自动识别，请选择具体的编码');
  while (current && steps.length < MAX_LAYERS) {
    let found = null;
    for (const [label, detect] of DETECTORS) {
      const decoded = detect(current);
      if (decoded !== null) { found = { label, text: decoded.trim() }; break; }
    }
    if (!found || found.text === current) break;
    steps.push(found);
    current = found.text;
  }
  // A decoded address may hold Chinese or spaces, where a link in running text
  // would end: links come from before a closing URL 编码 layer when it has any.
  const before = steps.at(-1)?.label === 'URL 编码' ? steps.at(-2)?.text ?? String(text) : current;
  const links = findLinks(before);
  return { text: current, steps, links: links.length ? links : findLinks(current) };
}

/** What an undecodable text looks like, when that is known. */
export function describeUnknown(text) {
  const body = String(text).trim();
  if (parseJwtParts(body)) return '这是一个 JWT，请用「JWT 解析」查看内容';
  if (/^[0-9a-f]+$/i.test(body)) {
    const name = { 32: 'MD5', 40: 'SHA-1 或磁力链接的特征码', 64: 'SHA-256', 128: 'SHA-512' }[body.length];
    if (name) return '长度像 ' + name + '；哈希是单向的，无法还原成原文';
  }
  return '';
}

// Punctuation after a link is not part of it, nor is a bracket opened before it.
function trimLink(link) {
  let end = link.length;
  for (; end; end -= 1) {
    const last = link[end - 1];
    const body = link.slice(0, end);
    const open = { ')': '(', ']': '[' }[last];
    if (!(open ? body.split(last).length > body.split(open).length : /[.,;!]/.test(last))) break;
  }
  return link.slice(0, end);
}

/** Links in a text, with a bare 40-digit hash offered as a magnet link. */
export function findLinks(text) {
  const source = String(text);
  const links = source.match(/(?:https?|ftp):\/\/[^\s<>"'“”‘’，。；、！（）【】《》\u3400-\u9fff]+|magnet:\?[^\s<>"'，。；]+|ed2k:\/\/\|file\|[^\s<>"]+/gi) ?? [];
  if (/^[0-9a-f]{40}$/i.test(source.trim())) links.push('magnet:?xt=urn:btih:' + source.trim());
  return [...new Set(links.map(trimLink))].slice(0, 50);
}

// ---------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------

function parseJwtParts(text) {
  // Copied from a terminal or a config file it may be wrapped or in quotes.
  const parts = String(text).trim().replace(/^["'`]+|["'`,;]+$/g, '').replace(/^(?:authorization:\s*)?bearer\s+/i, '').replace(/\s+/g, '').split('.');
  if (parts.length !== 3 || !parts.every((part, index) => /^[A-Za-z0-9_-]+$/.test(part) || (index === 2 && !part))) return null;
  const [header, payload] = parts.slice(0, 2).map((part) => {
    const bytes = fromBase64(part);
    const json = bytes && bytesToText(bytes);
    if (!json) return null;
    try { return parseJson(json).value; } catch { return null; }
  });
  return isMap(header) && isMap(payload) ? { header, payload, signature: parts[2] } : null;
}

const JWT_TIMES = [['iat', '签发时间'], ['nbf', '生效时间'], ['exp', '过期时间']];

/** Reads a JWT; the signature is not verified. */
export function decodeJwt(text, now = Date.now()) {
  const jwt = parseJwtParts(text);
  if (!jwt) throw new ToolError('这不是有效的 JWT：应当是用两个点隔开的三段 Base64URL');
  const times = [];
  for (const [key, label] of JWT_TIMES) {
    const value = jwt.payload.get(key);
    const seconds = value instanceof Num ? Number(value.json) : NaN;
    if (Number.isFinite(seconds) && Math.abs(seconds) < 8.64e12) times.push({ key, label, ms: seconds * 1000 });
  }
  const at = (key) => times.find((time) => time.key === key)?.ms;
  const state = at('exp') !== undefined && at('exp') <= now ? 'expired' : at('nbf') > now ? 'pending' : at('exp') === undefined ? 'endless' : 'valid';
  const algorithm = jwt.header.get('alg');
  return {
    text: '// Header\n' + stringifyJson(jwt.header) + '\n\n// Payload\n' + stringifyJson(jwt.payload),
    algorithm: typeof algorithm === 'string' ? algorithm : '', signed: Boolean(jwt.signature), times, state,
  };
}

// ---------------------------------------------------------------------------
// Hashes
// ---------------------------------------------------------------------------

// SHA-2's constants are the first 64 bits of the fractions of the primes'
// square and cube roots; SHA-256 uses the upper halves of the same numbers.
function rootFraction(prime, degree) {
  const target = BigInt(prime) << BigInt(64 * degree);
  let low = 0n;
  let high = 1n << 70n;
  while (high - low > 1n) {
    const middle = (low + high) >> 1n;
    if (middle ** BigInt(degree) <= target) low = middle; else high = middle;
  }
  return low & 0xffffffffffffffffn;
}

let constants;
function sha2Constants() {
  if (constants) return constants;
  const primes = [];
  for (let n = 2; primes.length < 80; n += 1) if (primes.every((prime) => n % prime)) primes.push(n);
  const halves = (values) => Int32Array.from(values.flatMap((value) => [Number(value >> 32n) | 0, Number(value & 0xffffffffn) | 0]));
  constants = { k: halves(primes.map((prime) => rootFraction(prime, 3))), h: halves(primes.slice(0, 8).map((prime) => rootFraction(prime, 2))) };
  return constants;
}

// The message, 0x80, zeros, then its length in bits.
function pad(bytes, block, littleEndian = false) {
  const lengthSize = block / 8;
  const padded = new Uint8Array(Math.ceil((bytes.length + 1 + lengthSize) / block) * block);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bytes.length / 0x20000000);
  const low = (bytes.length << 3) >>> 0;
  view.setUint32(padded.length - 8, littleEndian ? low : high, littleEndian);
  view.setUint32(padded.length - 4, littleEndian ? high : low, littleEndian);
  return view;
}

const wordsToHex = (words) => Array.from(words, (word) => (word >>> 0).toString(16).padStart(8, '0')).join('');
const rotl = (x, n) => (x << n) | (x >>> (32 - n));
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

const MD5_SHIFTS = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
const MD5_K = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

export function md5(bytes) {
  const view = pad(bytes, 64, true);
  const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);
  for (let offset = 0; offset < view.byteLength; offset += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i += 1) {
      const round = i >> 4;
      const f = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
      const g = round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
      const sum = (a + f + MD5_K[i] + view.getInt32(offset + g * 4, true)) | 0;
      [a, d, c, b] = [d, c, b, (b + rotl(sum, MD5_SHIFTS[round][i % 4])) | 0];
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
  }
  const out = new DataView(new ArrayBuffer(16));
  state.forEach((word, i) => out.setInt32(i * 4, word, true));
  return toHex(new Uint8Array(out.buffer));
}

export function sha1(bytes) {
  const view = pad(bytes, 64);
  const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  const w = new Int32Array(80);
  for (let offset = 0; offset < view.byteLength; offset += 64) {
    for (let i = 0; i < 80; i += 1) w[i] = i < 16 ? view.getInt32(offset + i * 4) : rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = state;
    for (let i = 0; i < 80; i += 1) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const next = (rotl(a, 5) + f + e + k + w[i]) | 0;
      e = d; d = c; c = rotl(b, 30); b = a; a = next;
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d; state[4] += e;
  }
  return wordsToHex(state);
}

export function sha256(bytes) {
  const constant = sha2Constants();
  const view = pad(bytes, 64);
  const state = Int32Array.from({ length: 8 }, (_, i) => constant.h[i * 2]);
  const w = new Int32Array(64);
  for (let offset = 0; offset < view.byteLength; offset += 64) {
    for (let i = 0; i < 64; i += 1) {
      if (i < 16) { w[i] = view.getInt32(offset + i * 4); continue; }
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + constant.k[i * 2] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] += word; });
  }
  return wordsToHex(state);
}

// 64-bit words as pairs of 32-bit halves: BigInt is many times slower.
export function sha512(bytes) {
  const { k, h: initial } = sha2Constants();
  const view = pad(bytes, 128);
  const state = Int32Array.from(initial);
  const w = new Int32Array(160);
  const v = new Int32Array(16);
  // The upper half of x rotated right by n (n < 32); swap the halves for the lower.
  const rot = (high, low, n) => (high >>> n) | (low << (32 - n));
  for (let offset = 0; offset < view.byteLength; offset += 128) {
    for (let i = 0; i < 32; i += 1) w[i] = view.getInt32(offset + i * 4);
    for (let i = 32; i < 160; i += 2) {
      const [xh, xl, yh, yl] = [w[i - 30], w[i - 29], w[i - 4], w[i - 3]];
      const s0h = rot(xh, xl, 1) ^ rot(xh, xl, 8) ^ (xh >>> 7);
      const s0l = rot(xl, xh, 1) ^ rot(xl, xh, 8) ^ rot(xl, xh, 7);
      const s1h = rot(yh, yl, 19) ^ rot(yl, yh, 29) ^ (yh >>> 6);
      const s1l = rot(yl, yh, 19) ^ rot(yh, yl, 29) ^ rot(yl, yh, 6);
      const low = (w[i - 31] >>> 0) + (s0l >>> 0) + (w[i - 13] >>> 0) + (s1l >>> 0);
      w[i + 1] = low;
      w[i] = w[i - 32] + s0h + w[i - 14] + s1h + Math.floor(low / 2 ** 32);
    }
    v.set(state);
    for (let i = 0; i < 160; i += 2) {
      const [ah, al, bh, bl, ch, cl, , , eh, el, fh, fl, gh, gl, hh, hl] = v;
      const S1h = rot(eh, el, 14) ^ rot(eh, el, 18) ^ rot(el, eh, 9);
      const S1l = rot(el, eh, 14) ^ rot(el, eh, 18) ^ rot(eh, el, 9);
      const low1 = (hl >>> 0) + (S1l >>> 0) + (((el & fl) ^ (~el & gl)) >>> 0) + (k[i + 1] >>> 0) + (w[i + 1] >>> 0);
      const t1h = (hh + S1h + ((eh & fh) ^ (~eh & gh)) + k[i] + w[i] + Math.floor(low1 / 2 ** 32)) | 0;
      const S0h = rot(ah, al, 28) ^ rot(al, ah, 2) ^ rot(al, ah, 7);
      const S0l = rot(al, ah, 28) ^ rot(ah, al, 2) ^ rot(ah, al, 7);
      const low2 = (low1 >>> 0) + (S0l >>> 0) + (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0);
      const high2 = t1h + S0h + ((ah & bh) ^ (ah & ch) ^ (bh & ch)) + Math.floor(low2 / 2 ** 32);
      const lowE = (v[7] >>> 0) + (low1 >>> 0);
      const highE = v[6] + t1h + Math.floor(lowE / 2 ** 32);
      v.copyWithin(2, 0, 14);
      v[0] = high2; v[1] = low2; v[8] = highE; v[9] = lowE;
    }
    for (let i = 0; i < 16; i += 2) {
      const low = (state[i + 1] >>> 0) + (v[i + 1] >>> 0);
      state[i + 1] = low;
      state[i] += v[i] + Math.floor(low / 2 ** 32);
    }
  }
  return wordsToHex(state);
}

const CRC_TABLE = Int32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});
export function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return wordsToHex([~crc]);
}

const HASHES = [['MD5', md5], ['SHA-1', sha1], ['SHA-256', sha256], ['SHA-512', sha512], ['CRC32', crc32]];

/** Every hash of the text's UTF-8 bytes, and which one equals `expected`. */
export function hashText(text, { uppercase = false, expected = '' } = {}) {
  const bytes = utf8(text);
  const rows = HASHES.map(([name, hash]) => [name, uppercase ? hash(bytes).toUpperCase() : hash(bytes)]);
  const wanted = expected.trim().toLowerCase();
  return { rows, bytes: bytes.length, compared: Boolean(wanted), match: wanted ? rows.find(([, value]) => value.toLowerCase() === wanted)?.[0] ?? null : null };
}

// ---------------------------------------------------------------------------
// 进制转换
// ---------------------------------------------------------------------------

const RADIX_PREFIX = { '0x': 16, '0o': 8, '0b': 2 };
const RADIX_NAMES = { 2: '二进制', 8: '八进制', 10: '十进制', 16: '十六进制', 36: '三十六进制' };

/** Whole numbers of any size between bases; 自动 goes by 0x / 0o / 0b or letters. */
export function convertRadix(input, from = 'auto') {
  let body = String(input).normalize('NFKC').replace(/[\s_,]/g, '').toLowerCase();
  const negative = body.startsWith('-');
  body = body.replace(/^[+-]/, '');
  const prefix = RADIX_PREFIX[body.slice(0, 2)];
  const radix = from === 'auto' ? prefix ?? (/^[0-9]*[a-f][0-9a-f]*$/.test(body) ? 16 : 10) : Number(from);
  // 0b1 is also a hexadecimal number, so a prefix only counts for its own base.
  if (prefix === radix) body = body.slice(2);
  const digits = [...body].map((c) => parseInt(c, 36));
  if (!digits.length) throw new ToolError('请输入整数');
  if (digits.length > 5000) throw new ToolError('数字太长，最多 5000 位');
  if (digits.some((digit) => !(digit < radix))) throw new ToolError('不是有效的' + RADIX_NAMES[radix] + '整数');
  let value = 0n;
  for (const digit of digits) value = value * BigInt(radix) + BigInt(digit);
  const sign = negative && value ? '-' : '';
  return {
    radix, name: RADIX_NAMES[radix], bits: value.toString(2).length,
    rows: [10, 16, 2, 8, 36].map((base) => [RADIX_NAMES[base], sign + value.toString(base)]),
  };
}
