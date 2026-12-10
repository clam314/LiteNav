// 稍后读: pages kept to read later, newest first. Shared by the page and the
// extension's right-click menu; the rules for what is kept are in
// state-model.js (cleanReadLater, pruneReadLater) and server.py.
import { normalizeUrl, pruneReadLater, readLaterExpiry, dataIcon } from './state-model.js';

export { pruneReadLater, readLaterExpiry };

const canonical = (url) => String(url || '').replace(/\/+$/, '');
const DAY = 24 * 60 * 60 * 1000;

// Only a web address or an inlined picture is kept as the page's icon.
const iconOf = (value) => (typeof value === 'string' && /^https?:\/\//i.test(value) && value.length <= 4096 ? value : dataIcon(value));

/**
 * Puts a page in front of the list. A page already there moves to the front
 * as if added now (its time to be cleaned up starts again) and keeps its
 * title unless it had none. Returns { entries, entry, existed }.
 */
export function addReadLater(entries, { url, title = '', icon = '' }, { now = new Date(), id }) {
  const address = normalizeUrl(url);
  const list = Array.isArray(entries) ? entries : [];
  const found = list.find((entry) => canonical(entry.url) === canonical(address));
  const cleanTitle = String(title || '').trim().slice(0, 300);
  const pageIcon = iconOf(icon);
  const entry = found
    ? { ...found, title: found.title || cleanTitle, addedAt: now.toISOString(), ...(!found.icon && pageIcon ? { icon: pageIcon } : {}) }
    : { id, url: address, title: cleanTitle, addedAt: now.toISOString(), ...(pageIcon ? { icon: pageIcon } : {}) };
  return { entries: [entry, ...list.filter((item) => item !== found)], entry, existed: Boolean(found) };
}

/** 3 天后清理 / 1 天内清理, or '' when cleanup is off. */
export function readLaterLeft(entry, settings, now = Date.now()) {
  const expiry = readLaterExpiry(entry, settings);
  if (expiry === null) return '';
  const days = Math.ceil((expiry - now) / DAY);
  return days <= 1 ? '1 天内清理' : days + ' 天后清理';
}
