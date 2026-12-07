// 外观 and 角色陪伴 for 云同步. Pages keep them in localStorage, which the
// background worker (where sync also runs) cannot read, so extension pages
// mirror them into chrome.storage.local (PERSONAL_KEY) both ways:
// - a change made here is recorded with the time it was made;
// - a value a sync brought (origin 'sync') is written back to localStorage,
//   and the page's own listeners pick it up as if another tab had changed it.
// Every computer mirrors them, synced or not, so turning the section on later
// knows which computer changed it last (newerPersonal in sync-scope.js).
import { stableJson } from './sync-merge.js';
import { PERSONAL_LIMIT, PERSONAL_SECTIONS } from './sync-scope.js';

export const PERSONAL_KEY = 'litenav.personal';
export const PERSONAL_EVENT = 'litenav-personal';
export const THEME_KEY = 'litenav.theme';
export const COMPANION_BUTTON_KEY = 'litenav.companionButton';
// companion-model.js's key, named here so the background worker need not load the companion.
export const PREFERENCES_KEY = 'guihang.companion.preferences';
const THEMES = ['dark', 'light', 'system'];
// With 随机切换 on, the character shown is the rotation's pick, not a setting.
const PICKED = ['characterId', 'costumeKey', 'skillAction'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const samePersonal = (a, b) => stableJson(a ?? null) === stableJson(b ?? null);

// A value from another computer, or null when it is not one this build can use.
export function cleanPersonal(section, value) {
  if (!isObject(value) || JSON.stringify(value).length > PERSONAL_LIMIT) return null;
  if (section === 'appearance') return THEMES.includes(value.theme) ? { theme: value.theme } : null;
  if (section === 'companion') {
    if (value.preferences !== null && !isObject(value.preferences)) return null;
    return { preferences: value.preferences ?? null, button: value.button !== false };
  }
  return null;
}

// The synced document's personal field, cleaned: { section: { value, editedAt } }.
export function cleanPersonalField(field) {
  const result = {};
  if (!isObject(field)) return result;
  for (const section of PERSONAL_SECTIONS) {
    const entry = field[section];
    const value = cleanPersonal(section, entry?.value);
    if (value) result[section] = { value, editedAt: typeof entry.editedAt === 'string' ? entry.editedAt : null };
  }
  return result;
}

export const companionSetting = (preferences) => {
  if (!isObject(preferences)) return null;
  if (!preferences.random) return preferences;
  const setting = { ...preferences };
  for (const key of PICKED) delete setting[key];
  return setting;
};

// The record in chrome.storage.local, changed under one lock by pages and the worker.
export function createPersonalStore({ area, withLock }) {
  const read = async () => ({ ...((await area.get(PERSONAL_KEY))[PERSONAL_KEY] || {}) });
  return {
    read,
    // change(record) returns the next record, or nothing to leave it.
    async update(change) {
      return withLock(async () => {
        const current = await read();
        const next = await change(current);
        if (!next) return current;
        await area.set({ [PERSONAL_KEY]: next });
        return next;
      });
    },
  };
}

// ---- Pages ----

function readStorage(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStorage(key, value) {
  try {
    if (localStorage.getItem(key) === value) return;
    localStorage.setItem(key, value);
  } catch { return; }
  // The page's own listeners only hear other tabs: tell them too.
  globalThis.dispatchEvent?.(new StorageEvent('storage', { key, newValue: value, storageArea: localStorage }));
}

export function readPersonal(section) {
  if (section === 'appearance') {
    const theme = readStorage(THEME_KEY);
    return { theme: THEMES.includes(theme) ? theme : 'dark' };
  }
  let preferences = null;
  try { preferences = JSON.parse(readStorage(PREFERENCES_KEY)); } catch { /* Unreadable: none. */ }
  return { preferences: companionSetting(isObject(preferences) ? preferences : null), button: readStorage(COMPANION_BUTTON_KEY) !== 'hidden' };
}

export function applyPersonal(section, value) {
  if (section === 'appearance') {
    writeStorage(THEME_KEY, value.theme);
    return;
  }
  if (value.preferences) {
    let current = null;
    try { current = JSON.parse(readStorage(PREFERENCES_KEY)); } catch { /* Replaced. */ }
    const next = { ...value.preferences };
    // A rotating companion keeps showing its own pick here.
    if (next.random && isObject(current)) for (const key of PICKED) if (key in current) next[key] = current[key];
    if (!samePersonal(next, current)) writeStorage(PREFERENCES_KEY, JSON.stringify(next));
  }
  writeStorage(COMPANION_BUTTON_KEY, value.button ? 'shown' : 'hidden');
}

// When each section was last changed on this computer and not yet recorded:
// { section: time }. A page marks the change in the same step it makes it, so
// none is missed, whether or not the bridge was listening yet.
export const PERSONAL_EDITS_KEY = 'litenav.personalEdits';

function readEdits() {
  try {
    const edits = JSON.parse(readStorage(PERSONAL_EDITS_KEY));
    return isObject(edits) ? edits : {};
  } catch { return {}; }
}

// Pages call this right after changing 外观 or a companion setting themselves.
export function markPersonalEdit(section, at = new Date()) {
  try { localStorage.setItem(PERSONAL_EDITS_KEY, JSON.stringify({ ...readEdits(), [section]: at.toISOString() })); }
  catch { /* Storage blocked: nothing is kept to sync either. */ }
  globalThis.dispatchEvent?.(new CustomEvent(PERSONAL_EVENT, { detail: { section } }));
}

// Whether what this page shows is what the record holds. A companion never
// set up on the computer the record came from leaves this one's alone.
function shows(section, value, local) {
  if (section === 'companion' && !value.preferences) return samePersonal({ ...value, preferences: local.preferences }, local);
  return samePersonal(value, local);
}

// Brings the record and this page's localStorage together:
// - a change made here (marked) is recorded with its time, unless a newer one
//   from another computer is waiting to be applied;
// - a value sync brought (pending) is applied here;
// - anything else that differs was never anyone's edit (an older page, a
//   default filled in): recorded as this computer has it, with the time it had.
export function reconcilePersonal(record) {
  const edits = readEdits();
  const pending = new Set(record.pending || []);
  const next = { ...record };
  let changed = false;
  let edited = false;
  for (const section of PERSONAL_SECTIONS) {
    const local = readPersonal(section);
    const kept = record[section];
    const editedAt = typeof edits[section] === 'string' ? edits[section] : null;
    if (!kept?.value) {
      next[section] = { value: local, editedAt };
      changed = true;
      edited ||= Boolean(editedAt);
    } else if (editedAt && !(pending.has(section) && (kept.editedAt || '') > editedAt)) {
      if (!samePersonal(kept.value, local) || editedAt > (kept.editedAt || '')) {
        next[section] = { value: local, editedAt: editedAt > (kept.editedAt || '') ? editedAt : kept.editedAt };
        edited = true;
      }
      changed = true;
    } else if (pending.has(section)) {
      if (!shows(section, kept.value, local)) applyPersonal(section, kept.value);
      changed = true;
    } else if (!shows(section, kept.value, local)) {
      next[section] = { value: local, editedAt: kept.editedAt ?? null };
      changed = true;
    }
    pending.delete(section);
  }
  if (!changed) return { next: null, edits };
  return { next: { ...next, pending: [], origin: edited ? 'local' : 'page' }, edits };
}

// Markers recorded are cleared, unless changed again meanwhile.
function clearEdits(recorded) {
  const edits = readEdits();
  for (const [section, at] of Object.entries(recorded)) if (edits[section] === at) delete edits[section];
  try {
    if (Object.keys(edits).length) localStorage.setItem(PERSONAL_EDITS_KEY, JSON.stringify(edits));
    else localStorage.removeItem(PERSONAL_EDITS_KEY);
  } catch { /* Kept for next time. */ }
}

export async function startPersonalBridge({ store }) {
  const reconcile = async () => {
    let recorded = {};
    await store.update((record) => {
      const { next, edits } = reconcilePersonal(record);
      recorded = edits;
      return next;
    });
    clearEdits(recorded);
  };
  globalThis.addEventListener(PERSONAL_EVENT, () => { reconcile().catch(() => {}); });
  chrome.storage.onChanged.addListener((changes, area) => {
    const record = changes[PERSONAL_KEY]?.newValue;
    if (area === 'local' && record?.origin === 'sync' && record.pending?.length) reconcile().catch(() => {});
  });
  await reconcile();
}
