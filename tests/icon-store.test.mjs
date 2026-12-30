import test from 'node:test';
import assert from 'node:assert/strict';
import { pictureType, pictureFrom, siteIconFetcher, serverIconFetcher, remember, keptIcon, goneIcon, wantIcon, setIconFetcher, ICON_LIMIT, SVG_LIMIT } from '../public/icon-store.js';
import { brandIcon } from '../public/icons.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ICO = Uint8Array.from([0, 0, 1, 0, 1, 0, 16, 16]);
const text = (value) => new TextEncoder().encode(value);

test('pictureType tells raster pictures from SVG and from pages', () => {
  assert.equal(pictureType(PNG), 'image/png');
  assert.equal(pictureType(ICO), 'image/x-icon');
  assert.equal(pictureType(text('GIF89a')), 'image/gif');
  assert.equal(pictureType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(pictureType(text('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(pictureType(text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')), 'image/svg+xml');
  assert.equal(pictureType(text('<!doctype html><html><body><svg></svg>')), '', 'a page that happens to hold an SVG is no picture');
  assert.equal(pictureType(text('Not found')), '');
});

test('pictureFrom keeps pictures, SVG as a data: address, and leaves large ones to the browser', async () => {
  const kept = await pictureFrom(new Response(PNG));
  assert.equal(kept.blob.type, 'image/png');
  const drawing = '<svg xmlns="http://www.w3.org/2000/svg"><title>图标</title>' + '<path d="M0 0"/>'.repeat(1000) + '</svg>';
  const { data, ...rest } = await pictureFrom(new Response(text(drawing)));
  assert.deepEqual(rest, {}, 'no blob: an SVG opened from one would run as a page of this origin');
  assert.match(data, /^data:image\/svg\+xml;base64,/);
  assert.equal(Buffer.from(data.split(',')[1], 'base64').toString('utf8'), drawing);
  assert.deepEqual(await pictureFrom(new Response(text('<svg>' + ' '.repeat(SVG_LIMIT) + '</svg>'))), { skip: true });
  assert.deepEqual(await pictureFrom(new Response(text('<html>single-page app</html>'))), { gone: true }, 'SPAs answer /favicon.ico with their page');
  assert.deepEqual(await pictureFrom(new Response(new Uint8Array(0))), { gone: true });
  const typed = (body, type) => pictureFrom(new Response(body, { headers: { 'content-type': type } }));
  assert.deepEqual(await typed(text('\0\0\0\x1cftypavif'), 'image/avif'), { skip: true }, 'a kind not known here may still show in the browser');
  assert.deepEqual(await typed(text('<!doctype html><html></html>'), 'image/x-icon'), { gone: true }, 'a page sent as a picture is none');
  assert.deepEqual(await pictureFrom(new Response(new Uint8Array(ICON_LIMIT + 1))), { skip: true });
  assert.deepEqual(await pictureFrom(new Response(PNG, { headers: { 'content-length': String(ICON_LIMIT + 1) } })), { skip: true });
});

test('siteIconFetcher: missing icons are gone, outages are asked again', async () => {
  const answer = (response) => siteIconFetcher({ fetchImpl: async () => response, shows: async () => true })('https://a.com/favicon.ico');
  assert.equal((await answer(new Response(ICO))).blob.type, 'image/x-icon');
  assert.deepEqual(await answer(new Response('', { status: 404 })), { gone: true });
  assert.deepEqual(await answer(new Response('', { status: 403 })), { refused: true }, 'the site may still answer the browser itself');
  assert.equal(await answer(new Response('', { status: 503 })), null);
  assert.equal(await answer(new Response('', { status: 429 })), null);
  assert.equal(await siteIconFetcher({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } })('https://a.com/x.ico'), null);
  let request;
  await siteIconFetcher({ fetchImpl: async (url, options) => { request = options; return new Response(PNG); } })('https://a.com/x.png');
  assert.equal(request.credentials, 'omit');
});

test('serverIconFetcher reads /api/icon answers', async () => {
  let asked;
  const answer = (response) => serverIconFetcher({ fetchImpl: async (url) => { asked = url; return response; } })('http://nas.home:8096/web/favicon.png?v=2');
  assert.equal((await answer(new Response(PNG, { headers: { 'content-type': 'image/png' } }))).blob.type, 'image/png');
  assert.equal(asked, '/api/icon?url=' + encodeURIComponent('http://nas.home:8096/web/favicon.png?v=2'));
  assert.deepEqual(await answer(Response.json({ icon: 'gone' }, { status: 404 })), { gone: true });
  assert.deepEqual(await answer(Response.json({ icon: 'skip' }, { status: 415 })), { skip: true });
  assert.equal(await answer(Response.json({ error: '暂时无法读取图标' }, { status: 502 })), null);
  assert.equal(await answer(Response.json({ error: '只能读取已保存网址的图标' }, { status: 403 })), null);
});

test('brandIcon shows a kept picture and skips an icon the site does not have', () => {
  const site = 'https://kept.example/';
  remember('https://kept.example/icon.png', { blob: new Blob([PNG], { type: 'image/png' }) });
  const kept = keptIcon('https://kept.example/icon.png');
  assert.match(kept, /^blob:/);
  const shown = brandIcon('https://kept.example/icon.png', 'Kept', '', site);
  assert.ok(shown.includes(`src="${kept}"`));
  assert.doesNotMatch(shown, /data-site-icon/, 'a kept picture needs no fallback');

  remember('https://gone.example/missing.png', { gone: true });
  assert.ok(goneIcon('https://gone.example/missing.png'));
  assert.match(brandIcon('https://gone.example/missing.png', 'Gone', '', 'https://gone.example/'), /src="https:\/\/gone.example\/favicon.ico"/, 'straight to the site favicon');
  remember('https://gone.example/favicon.ico', { gone: true });
  assert.match(brandIcon('https://gone.example/missing.png', 'Gone', '', 'https://gone.example/'), /src="\/icons\/link.svg"/);

  // A site that later has no icon keeps showing the picture from before.
  remember('https://kept.example/icon.png', { gone: true });
  assert.equal(keptIcon('https://kept.example/icon.png'), kept);
  assert.ok(!goneIcon('https://kept.example/icon.png'));

  // Oversized icons: the address itself, with its fallbacks as before.
  remember('https://vector.example/logo.svg', { skip: true });
  const vector = brandIcon('https://vector.example/logo.svg', 'Vector', '', 'https://vector.example/');
  assert.match(vector, /src="https:\/\/vector.example\/logo.svg" data-site-icon="https:\/\/vector.example\/favicon.ico"/);
});

test('brandIcon shows a kept SVG, with the next icon behind it in case it does not draw', () => {
  const address = 'https://drawn.example/favicon.svg?v=18';
  const data = 'data:image/svg+xml;base64,PHN2Zy8+';
  remember(address, { data });
  assert.equal(keptIcon(address), data);
  const shown = brandIcon(address, 'Drawn', '', 'https://drawn.example/');
  assert.ok(shown.includes(`src="${data}" data-site-icon="https://drawn.example/favicon.ico"`));
  for (const answer of [{ gone: true }, { refused: true }, { skip: true }]) {
    remember(address, answer);
    assert.equal(keptIcon(address), data, 'a site that stops serving it keeps the picture from before');
  }
});

test('an icon refused to LiteNav is passed over only when the browser cannot show it either', async () => {
  const refusing = (shown) => siteIconFetcher({ fetchImpl: async () => new Response('', { status: 401 }), shows: async () => shown });
  const pass = async (url, shown) => remember(url, await refusing(shown)(url));

  // A site that turns the fetcher away but answers the browser.
  await pass('https://picky.example/favicon.ico', true);
  assert.ok(!goneIcon('https://picky.example/favicon.ico'));
  assert.match(brandIcon('', 'Picky', '', 'https://picky.example/'), /src="https:\/\/picky.example\/favicon.ico"/);

  // Behind a sign-in.
  await pass('https://sub.example/favicon.ico', false);
  assert.ok(goneIcon('https://sub.example/favicon.ico'));
  assert.doesNotMatch(brandIcon('', 'Sub', '', 'https://sub.example/'), /sub.example/);
  // No answer in time says nothing.
  assert.equal(await refusing(null)('https://sub.example/favicon.ico'), null);

  // Asked again later, it shows as soon as the browser or LiteNav gets it.
  await pass('https://sub.example/favicon.ico', true);
  assert.ok(!goneIcon('https://sub.example/favicon.ico'));
  remember('https://sub.example/favicon.ico', { blob: new Blob([PNG], { type: 'image/png' }) });
  assert.match(keptIcon('https://sub.example/favicon.ico'), /^blob:/);
});

test('an icon left to the browser is asked about again as soon as the browser cannot show it', async () => {
  const asked = [];
  setIconFetcher(async (url) => { asked.push(url); return null; });
  remember('https://left.example/a.ico', { refused: true });
  remember('https://left.example/b.ico', { refused: true });
  remember('https://left.example/c.avif', { skip: true });
  wantIcon('https://left.example/a.ico');
  wantIcon('https://left.example/b.ico', { failed: true });
  wantIcon('https://left.example/c.avif', { failed: true });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(asked.filter((url) => url.startsWith('https://left.example/')), ['https://left.example/b.ico']);
  setIconFetcher(null);
});
