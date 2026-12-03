const key = 'pdf-desktools-recent-pdfs';

export function loadRecentFiles() {
  try {
    const data = JSON.parse(localStorage.getItem(key));
    return { enabled: data?.enabled !== false, paths: Array.isArray(data?.paths) ? data.paths : [] };
  } catch {
    return { enabled: true, paths: [] };
  }
}

export function saveRecentFiles(enabled, paths) {
  localStorage.setItem(key, JSON.stringify({ enabled, paths: enabled ? paths : [] }));
}

export function recordRecentFiles(paths) {
  const recent = loadRecentFiles();
  if (!recent.enabled) return;
  for (const path of paths) {
    if (!path || !/\.pdf$/i.test(path)) continue;
    recent.paths = [path, ...recent.paths.filter(old => old.toLowerCase() !== path.toLowerCase())].slice(0, 10);
  }
  saveRecentFiles(true, recent.paths);
}
