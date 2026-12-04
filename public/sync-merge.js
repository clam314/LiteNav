// Three-way merge of two copies of the configuration that both changed since
// the last sync (base). Sites and categories merge one by one, by id, and
// settings key by key, so edits made on different
// devices — even offline — all survive. Only when both devices changed the
// same field differently does one side win: the one edited more recently.
//
// Whether an item one side lacks was deleted there is told by the deletion
// marks (withMarks in state-model.js): it stays deleted unless it was edited or
// restored later than that. The base only decides where there is no mark, as
// in copies from builds before them.
import { ARRANGEMENT, emptyMarks, markOf, sameContent, stampAfter } from './state-model.js';

// A synced document: the configuration.
export const emptyDocument = () => ({ categories: [], links: [], settings: {}, trash: [], readLater: [], deleted: emptyMarks() });

// JSON with sorted keys, so equal content compares equal.
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

const same = (a, b) => stableJson(a) === stableJson(b);

// Three-way merge of one value: what changed on one side only is taken.
// Returns [value, conflicted].
function mergeValue(base, local, remote, preferLocal) {
  if (same(local, remote)) return [local, false];
  if (same(local, base)) return [remote, false];
  if (same(remote, base)) return [local, false];
  return [preferLocal ? local : remote, true];
}

// Merge of two objects key by key (an entity's fields, settings).
// preferLocal may be a function of the key.
function mergeFields(base, local, remote, preferLocal) {
  const result = {};
  let conflicted = false;
  const keys = new Set([...Object.keys(base || {}), ...Object.keys(local || {}), ...Object.keys(remote || {})]);
  for (const key of keys) {
    const [value, clash] = mergeValue(base?.[key], local?.[key], remote?.[key], typeof preferLocal === 'function' ? preferLocal(key) : preferLocal);
    conflicted ||= clash;
    if (value !== undefined) result[key] = value;
  }
  return [result, conflicted];
}

const byId = (items) => new Map((items || []).map((item) => [item.id, item]));
const latest = (...stamps) => stamps.filter(Boolean).sort().pop() || null;
const timeOf = (item) => item.editedAt || item.addedAt || item.deletedAt || '';

// Merge of one kind of entities by id; context.deleted collects what stays
// deleted. Without a mark an item changed on one side and missing on the other
// is kept: deleting something someone just edited loses work.
function mergeEntities(kind, base, local, remote, context) {
  const { preferLocal, trusted, legacy, conflicts, now } = context;
  const [b, l, r] = [byId(base), byId(local), byId(remote)];
  const first = preferLocal ? local : remote;
  const second = preferLocal ? remote : local;
  const ids = [...new Set([...(first || []), ...(second || [])].map((item) => item.id))];
  const merged = [];
  for (const id of ids) {
    const [baseItem, localItem, remoteItem] = [b.get(id), l.get(id), r.get(id)];
    if (localItem && remoteItem) {
      if (same(localItem, remoteItem)) { merged.push(localItem); continue; }
      const [localTime, remoteTime] = [timeOf(localItem), timeOf(remoteItem)];
      // The stamps tell whose content is newer; arranging has none.
      const prefer = (key) => (localTime === remoteTime || ARRANGEMENT[kind]?.includes(key) ? preferLocal : localTime > remoteTime);
      const [item, clash] = mergeFields(...[baseItem, localItem, remoteItem].map((value) => value && { ...value, editedAt: undefined }), prefer);
      // A build without the stamp drops it; it did not take the edit back.
      const editedAt = latest(localItem.editedAt, remoteItem.editedAt);
      if (editedAt) item.editedAt = editedAt;
      if (clash) conflicts.push({ id, kind: 'both-edited' });
      merged.push(item);
      continue;
    }
    const item = localItem || remoteItem;
    const mark = context.markOn(localItem ? 'remote' : 'local', kind, id);
    if (mark && remoteItem && legacy && !baseItem) {
      // Back in a copy that drops the stamps: it may well have been restored or
      // edited since, and deleting it each time would go on for ever.
      merged.push({ ...item, editedAt: latest(item.editedAt, stampAfter(new Date(0), mark)) });
      continue;
    }
    if (mark) {
      if (timeOf(item) > mark) merged.push(item);
      else context.deleted[kind].set(id, mark);
      continue;
    }
    // Missing from a synced copy that never saw ours says nothing (see trusted).
    if (!baseItem || (localItem && !trusted)) { merged.push(item); continue; }
    if (sameContent(kind, item, baseItem)) { context.deleted[kind].set(id, stampAfter(now, timeOf(item))); continue; }
    merged.push(item);
    conflicts.push({ id, kind: 'kept-edited' });
  }
  return merged;
}

const canonical = (url) => String(url || '').replace(/\/+$/, '');

// trusted: the remote copy was made from the last one synced here, so what it
// lacks was deleted. Chrome account sync keeps whichever device wrote last, and
// that one may never have seen what this one wrote.
export function mergeDocuments(base, local, remote, { preferLocal = false, trusted = true, now = new Date() } = {}) {
  // The remote copy comes from a build without stamps and marks, and was
  // synced with before (a first sync has no base to go by, only the marks).
  const legacy = Boolean(base) && !remote.deleted;
  base ||= emptyDocument();
  const conflicts = [];
  const sides = { local, remote };
  const trashed = { local: byId(local.trash), remote: byId(remote.trash) };
  const deleted = Object.fromEntries(Object.keys(emptyMarks()).map((kind) => [kind, new Map()]));
  // 回收站 says when a site was deleted too, in copies from before the marks.
  const markOn = (side, kind, id) => latest(markOf(sides[side].deleted, kind, id), kind === 'links' ? trashed[side].get(id)?.deletedAt : null);
  const context = { preferLocal, trusted, legacy, conflicts, now, deleted, markOn };
  const categories = mergeEntities('categories', base.categories, local.categories, remote.categories, context);
  let links = mergeEntities('links', base.links, local.links, remote.links, context);

  // A site kept or added on one device inside a category the other deleted
  // brings the category back rather than losing the site.
  const categoryIds = new Set(categories.map((item) => item.id));
  const known = [local, remote, base].flatMap((doc) => doc.categories || []);
  links = links.flatMap((link) => {
    if (!link.categoryId || categoryIds.has(link.categoryId)) return [link];
    const category = known.find((item) => item.id === link.categoryId);
    if (category) {
      // Newer than its deletion, so that it stays back.
      const mark = latest(deleted.categories.get(category.id), markOn('local', 'categories', category.id), markOn('remote', 'categories', category.id));
      categories.push(mark ? { ...category, editedAt: latest(category.editedAt, stampAfter(new Date(0), mark)) } : category);
      categoryIds.add(category.id);
      return [link];
    }
    if (link.kind === 'service') return [{ ...link, categoryId: null }];
    conflicts.push({ id: link.id, kind: 'dropped-orphan' });
    return [];
  });

  // The same address added on both devices (two ids) is kept once, the same
  // one whichever device merges.
  const kept = new Map();
  const rank = (link) => timeOf(link) + ' ' + link.id;
  for (const link of links) {
    const other = kept.get(canonical(link.url));
    if (!other || rank(link) > rank(other)) kept.set(canonical(link.url), link);
  }
  links = links.filter((link) => {
    if (kept.get(canonical(link.url)) === link) return true;
    conflicts.push({ id: link.id, kind: 'duplicate-url' });
    return false;
  });

  // 回收站 merges entry by entry too (one device deleting, another restoring);
  // a site that is back in the list is no longer in it. Its clashes are no
  // one's work, so they are not counted.
  const trashIds = new Set(links.map((link) => link.id));
  const quiet = { ...context, conflicts: [] };
  // Not in one side's 回收站 because the site is still in its list: nobody emptied it there.
  const trashOf = (side) => {
    const listed = byId(side.links);
    const other = side === local ? remote : local;
    const entries = side.trash ?? base.trash ?? [];
    const present = byId(entries);
    return [...entries, ...(other.trash || []).filter((entry) => listed.has(entry.id) && !present.has(entry.id))];
  };
  const trash = mergeEntities('trash', base.trash || [], trashOf(local), trashOf(remote), quiet)
    .filter((entry) => !trashIds.has(entry.id))
    .sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));

  // 稍后读 merges entry by entry: one device adding, another reading one
  // through. A copy without it (an older server) changed nothing. The same
  // page added on both devices is kept once, the later one.
  const readLaterSeen = new Set();
  const readLater = mergeEntities('readLater', base.readLater || [], local.readLater ?? base.readLater ?? [], remote.readLater ?? base.readLater ?? [], quiet)
    .sort((a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : 0))
    .filter((entry) => {
      const key = canonical(entry.url);
      if (readLaterSeen.has(key)) return false;
      readLaterSeen.add(key);
      return true;
    });

  // Every build stores every setting it knows, so a setting a copy lacks
  // comes from an older build or server that drops it (外观 on a server from
  // before it): that copy left it alone, it did not remove it.
  const knownSettings = (settings) => ({ ...base.settings, ...settings });
  const [settings, settingsClash] = mergeFields(base.settings, knownSettings(local.settings), knownSettings(remote.settings), preferLocal);
  if (settingsClash) conflicts.push({ id: 'settings', kind: 'both-edited' });

  // Every mark either side has, and the deletions found here, less what is back.
  const lists = { categories, links, trash, readLater };
  const marks = emptyMarks();
  for (const kind of Object.keys(marks)) {
    const present = new Set(lists[kind].map((item) => item.id));
    const ids = new Set([...Object.keys(local.deleted?.[kind] || {}), ...Object.keys(remote.deleted?.[kind] || {}), ...deleted[kind].keys()]);
    marks[kind] = Object.fromEntries([...ids].filter((id) => !present.has(id))
      .map((id) => [id, latest(markOf(local.deleted, kind, id), markOf(remote.deleted, kind, id), deleted[kind].get(id))]));
  }
  return { document: { categories, links, settings, trash, readLater, deleted: marks }, conflicts };
}

// One copy replacing another: what only the replaced one has counts as deleted
// now, and what it had deleted as restored, for the other devices to follow.
export function replaceDocument(document, replaced, now = new Date()) {
  const deleted = emptyMarks();
  const result = { ...document };
  for (const kind of Object.keys(deleted)) {
    const present = new Set((document[kind] || []).map((item) => item.id));
    const marks = new Map([...Object.entries(replaced.deleted?.[kind] || {}), ...Object.entries(document.deleted?.[kind] || {})].filter(([id]) => !present.has(id)));
    for (const item of replaced[kind] || []) if (!present.has(item.id)) marks.set(item.id, stampAfter(now, timeOf(item)));
    deleted[kind] = Object.fromEntries(marks);
    if (kind !== 'categories' && kind !== 'links') continue;
    result[kind] = document[kind].map((item) => {
      const mark = markOf(replaced.deleted, kind, item.id);
      return mark && timeOf(item) <= mark ? { ...item, editedAt: stampAfter(now, mark) } : item;
    });
  }
  return { ...result, deleted };
}

// The copy as a build without edit times and deletion marks would keep it.
export function withoutMarks({ deleted: _deleted, ...document }) {
  const bare = (items) => (items || []).map(({ editedAt: _editedAt, ...item }) => item);
  return { ...document, categories: bare(document.categories), links: bare(document.links) };
}

export const sameDocument = (a, b) => same(a, b);
