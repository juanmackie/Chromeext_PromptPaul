function collectManifestFiles(manifest) {
  if (!manifest) return new Set();
  const paths = [
    manifest.options_page,
    manifest.options_ui?.page,
    manifest.side_panel?.default_path,
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.content_scripts || []).flatMap((script) => [
      ...(script.js || []),
      ...(script.css || []),
    ]),
    ...(manifest.web_accessible_resources || []).flatMap((group) =>
      (group.resources || []).filter((resource) => !String(resource).includes('*'))
    ),
  ];
  return new Set(paths.filter((file) => typeof file === 'string' && file));
}
module.exports = { collectManifestFiles };
