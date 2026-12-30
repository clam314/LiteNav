// Remote icons, kept in this browser (IndexedDB) once they have loaded, so a
// new tab shows them without asking each site again. The browser's own cache
// already keeps icons whose sites allow it; this covers the rest: sites that
// forbid caching their icon, self-hosted services out of reach away from home,
// and the extension offline. A site that answers that it has no such icon is
// not asked again for a while either; nor is one that turns away both this
// module and the browser itself, such as a service behind a sign-in.
//
// An SVG opened from a blob: address (say with "open image in new tab") would
// run as a page of LiteNav's own origin, so SVG icons are kept as data:
// addresses instead, which have no origin.

const DB_NAME = 'litenav-icons';
const STORE = 'icons';
const SVG = 'image/svg+xml';
const DAY = 86400e3;
/** Asked again after this long; the kept picture shows meanwhile. */
export const ICON_FRESH = 7 * DAY;
/** Entries not refreshed for this long (the icon is no longer shown) are dropped. */
export const ICON_FORGET = 60 * DAY;
export const ICON_LIMIT = 512 * 1024;
/** An SVG is written out in the page as a data: address, so a large one stays with the browser. */
export const SVG_LIMIT = 128 * 1024;
/** Raised when more kinds are kept: what was left to the browser before is asked again at once. */
const SKIP_RULES = 2;

const entries = new Map(); // address → { url, at, blob? | data? | gone? | refused? | skip? }
const pictures = new Map(); // address → blob: or data: address of its kept picture
const tried = new Set(); // asked during this page's life
const queue = [];
let fetcher = null;
let database = null;
let active = 0;
let timer = 0;

/** What a picture is from its first bytes: its type, or '' when it is no picture. */
export function pictureType(bytes) {
  const starts = (...values) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0, 0, 1, 0)) return 'image/x-icon';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x52, 0x49, 0x46, 0x46) && [0x57, 0x45, 0x42, 0x50].every((value, index) => bytes[8 + index] === value)) return 'image/webp';
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).toLowerCase();
  return head.includes('<svg') && !head.includes('<html') ? SVG : '';
}

function dataAddress(bytes, type) {
  let text = '';
  for (let start = 0; start < bytes.length; start += 8192) text += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return 'data:' + type + ';base64,' + btoa(text);
}

/** The picture of a fetched icon: { blob }, { data } (SVG), { skip } (left to the browser: too large, a kind not known here) or { gone } (no picture). */
export async function pictureFrom(response) {
  if (Number(response.headers.get('content-length')) > ICON_LIMIT) {
    response.body?.cancel().catch(() => {});
    return { skip: true };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > ICON_LIMIT) return { skip: true };
  const type = bytes.length ? pictureType(bytes) : '';
  if (type === SVG) return bytes.length > SVG_LIMIT ? { skip: true } : { data: dataAddress(bytes, type) };
  if (type) return { blob: new Blob([bytes], { type }) };
  // AVIF, BMP, an SVG behind a long comment; but not a page sent as a picture.
  const declared = /^image\//i.test(response.headers.get('content-type') || '');
  const page = /<html|<!doctype html/i.test(new TextDecoder().decode(bytes.subarray(0, 512)));
  return bytes.length && declared && !page ? { skip: true } : { gone: true };
}

/** Whether the browser itself can show the picture at an address; null when it does not say in time. */
function browserShows(url, timeout) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    setTimeout(() => resolve(null), timeout);
    image.src = url;
  });
}

/** Asks the site itself: the extension, which may read other sites with access to websites. */
export function siteIconFetcher({ fetchImpl = globalThis.fetch?.bind(globalThis), timeout = 8000, shows = browserShows } = {}) {
  return async (url) => {
    let response;
    try {
      response = await fetchImpl(url, { credentials: 'omit', redirect: 'follow', headers: { Accept: 'image/*' }, signal: AbortSignal.timeout(timeout) });
    } catch {
      return null; // Offline or out of reach: asked again next time.
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) return null;
    if (response.status === 404 || response.status === 410) return { gone: true };
    // Turned away (403 and the like): the browser's own request may well get
    // it. If not, as behind a sign-in, there is no icon to be had here.
    if (!response.ok) {
      const shown = await shows(url, timeout);
      return shown === null ? null : shown ? { refused: true } : { gone: true };
    }
    return pictureFrom(response);
  };
}

/** Asks server.py (/api/icon), which fetches the icon and answers the same way. */
export function serverIconFetcher({ fetchImpl = globalThis.fetch?.bind(globalThis), timeout = 12000 } = {}) {
  return async (url) => {
    let response;
    try {
      response = await fetchImpl('/api/icon?url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(timeout) });
    } catch {
      return null;
    }
    if (response.ok) return pictureFrom(response);
    const answer = await response.json().catch(() => ({}));
    if (answer.icon === 'gone') return { gone: true };
    if (answer.icon === 'skip') return { skip: true };
    return null;
  };
}

/** The kept picture of a remote icon, as a blob: or data: address, or ''. */
export function keptIcon(url) {
  return pictures.get(url) || '';
}

/** Whether the site has no such icon, or lets nobody here have it (and nothing was kept before). */
export function goneIcon(url) {
  return Boolean(entries.get(url)?.gone);
}

/** Asks for a remote icon's picture after the page has drawn, once a page and at most weekly.
    failed: the browser just could not show it, so an icon left to the browser is asked about sooner. */
export function wantIcon(url, { failed = false } = {}) {
  if (tried.has(url)) return;
  const entry = entries.get(url);
  if (entry && Date.now() - entry.at < ICON_FRESH && !(failed && entry.refused)) return;
  tried.add(url);
  queue.push(url);
  schedule();
}

export function setIconFetcher(fetch) {
  fetcher = fetch;
  schedule();
}

function schedule() {
  if (timer || !fetcher || !queue.length) return;
  // The pictures are for the next time the page draws, so the page goes first.
  timer = setTimeout(() => { timer = 0; pump(); }, 500);
}

function pump() {
  while (fetcher && active < 4 && queue.length) {
    const url = queue.shift();
    active += 1;
    fetcher(url).then((answer) => remember(url, answer)).catch(() => {}).finally(() => { active -= 1; pump(); });
  }
}

/** Takes a fetcher's answer; exported for tests. */
export function remember(url, answer, now = Date.now()) {
  if (!answer) return;
  const before = entries.get(url);
  let entry;
  if (answer.blob) entry = { url, at: now, blob: answer.blob };
  else if (answer.data) entry = { url, at: now, data: answer.data };
  // A site that no longer serves its icon still shows the picture kept before.
  else if (before?.blob || before?.data) entry = { ...before, at: now };
  else if (answer.gone) entry = { url, at: now, gone: true };
  else if (answer.refused) entry = { url, at: now, refused: true };
  else entry = { url, at: now, skip: true, rules: SKIP_RULES };
  entries.set(url, entry);
  if (answer.blob || answer.data) show(entry);
  write(entry);
}

function show(entry) {
  pictures.set(entry.url, entry.data || URL.createObjectURL(entry.blob));
}

/** Reads the kept pictures before the page first draws. A slow or missing store does not hold it up. */
export function loadIcons({ timeout = 600 } = {}) {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  const work = open().then((db) => { database = db; return run('readonly', (store) => store.getAll()); }).then((list) => {
    const now = Date.now();
    for (const entry of list || []) {
      if (now - entry.at > ICON_FORGET) { run('readwrite', (store) => store.delete(entry.url)).catch(() => {}); continue; }
      if (entries.has(entry.url)) continue; // Fetched while the store was still opening.
      if (entry.skip && entry.rules !== SKIP_RULES) continue;
      entries.set(entry.url, entry);
      if (entry.blob || entry.data) show(entry);
    }
  }).catch(() => {});
  return Promise.race([work, new Promise((resolve) => setTimeout(resolve, timeout))]);
}

function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'url' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('图标缓存被占用'));
  });
}

function run(mode, work) {
  if (!database) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, mode);
    const request = work(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}

function write(entry) {
  run('readwrite', (store) => store.put(entry)).catch(() => {});
}
