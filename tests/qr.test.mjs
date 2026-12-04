import test from 'node:test';
import assert from 'node:assert/strict';
import { QR_LEVELS, QR_MARGIN, encodeQr, parseWifi, qrText, qrCapacity, qrSvg } from '../public/qr-core.js';
import { ToolError } from '../public/tools-core.js';
import { TOOLS, toolsMarkup } from '../public/tools.js';

globalThis.self ??= globalThis;
await import('../public/vendor/jsqr/jsQR-1.4.0.js');

function read({ size, modules }, scale = 3) {
  const side = (size + QR_MARGIN * 2) * scale;
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < size * scale; y += 1) {
    for (let x = 0; x < size * scale; x += 1) {
      if (modules[Math.floor(y / scale) * size + Math.floor(x / scale)]) pixels.fill(0, ((y + QR_MARGIN * scale) * side + x + QR_MARGIN * scale) * 4, ((y + QR_MARGIN * scale) * side + x + QR_MARGIN * scale) * 4 + 3);
    }
  }
  return globalThis.jsQR(pixels, side, side);
}

test('capacities match the standard', () => {
  assert.deepEqual(QR_LEVELS.map(([level]) => qrCapacity(1, level)), [17, 14, 11, 7]);
  assert.deepEqual(QR_LEVELS.map(([level]) => qrCapacity(40, level)), [2953, 2331, 1663, 1273]);
});

test('every version and error correction level reads back, when full', () => {
  for (const [level] of QR_LEVELS) {
    for (let version = 1; version <= 40; version += 1) {
      const text = 'LiteNav-0123456789/'.repeat(200).slice(0, qrCapacity(version, level));
      const qr = encodeQr(text, level);
      assert.equal(qr.version, version);
      // jsQR 1.4.0 looks for version 23's alignment marks at 74 instead of 78,
      // more than the lowest level can make up for.
      if (version === 23 && level === 'L') continue;
      const code = read(qr);
      assert.equal(code?.data, text, version + level);
      assert.equal(code.version, version);
    }
  }
});

test('Chinese, emoji and links read back', () => {
  for (const text of ['https://www.example.com/轻航?q=1', '你好 👋', 'a']) assert.equal(read(encodeQr(text)).data, text);
  assert.throws(() => encodeQr('轻'.repeat(1000), 'M'), ToolError);
  assert.throws(() => encodeQr('轻'.repeat(1000), 'L'), (error) => !/降低容错率/.test(error.message));
});

test('GBK codes, which jsQR answers empty, are read too', () => {
  const code = read(encodeQr(Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4])));
  assert.equal(code.data, '');
  assert.equal(qrText(code), '中文');
  assert.equal(qrText(read(encodeQr('你好 a'))), '你好 a');
});

test('the SVG draws every dark module once', () => {
  const qr = encodeQr('轻航');
  const svg = qrSvg(qr, 300);
  assert.match(svg, /width="300" height="300"/);
  const drawn = new Uint8Array(qr.size * qr.size);
  for (const [, x, y, width] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-/g)) for (let i = 0; i < Number(width); i += 1) drawn[(y - QR_MARGIN) * qr.size + (x - QR_MARGIN) + i] += 1;
  assert.deepEqual(drawn, qr.modules);
});

test('Wi-Fi codes are split into fields', () => {
  assert.deepEqual(parseWifi('WIFI:T:WPA;S:My\\;Home;P:a\\:b\\\\c;H:true;;'), { ssid: 'My;Home', password: 'a:b\\c', security: 'WPA', hidden: true });
  assert.deepEqual(parseWifi('WIFI:S:Cafe;;'), { ssid: 'Cafe', password: '', security: '无密码', hidden: false });
  assert.equal(parseWifi('https://a.com'), null);
});

test('二维码 is in the toolbox', () => {
  assert.ok(TOOLS.some((tool) => tool.id === 'qr' && tool.group === 'codec'));
  assert.match(toolsMarkup('qr'), /data-qr-file/);
});
