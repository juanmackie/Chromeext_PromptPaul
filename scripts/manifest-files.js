function collectManifestFiles(manifest) {
  if (!manifest) return new Set();
  const paths = [
    manifest.options_page,
    manifest.background?.service_worker,
    ...Object.values(manifest.icons || {}),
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
