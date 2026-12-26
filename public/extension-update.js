// 检查更新 for the Chrome extension. Chrome never updates an extension loaded
// from a folder, and an extension cannot replace its own files: this finds
// out whether GitHub Actions published a newer build (the extension-latest
// release), so the page can offer the download, and reload the extension
// once its folder holds the new files.
export const UPDATE_KEY = 'litenav.update';
export const RELEASE_API = 'https://api.github.com/repos/clam314/LiteNav/releases/tags/extension-latest';
export const RELEASES_PAGE = 'https://github.com/clam314/LiteNav/releases/tag/extension-latest';
// Written by the workflow after each release. It is asked first: the API allows
// 60 calls an hour for an address, which everyone behind one proxy or office
// network shares, while reading a file does not count.
export const VERSION_FILE = 'https://raw.githubusercontent.com/clam314/LiteNav/extension-version/latest.json';
const DOWNLOAD = 'https://github.com/clam314/LiteNav/releases/download/extension-latest/litenav-extension.zip';
export const CHECK_MS = 20 * 60 * 60 * 1000;

const parts = (version) => (/^\d+(\.\d+){0,3}$/.test(String(version || '')) ? String(version).split('.').map(Number) : null);

export function compareVersions(a, b) {
  const [left, right] = [parts(a) || [], parts(b) || []];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// Builds from the release carry a fourth number (the workflow run); one built
// by hand from the source does not, and is not compared.
export const releaseBuild = (version) => /^\d+\.\d+\.\d+\.\d+$/.test(String(version || ''));

// The version and download of the published build, from the release's assets.
export function latestFromRelease(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  let version = null;
  for (const asset of assets) {
    const match = /^litenav-extension-(\d+\.\d+\.\d+\.\d+)\.zip$/.exec(asset?.name || '');
    if (match && (!version || compareVersions(match[1], version) > 0)) version = match[1];
  }
  if (!version) return null;
  const download = (name) => assets.find((asset) => asset?.name === name)?.browser_download_url;
  return {
    version,
    zipUrl: download('litenav-extension.zip') || download('litenav-extension-' + version + '.zip'),
    pageUrl: release.html_url || RELEASES_PAGE,
    publishedAt: release.published_at || null,
  };
}

// The same from the version file; null when it is not one.
export function latestFromVersionFile(file) {
  if (!releaseBuild(file?.version)) return null;
  return { version: file.version, zipUrl: DOWNLOAD, pageUrl: RELEASES_PAGE, publishedAt: file.publishedAt || null };
}

export function createUpdateChecker({ area, currentVersion, fetchImpl = (...args) => globalThis.fetch(...args), now = () => Date.now() }) {
  const read = async () => (await area.get(UPDATE_KEY))[UPDATE_KEY] || {};
  const shape = (record) => {
    const latest = record.latest || null;
    return {
      current: currentVersion,
      releaseBuild: releaseBuild(currentVersion),
      checkedAt: record.checkedAt || null,
      error: record.error || null,
      latest,
      available: Boolean(latest) && releaseBuild(currentVersion) && compareVersions(latest.version, currentVersion) > 0,
    };
  };

  const get = (url, timeout, headers) => fetchImpl(url, { headers, credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(timeout) });

  // The published build, or null when there is none. The API is asked when the
  // file cannot be read: some networks reach only one of the two.
  async function fetchLatest() {
    try {
      const response = await get(VERSION_FILE, 6000, {});
      const latest = response.ok ? latestFromVersionFile(await response.json()) : null;
      if (latest) return latest;
    } catch { /* ask the API */ }
    const response = await get(RELEASE_API, 10000, { Accept: 'application/vnd.github+json' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? 'GitHub 暂时限制了查询次数，请稍后再试' : 'GitHub 返回错误（HTTP ' + response.status + '）');
    return latestFromRelease(await response.json());
  }

  return {
    async status() { return shape(await read()); },

    // Asks GitHub unless it was asked recently (force: 检查更新 in the page).
    async check({ force = false } = {}) {
      const record = await read();
      if (!force && record.checkedAt && now() - Date.parse(record.checkedAt) < CHECK_MS) return shape(record);
      let latest;
      try {
        latest = await fetchLatest();
      } catch (error) {
        // Keep what was known; a failed check is tried again next time.
        const message = error?.name === 'TimeoutError' || error instanceof TypeError ? '无法连接 GitHub' : error.message;
        const failed = { ...record, error: message };
        await area.set({ [UPDATE_KEY]: failed });
        return shape(failed);
      }
      const saved = { latest, error: null, checkedAt: new Date(now()).toISOString() };
      await area.set({ [UPDATE_KEY]: saved });
      return shape(saved);
    },
  };
}
