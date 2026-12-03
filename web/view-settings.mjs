const settingsKey = 'pdf-desktools-view-settings';
const positionsKey = 'pdf-desktools-view-positions';
const zooms = new Set(['fit', 'whole', '0.75', '1', '1.25', '1.5', '2']);

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? {};
  } catch {
    return {};
  }
}

export function loadSettings() {
  const settings = read(settingsKey);
  return { restore: settings.restore === true, continuous: settings.continuous === true,
    externalOpenView: settings.externalOpenView === true, zoom: zooms.has(settings.zoom) ? settings.zoom : '1',
    theme: ['light', 'dark'].includes(settings.theme) ? settings.theme : 'system' };
}

export function saveSettings(settings) {
  localStorage.setItem(settingsKey, JSON.stringify(settings));
  if (!settings.restore) clearPositions();
}

export function clearPositions() {
  localStorage.removeItem(positionsKey);
}

export function getPosition(key) {
  const value = read(positionsKey)[key];
  return value && Number.isInteger(value.index) && zooms.has(value.zoom) ? value : undefined;
}

export function savePosition(key, index, zoom) {
  const positions = read(positionsKey);
  delete positions[key];
  positions[key] = { index, zoom };
  localStorage.setItem(positionsKey, JSON.stringify(Object.fromEntries(Object.entries(positions).slice(-100))));
}

export async function pdfKey(data) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return digest.toHex();
}
