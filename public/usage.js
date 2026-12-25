// How often and how lately each site was opened, for 最近使用 and for ordering
// 常用 by use. Kept per browser (chrome.storage.local in the extension, so its
// address-bar search can count too; localStorage otherwise) and never synced:
// every click would otherwise be a change to send.
export const USAGE_KEY = 'litenav.usage';
// An open counts half as much after this long, so "frequent" means lately.
export const HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const KEEP = 1000;

export const decayedScore = (entry, now = Date.now()) => entry ? entry.score * 0.5 ** (Math.max(0, now - entry.last) / HALF_LIFE_MS) : 0;

// links (the configuration's) tell whether the site is in the row of 最近使用
// already: it then keeps its place there, and otherwise joins at the front.
export function recordOpen(usage, id, now = Date.now(), links = []) {
  const entry = usage[id];
  const since = recentSites(usage, links, now).row.some((link) => link.id === id) ? joinedAt(entry) : now;
  const next = { ...usage, [id]: { score: decayedScore(entry, now) + 1, count: (entry?.count || 0) + 1, last: now, since } };
  const ids = Object.keys(next);
  if (ids.length <= KEEP) return next;
  // The ones opened longest ago go first.
  ids.sort((a, b) => next[b].last - next[a].last);
  return Object.fromEntries(ids.slice(0, KEEP).map((key) => [key, next[key]]));
}

// 最近使用 on the home page: sites opened on this browser that are not in 常用.
export const RECENT_COUNT = 12;
// However little used, the ones opened last are always in the row.
const RECENT_LATEST = 4;
const LATELY_MS = 14 * 24 * 60 * 60 * 1000;
// When a site joined the row; records from before that was kept only have the last open.
const joinedAt = (entry) => entry.since ?? entry.last;

// row: what the home page shows. In order of joining, so opening a site that is
// there moves nothing; once full, the least used make room rather than the ones
// opened longest ago, so a few one-off visits do not push out regular ones.
// earlier: the others, most recently opened first.
export function recentSites(usage, links, now = Date.now()) {
  const opened = links.filter((link) => !link.pinned && usage[link.id]).sort((a, b) => usage[b.id].last - usage[a.id].last);
  const lately = (link) => now - usage[link.id].last < LATELY_MS;
  const rest = opened.slice(RECENT_LATEST).sort((a, b) => lately(b) - lately(a) || decayedScore(usage[b.id], now) - decayedScore(usage[a.id], now));
  const row = [...opened.slice(0, RECENT_LATEST), ...rest.slice(0, RECENT_COUNT - RECENT_LATEST)]
    .sort((a, b) => joinedAt(usage[b.id]) - joinedAt(usage[a.id]));
  return { row, earlier: opened.filter((link) => !row.includes(link)) };
}

// Most used first (by the fading score); ties keep the given order.
export function byUse(links, usage, now = Date.now()) {
  return links.map((link, index) => ({ link, index, score: decayedScore(usage[link.id], now) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.link);
}

// The storage of this browser: chrome.storage.local in the extension, else
// localStorage, both behind the same get/set.
export function usageArea() {
  if (globalThis.location?.protocol === 'chrome-extension:' && globalThis.chrome?.storage?.local) return chrome.storage.local;
  return {
    async get(key) {
      try { const text = globalThis.localStorage.getItem(key); return text ? { [key]: JSON.parse(text) } : {}; }
      catch { return {}; }
    },
    async set(items) {
      try { for (const [key, value] of Object.entries(items)) globalThis.localStorage.setItem(key, JSON.stringify(value)); }
      catch { /* Blocked storage: counts last while the page is open. */ }
    },
  };
}

export function createUsageStore(area = usageArea(), now = () => Date.now()) {
  let queue = Promise.resolve();
  // The last known opens, for when the storage fails: the page keeps showing them.
  let known = {};
  const read = async () => {
    const value = (await area.get(USAGE_KEY))[USAGE_KEY];
    known = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return known;
  };
  // One change at a time, so two quick opens both count.
  const change = (next) => {
    const done = queue.then(async () => {
      known = next(await read());
      await area.set({ [USAGE_KEY]: known });
      return known;
    });
    queue = done.catch(() => {});
    return done;
  };
  return {
    load: read,
    record: (id, links) => change((usage) => recordOpen(usage, id, now(), links)).catch(() => known),
    clear: () => change(() => ({})),
    // Takes a clear back; what was opened since stays.
    restore: (cleared) => change((usage) => ({ ...cleared, ...usage })),
  };
}
