// 二维码: makes QR codes (versions 1–40, UTF-8 bytes) and reads what common
// ones hold. Pure functions, no DOM access. Pictures are read in qr-reader.js.
import { ToolError } from './tools-core.js';

export const QR_LEVELS = [['L', '低（7%）'], ['M', '中（15%）'], ['Q', '较高（25%）'], ['H', '高（30%）']];

// Per version 1–40: error correction codewords in each block, and blocks.
const ECC_PER_BLOCK = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
const BLOCKS = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};
const LEVEL_BITS = { L: 1, M: 0, Q: 3, H: 2 };

// Codewords a version holds, once the fixed patterns are taken out.
function totalCodewords(version) {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    bits -= (25 * align - 10) * align - 55;
    if (version >= 7) bits -= 36;
  }
  return bits >> 3;
}
const dataCodewords = (version, level) => totalCodewords(version) - ECC_PER_BLOCK[level][version - 1] * BLOCKS[level][version - 1];

/** The most UTF-8 bytes a version holds: mode (4 bits) and length come first. */
export const qrCapacity = (version, level) => Math.floor((dataCodewords(version, level) * 8 - 4 - (version < 10 ? 8 : 16)) / 8);

// Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1.
function multiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) z = ((z << 1) ^ ((z >>> 7) * 0x11d)) ^ (((y >>> i) & 1) * x);
  return z;
}

function generator(degree) {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) result[j] = multiply(result[j], root) ^ (result[j + 1] ?? 0);
    root = multiply(root, 2);
  }
  return result;
}

function remainder(data, divisor) {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    if (factor) divisor.forEach((value, i) => { result[i] ^= multiply(value, factor); });
  }
  return result;
}

function codewords(bytes, version, level) {
  const capacity = dataCodewords(version, level);
  const bits = [];
  const push = (value, length) => { for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1); };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  for (let filler = 0xec; data.length < capacity; filler ^= 0xec ^ 0x11) data.push(filler);

  // Blocks, the later ones one codeword longer, then read across them.
  const count = BLOCKS[level][version - 1];
  const divisor = generator(ECC_PER_BLOCK[level][version - 1]);
  const short = Math.floor(capacity / count);
  const longer = capacity % count;
  const blocks = [];
  for (let i = 0, at = 0; i < count; i += 1) {
    const length = short + (i >= count - longer ? 1 : 0);
    const part = data.slice(at, at + length);
    at += length;
    blocks.push([part, remainder(part, divisor)]);
  }
  const out = [];
  for (let i = 0; i <= short; i += 1) for (const [part] of blocks) if (i < part.length) out.push(part[i]);
  for (let i = 0; i < divisor.length; i += 1) for (const [, ecc] of blocks) out.push(ecc[i]);
  return out;
}

function alignmentPositions(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const positions = [6];
  for (let at = version * 4 + 10; positions.length < count; at -= step) positions.splice(1, 0, at);
  return positions;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// How hard a pattern is to scan: long runs, blocks, finder look-alikes, imbalance.
function penalty(modules, size) {
  let score = 0;
  let dark = 0;
  const lines = [];
  for (let i = 0; i < size; i += 1) {
    let row = '';
    let column = '';
    for (let j = 0; j < size; j += 1) { row += modules[i * size + j]; column += modules[j * size + i]; dark += modules[i * size + j]; }
    lines.push(row, column);
  }
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    score += 40 * (line.match(/(?=00001011101|10111010000)/g) ?? []).length;
  }
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const at = y * size + x;
      if (modules[at] === modules[at + 1] && modules[at] === modules[at + size] && modules[at] === modules[at + size + 1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((dark * 20) / (size * size) - 10));
}

/** { version, size, modules }: modules is size × size, 1 for dark. Takes text or bytes. */
export function encodeQr(text, level = 'M') {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  let version = 1;
  while (version <= 40 && qrCapacity(version, level) < bytes.length) version += 1;
  if (version > 40) {
    throw new ToolError('内容太长：' + bytes.length + ' 字节，当前容错率最多 ' + qrCapacity(40, level) + ' 字节（约 ' + Math.floor(qrCapacity(40, level) / 3) + ' 个汉字）' + (level === 'L' ? '' : '，可以降低容错率再试'));
  }
  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size);
  const fixed = new Uint8Array(size * size);
  const set = (x, y, value) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y * size + x] = value ? 1 : 0;
    fixed[y * size + x] = 1;
  };

  for (let i = 0; i < size; i += 1) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) { const ring = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, ring !== 2 && ring !== 4); }
    }
  }
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((cx, i) => positions.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, (bits >>> i) & 1);
      set(b, a, (bits >>> i) & 1);
    }
  }
  const drawFormat = (mask) => {
    const data = (LEVEL_BITS[level] << 3) | mask;
    let rest = data;
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i += 1) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i));
    set(8, size - 8, 1);
  };
  drawFormat(0);

  // Two columns at a time from the right, up and down in turn.
  const data = codewords(bytes, version, level);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (fixed[y * size + x] || index >= data.length * 8) continue;
        modules[y * size + x] = (data[index >>> 3] >>> (7 - (index & 7))) & 1;
        index += 1;
      }
    }
  }

  const applyMask = (mask) => {
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (!fixed[y * size + x] && MASKS[mask](x, y)) modules[y * size + x] ^= 1;
  };
  let best = 0;
  let lowest = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty(modules, size);
    if (score < lowest) { lowest = score; best = mask; }
    applyMask(mask);
  }
  applyMask(best);
  drawFormat(best);
  return { version, size, modules };
}

// Scanners need four modules of white around the code.
export const QR_MARGIN = 4;

export function qrSvg({ size, modules }, pixels = 512) {
  const full = size + QR_MARGIN * 2;
  let path = '';
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!modules[y * size + x]) continue;
      let end = x + 1;
      while (end < size && modules[y * size + end]) end += 1;
      path += 'M' + (x + QR_MARGIN) + ' ' + (y + QR_MARGIN) + 'h' + (end - x) + 'v1h-' + (end - x) + 'z';
      x = end;
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + pixels + '" height="' + pixels + '" viewBox="0 0 ' + full + ' ' + full + '" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h' + full + 'v' + full + 'H0z"/><path d="' + path + '"/></svg>';
}

/** What a code read by jsQR says. Bytes that are not UTF-8 it leaves out: older Chinese codes hold GBK. */
export function qrText(code) {
  return code.chunks.map((chunk) => {
    if (chunk.text || !chunk.bytes?.length) return chunk.text ?? '';
    return new TextDecoder('gbk').decode(Uint8Array.from(chunk.bytes));
  }).join('');
}

/** The fields of a WIFI:T:WPA;S:name;P:password;; code, or null. */
export function parseWifi(text) {
  const match = /^WIFI:([\s\S]*)$/i.exec(String(text).trim());
  if (!match) return null;
  const fields = {};
  for (const [, key, value] of match[1].matchAll(/([A-Z]\w*):((?:\\[\s\S]|[^;\\])*);/gi)) fields[key.toUpperCase()] = value.replace(/\\([\s\S])/g, '$1');
  if (!fields.S) return null;
  const open = !fields.T || /^nopass$/i.test(fields.T);
  return { ssid: fields.S, password: fields.P ?? '', security: open ? '无密码' : fields.T, hidden: /^true$/i.test(fields.H ?? '') };
}
