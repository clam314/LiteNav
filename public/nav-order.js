// The order of the pages in the sidebar, as arranged on this computer (like
// whether 网址目录 is folded, it is kept in this browser and not synced).
// 设置 stays at the bottom.

export const NAV_ORDER_KEY = 'litenav.navOrder';

export const NAV_PAGES = Object.freeze([
  { id: 'home', name: '常用', icon: 'home' },
  { id: 'services', name: '服务集', icon: 'server' },
  { id: 'later', name: '稍后读', icon: 'bookmark' },
  { id: 'tools', name: '工具箱', icon: 'toolbox' },
  { id: 'archive', name: '杂物库', icon: 'archive' },
  { id: 'trash', name: '回收站', icon: 'trash' },
]);

/** The pages in the saved order (the stored text). One it does not name, such as a page added since, comes last. */
export function orderedPages(saved) {
  let ids = [];
  try { ids = JSON.parse(saved); } catch { /* Unreadable: the default order. */ }
  if (!Array.isArray(ids)) ids = [];
  const known = [...new Set(ids)].map((id) => NAV_PAGES.find((page) => page.id === id)).filter(Boolean);
  return [...known, ...NAV_PAGES.filter((page) => !known.includes(page))];
}

export const isDefaultOrder = (pages) => pages.every((page, index) => page === NAV_PAGES[index]);
