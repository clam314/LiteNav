// Chrome account sync as a channel for the synced document: chrome.storage.sync
// carries it to every Chrome signed in to the same Google account.
//
// The store allows 8 KB per item and 100 KB in all, so the document is
// gzipped, base64-encoded and split into chunks. Chunks of each version live
// under keys of their own (ln.<generation>.<n>) and a meta item names the
// current generation and its hash: another device that has received the meta
// before all of its chunks waits for them instead of reading a mix.
export const META_KEY = 'ln.meta';
// 外观 and 角色陪伴 (sync-scope.js) travel in an item of their own, outside the
// ln. keys: builds from before them rewrite the document without the field,
// and would drop it on every write while newer ones put it back, without end.
// Those builds neither read this item nor remove it.
export const PERSONAL_SYNC_KEY = 'litenav.personal';
// chrome.storage.sync.QUOTA_BYTES_PER_ITEM is 8192, key included.
const PERSONAL_LIMIT_BYTES = 8000;
const PREFIX = 'ln.';
const CHUNK_CHARS = 7000;
// chrome.storage.sync.QUOTA_BYTES is 102400; leave room for the meta and keys.
export const SYNC_LIMIT_BYTES = 96 * 1024;
const QUOTA_BYTES = 102400;
// What items take of that quota: each key and its value as JSON.
const storedBytes = (items) => new TextEncoder().encode(Object.entries(items).map(([key, value]) => key + JSON.stringify(value)).join('')).length;

export class SyncQuotaError extends Error {}

async function pipe(bytes, stream) {
  const response = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await response.arrayBuffer());
}

function toBase64(bytes) {
  let text = '';
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(text);
}

const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function encodeDocument(document) {
  const json = JSON.stringify(document);
  const hash = await sha256(json);
  const packed = toBase64(await pipe(new TextEncoder().encode(json), new CompressionStream('gzip')));
  const chunks = [];
  for (let index = 0; index < packed.length; index += CHUNK_CHARS) chunks.push(packed.slice(index, index + CHUNK_CHARS));
  return { hash, generation: hash.slice(0, 12), chunks, bytes: packed.length, rawBytes: json.length };
}

export async function decodeDocument(chunks, hash) {
  const json = new TextDecoder().decode(await pipe(fromBase64(chunks.join('')), new DecompressionStream('gzip')));
  if (hash && await sha256(json) !== hash) return null;
  return JSON.parse(json);
}

// area is chrome.storage.sync, or a stand-in with the same get/set/remove.
export function createChromeSyncChannel({ area }) {
  return {
    id: 'chrome',

    // null when nothing was synced yet; { incomplete: true } while chunks are
    // still arriving from another device.
    async read() {
      const items = await area.get(null);
      const meta = items[META_KEY];
      if (!meta || typeof meta !== 'object') return null;
      const chunks = [];
      for (let index = 0; index < meta.chunks; index += 1) {
        const chunk = items[PREFIX + meta.generation + '.' + index];
        if (typeof chunk !== 'string') return { incomplete: true, meta };
        chunks.push(chunk);
      }
      let document;
      try { document = await decodeDocument(chunks, meta.hash); }
      catch { return { incomplete: true, meta }; }
      if (!document) return { incomplete: true, meta };
      const personal = items[PERSONAL_SYNC_KEY];
      if (personal && typeof personal === 'object' && !Array.isArray(personal)) document.personal = personal;
      else delete document.personal;
      return { document, hash: meta.hash, editedAt: meta.editedAt || null, writtenAt: meta.writtenAt || null, deviceId: meta.deviceId || null, seen: meta.seen || null, bytes: meta.bytes || 0,
        // Copies written before the field: their editedAt says the same.
        configEditedAt: 'configEditedAt' in meta ? meta.configEditedAt : meta.editedAt || null };
    },

    async write(fullDocument, { editedAt, configEditedAt = editedAt ?? null, deviceId, writtenAt = new Date().toISOString(), seen } = {}) {
      const { personal, ...document } = fullDocument;
      const personalBytes = personal ? new TextEncoder().encode(PERSONAL_SYNC_KEY + JSON.stringify(personal)).length : 0;
      // Never expected (each section is capped, PERSONAL_LIMIT), and never a reason to hold back the rest.
      const sendPersonal = personal && personalBytes <= PERSONAL_LIMIT_BYTES;
      const encoded = await encodeDocument(document);
      if (encoded.bytes + (sendPersonal ? personalBytes : 0) > SYNC_LIMIT_BYTES) {
        throw new SyncQuotaError('配置压缩后约 ' + Math.ceil(encoded.bytes / 1024) + ' KB，超过 Chrome 同步的容量（约 ' + Math.floor(SYNC_LIMIT_BYTES / 1024) + ' KB）');
      }
      const meta = { version: 1, generation: encoded.generation, chunks: encoded.chunks.length, hash: encoded.hash, bytes: encoded.bytes, editedAt, configEditedAt, writtenAt, deviceId, ...(seen ? { seen } : {}) };
      const items = { [META_KEY]: meta };
      encoded.chunks.forEach((chunk, index) => { items[PREFIX + encoded.generation + '.' + index] = chunk; });
      const current = await area.get(null);
      const existing = Object.keys(current);
      // Rewritten only when it changed: each write counts against the quota.
      // A copy without it leaves the item as it is (nobody syncs those sections then).
      if (sendPersonal && JSON.stringify(current[PERSONAL_SYNC_KEY]) !== JSON.stringify(personal)) items[PERSONAL_SYNC_KEY] = personal;
      const stale = existing.filter((key) => key.startsWith(PREFIX) && key !== META_KEY && !(key in items));
      if (storedBytes({ ...current, ...items }) <= QUOTA_BYTES) {
        // The new version in one write, then the old chunks go: if the write
        // fails, the old version is still whole. Chunks left over go next time.
        await area.set(items);
        if (stale.length) await area.remove(stale).catch(() => {});
      } else {
        // No room for both. A failed write puts the old chunks back: a meta
        // without its chunks would keep every device waiting for them.
        await area.remove(stale);
        try { await area.set(items); }
        catch (error) {
          await area.set(Object.fromEntries(stale.map((key) => [key, current[key]]))).catch(() => {});
          throw error;
        }
      }
      return { hash: encoded.hash, bytes: encoded.bytes };
    },

    async clear() {
      const keys = Object.keys(await area.get(null)).filter((key) => key.startsWith(PREFIX));
      if (keys.length) await area.remove(keys);
    },
  };
}
