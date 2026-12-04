// Reads the QR codes in a picture, in the page. jsQR is loaded on first use:
// Chrome's own BarcodeDetector is missing on Windows and on plain-HTTP pages.
import { ToolError } from './tools-core.js';
import { qrText } from './qr-core.js';

const MAX_SIDE = 4096;
const MAX_CODES = 10;
// Larger pictures (long screenshots) are read in overlapping squares.
const TILE = 2000;
const OVERLAP = 500;
const MAX_TILES = 60;

let reader;
function loadReader() {
  reader ??= import('./vendor/jsqr/jsQR-1.4.0.js').then(() => globalThis.jsQR).catch((error) => { reader = undefined; throw error; });
  return reader;
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  // Transparent pictures are read as they look on a white page.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  return { canvas, context };
}

const BORDER = 16;
function drawn(image, scale, x = 0, y = 0, width = image.naturalWidth, height = image.naturalHeight) {
  const [w, h] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  const result = makeCanvas(w + BORDER * 2, h + BORDER * 2);
  result.context.drawImage(image, x, y, width, height, BORDER, BORDER, w, h);
  return result;
}

// jsQR finds one code at a time: each one found is painted over.
function scan(jsQR, { canvas, context }) {
  const codes = [];
  for (let attempt = 0; attempt < MAX_CODES; attempt += 1) {
    const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
    if (!code) break;
    const text = qrText(code);
    if (text) codes.push(text);
    const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = code.location;
    context.fillStyle = '#fff';
    context.beginPath();
    for (const { x, y } of [topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner]) context.lineTo(x, y);
    context.closePath();
    context.fill();
  }
  return codes;
}

/** The contents of the codes in an image element that has loaded. */
export async function readQrCodes(image) {
  const { naturalWidth: width, naturalHeight: height } = image;
  if (!width || !height) throw new ToolError('无法读取这张图片');
  let jsQR;
  try { jsQR = await loadReader(); } catch { throw new ToolError('识别组件没有载入，请检查网络后重试'); }
  const longest = Math.max(width, height);
  const found = new Set();
  const look = async (...area) => {
    for (const code of scan(jsQR, drawn(image, ...area))) found.add(code);
    // Lets the page draw between attempts.
    await new Promise((resolve) => { setTimeout(resolve); });
  };
  // Large codes and photos read best made smaller, small ones at full size;
  // a picture may hold both.
  await look(Math.min(1, 1400 / longest));
  if (longest > MAX_SIDE) {
    const starts = (length) => Array.from({ length: Math.max(1, Math.ceil((length - OVERLAP) / (TILE - OVERLAP))) }, (_, i) => i * (TILE - OVERLAP));
    const tiles = starts(height).flatMap((y) => starts(width).map((x) => [x, y]));
    for (const [x, y] of tiles.slice(0, MAX_TILES)) await look(1, x, y, Math.min(TILE, width - x), Math.min(TILE, height - y));
  } else if (longest > 1400) await look(1);
  for (const side of [700, 350, longest < 500 ? longest * 3 : 0]) {
    if (!found.size && side && side !== longest) await look(side / longest);
  }
  return [...found].slice(0, MAX_CODES);
}
