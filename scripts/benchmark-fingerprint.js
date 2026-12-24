const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const NON_RUNTIME_BUILD_FILES = new Set(['build-metadata.json', 'BUILD.sha256']);
const comparePaths = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
function fingerprintExtension(extensionDirectory) {
  const entries = [];
  const pendingDirectories = [''];
  while (pendingDirectories.length > 0) {
    const relativeDirectory = pendingDirectories.pop();
    const absoluteDirectory = path.join(extensionDirectory, relativeDirectory);
    const children = fs
      .readdirSync(absoluteDirectory, { withFileTypes: true })
      .sort((left, right) => comparePaths(left.name, right.name));
    for (const child of children) {
      const relativePath = path.posix.join(relativeDirectory.replaceAll('\\', '/'), child.name);
      const absolutePath = path.join(extensionDirectory, relativeDirectory, child.name);
      assert(
        !child.isSymbolicLink(),
        `Evaluation extension contains an unsupported symbolic link: ${relativePath}`
      );
      if (child.isDirectory()) pendingDirectories.push(relativePath);
      else if (child.isFile()) {
        if (relativeDirectory === '' && NON_RUNTIME_BUILD_FILES.has(child.name)) continue;
        entries.push({ path: relativePath, digest: sha256(fs.readFileSync(absolutePath)) });
      }
    }
  }
  entries.sort((left, right) => comparePaths(left.path, right.path));
  return sha256(JSON.stringify(entries));
}
function fingerprintEndpointIdentity(endpoint) {
  if (!endpoint) return null;
  const parsed = new URL(endpoint);
  assert(
    ['http:', 'https:'].includes(parsed.protocol),
    'Benchmark endpoint identity must use HTTP or HTTPS.'
  );
  assert(
    !parsed.username && !parsed.password,
    'Benchmark endpoint identity cannot contain URL credentials.'
  );
  return sha256(
    JSON.stringify({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      pathname: parsed.pathname,
    })
  );
}
function createBenchmarkFingerprint({
  benchmarkSchemaVersion,
  provider,
  model,
  reasoningLevel,
  runsPerTask,
  tasks,
  endpoint,
  extensionDirectory,
}) {
  return sha256(
    JSON.stringify({
      benchmarkSchemaVersion,
      provider,
      model,
      reasoningLevel: reasoningLevel || null,
      runsPerTask,
      tasks,
      endpointIdentityDigest: fingerprintEndpointIdentity(endpoint),
      extensionFingerprint: fingerprintExtension(extensionDirectory),
    })
  );
}
module.exports = { createBenchmarkFingerprint };
