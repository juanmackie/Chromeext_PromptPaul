/**
 * @fileoverview Shared collection of the concrete files a manifest references.
 * @module manifestFiles
 */

/**
 * Collect every concrete file path referenced by a MV3 manifest: pages,
 * service worker, sandbox pages, action popup/icons, icons, content script
 * JS/CSS, and non-glob web-accessible resources. Glob resources are skipped
 * because they do not name a single file.
 * @param {object} manifest - Parsed manifest.json.
 * @returns {Set<string>} Referenced relative file paths.
 */
function collectManifestFiles(manifest) {
  const paths = new Set();
  const add = (file) => {
    if (typeof file === 'string' && file) paths.add(file);
  };

  if (!manifest) return paths;
  add(manifest.options_page);
  add(manifest.options_ui?.page);
  add(manifest.side_panel?.default_path);
  add(manifest.background?.service_worker);
  add(manifest.action?.default_popup);
  for (const page of manifest.sandbox?.pages || []) add(page);
  for (const icon of Object.values(manifest.icons || {})) add(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) add(icon);
  for (const script of manifest.content_scripts || []) {
    for (const file of [...(script.js || []), ...(script.css || [])]) add(file);
  }
  for (const resourceGroup of manifest.web_accessible_resources || []) {
    for (const resource of resourceGroup.resources || []) {
      if (!String(resource).includes('*')) add(resource);
    }
  }
  return paths;
}

module.exports = { collectManifestFiles };
