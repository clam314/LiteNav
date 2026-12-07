// 外观: sets <html data-theme="dark|light"> before the page paints, from the
// choice made in this browser: each computer has its own, whatever the
// configuration says. 跟随系统 follows the system as it changes.
// A classic script, loaded in <head>; app.js calls litenavTheme.set() from 设置.
(() => {
  const KEY = 'litenav.theme';
  const CHOICES = ['dark', 'light', 'system'];
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  let choice = 'dark';
  try {
    const saved = localStorage.getItem(KEY);
    if (CHOICES.includes(saved)) choice = saved;
  } catch { /* Storage blocked: dark, as before. */ }

  const resolved = () => (choice === 'system' ? (media?.matches ? 'light' : 'dark') : choice);
  const apply = () => {
    const look = resolved();
    document.documentElement.dataset.theme = look;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = look === 'light' ? '#f3f5f8' : '#0b0d12';
  };
  apply();
  media?.addEventListener?.('change', () => { if (choice === 'system') apply(); });
  // Changed in another tab of 轻航.
  window.addEventListener('storage', (event) => {
    if (event.key !== KEY || !CHOICES.includes(event.newValue)) return;
    choice = event.newValue;
    apply();
  });

  window.litenavTheme = {
    get choice() { return choice; },
    get resolved() { return resolved(); },
    set(next) {
      if (!CHOICES.includes(next) || next === choice) return;
      choice = next;
      try { localStorage.setItem(KEY, next); } catch { /* Applied for this visit only. */ }
      apply();
      // For 云同步 of 外观: marked as changed here, with its time (markPersonalEdit in personal-sync.js).
      try {
        const edits = JSON.parse(localStorage.getItem('litenav.personalEdits')) || {};
        localStorage.setItem('litenav.personalEdits', JSON.stringify({ ...edits, appearance: new Date().toISOString() }));
      } catch { /* Not synced then. */ }
      window.dispatchEvent(new CustomEvent('litenav-personal', { detail: { section: 'appearance' } }));
    },
  };
})();
