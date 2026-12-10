const path = require('node:path');

const APP_ORIGIN = 'clearwater://app';
// Resolve only assets from these two build roots. No arbitrary filesystem URLs.
function assetPath(rawUrl, editorRoot, harnessRoot) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'clearwater:' || url.hostname !== 'app' || url.port || url.username || url.password) return null;
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return null; }
  if (pathname.includes('\\') || pathname.includes('\0')) return null;
  const harness = pathname === '/desktop-feasibility.html' || pathname.startsWith('/desktop-assets/');
  if (harness && !harnessRoot) return null;
  const root = path.resolve(harness ? harnessRoot : editorRoot);
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.resolve(root, relative);
  const relation = path.relative(root, file);
  if (relation.startsWith('..') || path.isAbsolute(relation)) return null;
  return file;
}
function isSafeExternalUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' || url.protocol === 'mailto:';
  } catch { return false; }
}
function isAppUrl(rawUrl) {
  try { const url = new URL(rawUrl); return url.protocol === 'clearwater:' && url.hostname === 'app' && !url.port && !url.username && !url.password; }
  catch { return false; }
}
module.exports = {APP_ORIGIN, assetPath, isAppUrl, isSafeExternalUrl};
