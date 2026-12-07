// What 云同步 carries, chosen on each computer. 网址与分类 (with 回收站) always
// sync; every other section can be left out on a computer. A section left out
// here is neither sent nor taken: this computer keeps its own copy, and the
// one on the sync channel passes through untouched for the computers that
// still sync it. Turning a section back on merges the two copies, keeping
// what either has (see joining in sync-engine.js).
//
// Document sections live in the configuration; personal ones (外观, 角色陪伴)
// live in each page's localStorage, mirrored into chrome.storage.local by
// personal-sync.js, and travel in the document's personal field.
import { emptyMarks, stampAfter } from './state-model.js';

export const SCOPE_SECTIONS = Object.freeze([
  { key: 'services', title: '服务集', hint: '服务、检测地址、是否开启监控，以及检测间隔等检测设置', default: true },
  { key: 'readLater', title: '稍后读', hint: '稍后读的网页和自动清理设置', default: true },
  { key: 'display', title: '显示设置', hint: '在新标签页打开、显示最近使用、常用按使用频率排序', default: true },
  { key: 'appearance', title: '外观', hint: '深色、浅色或跟随系统', default: false },
  { key: 'companion', title: '角色陪伴', hint: '选择的角色、服装、语音等设置，以及是否显示角色按钮', default: false },
]);

export const DOCUMENT_SECTIONS = ['services', 'readLater', 'display'];
export const PERSONAL_SECTIONS = ['appearance', 'companion'];

const SETTINGS_OF = {
  services: ['checkInterval', 'failureThreshold', 'timeout'],
  readLater: ['readLaterCleanup', 'readLaterDays'],
  display: ['openInNewTab', 'showRecent', 'sortFavoritesByUse'],
};

export function normalizeScope(value) {
  const scope = {};
  for (const section of SCOPE_SECTIONS) scope[section.key] = typeof value?.[section.key] === 'boolean' ? value[section.key] : section.default;
  return scope;
}

// The sections turned on in next that were off in previous.
export const joinedSections = (previous, next) => SCOPE_SECTIONS.map((section) => section.key)
  .filter((key) => next[key] && !normalizeScope(previous)[key]);

export const excludedSections = (scope) => DOCUMENT_SECTIONS.filter((key) => !normalizeScope(scope)[key]);

const isService = (link) => link?.kind === 'service';
const canonical = (url) => String(url || '').replace(/\/+$/, '');
const newestFirst = (a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0);
const pickMarks = (marks, keep) => Object.fromEntries(Object.entries(marks || {}).filter(([id]) => keep(id)));

// target with the given document sections taken from source instead; source
// null means none (nothing on the channel yet). Used three ways by sync: the
// copy this computer merges with (its own data, the channel's for sections it
// leaves out), the copy it stores (the merge, its own for those sections) and
// the copy it sends (what it stored, the channel's for those sections).
export function takeSections(target, source, sections) {
  if (!target || !sections?.length) return target;
  const result = { ...target, settings: { ...target.settings }, deleted: { ...emptyMarks(), ...target.deleted } };
  for (const section of sections) {
    for (const key of SETTINGS_OF[section] || []) {
      if (source?.settings && Object.hasOwn(source.settings, key)) result.settings[key] = source.settings[key];
    }
  }
  if (sections.includes('services')) {
    // Every id either side knows as a service: their marks follow the services.
    const serviceIds = new Set([...target.links, ...(target.trash || []).map((entry) => entry.link), ...(source?.links || []), ...(source?.trash || []).map((entry) => entry.link)]
      .filter(isService).map((link) => link.id));
    // An id one side has as a site and the other as a service (not something
    // the pages let anyone do) stays a site: dropping it would read as a deletion.
    const sourceSites = new Map((source?.links || []).filter((link) => !isService(link)).map((link) => [link.id, link]));
    const sites = target.links.flatMap((link) => (!isService(link) ? [link] : sourceSites.has(link.id) ? [sourceSites.get(link.id)] : []));
    const categoryIds = new Set(result.categories.map((item) => item.id));
    const siteIds = new Set(sites.map((link) => link.id));
    const urls = new Set(sites.map((link) => canonical(link.url)));
    // A service whose address is now a site's, or whose category is gone,
    // must not make the copy invalid: the site wins, the service loses its category.
    const services = (source?.links || []).filter((link) => isService(link) && !siteIds.has(link.id) && !urls.has(canonical(link.url)))
      .map((link) => (link.categoryId && !categoryIds.has(link.categoryId) ? { ...link, categoryId: null } : link));
    result.links = [...sites, ...services];
    result.trash = [...(target.trash || []).filter((entry) => !isService(entry.link)), ...(source?.trash || []).filter((entry) => isService(entry.link))].sort(newestFirst);
    for (const kind of ['links', 'trash']) {
      result.deleted[kind] = { ...pickMarks(target.deleted?.[kind], (id) => !serviceIds.has(id)), ...pickMarks(source?.deleted?.[kind], (id) => serviceIds.has(id)) };
    }
  }
  if (sections.includes('readLater')) {
    result.readLater = source ? source.readLater : [];
    result.deleted.readLater = { ...(source?.deleted?.readLater || {}) };
  }
  return result;
}

const latestOf = (...stamps) => stamps.filter(Boolean).sort().pop() || null;

// A section turned back on keeps everything either copy still has: while it
// was off, the two copies went their own ways, and neither side's deletions
// were made knowing what the other kept. An item the other copy deleted is
// stamped as edited just after that deletion, so the merge keeps it and every
// computer keeps it after. Deletions made from then on spread as usual.
export function reviveSections(document, other, sections) {
  if (!document || !other || !sections?.length) return document;
  const result = { ...document };
  if (sections.includes('services')) {
    const trashed = new Map((other.trash || []).map((entry) => [entry.id, entry.deletedAt]));
    result.links = document.links.map((link) => {
      if (!isService(link)) return link;
      const mark = latestOf(other.deleted?.links?.[link.id], trashed.get(link.id));
      return mark && (link.editedAt || '') <= mark ? { ...link, editedAt: stampAfter(new Date(0), mark) } : link;
    });
  }
  if (sections.includes('readLater') && Array.isArray(document.readLater)) {
    // 稍后读 entries have no edit time: the time they were added moves instead.
    result.readLater = document.readLater.map((entry) => {
      const mark = other.deleted?.readLater?.[entry.id];
      return mark && entry.addedAt <= mark ? { ...entry, addedAt: stampAfter(new Date(0), mark) } : entry;
    });
  }
  return result;
}

// What 角色陪伴 and 外观 hold on a computer, kept apart from the configuration.
// Each section is { value, editedAt }: editedAt is when someone changed it on
// some computer (null: never, only the defaults or what was there before).
// Each section's { value, editedAt } as JSON, at most: both fit one Chrome sync item.
export const PERSONAL_LIMIT = 3500;

// The copy to keep of one personal section: this computer's only when it was
// changed later than the synced one, so two computers never edited agree on one.
export function newerPersonal(mine, theirs) {
  if (!theirs?.value) return mine?.value ? mine : null;
  if (!mine?.value) return theirs;
  return (mine.editedAt || '') > (theirs.editedAt || '') ? mine : theirs;
}
