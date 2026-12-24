const fs = require('fs');
const path = require('path');
const repoRoot = path.resolve(__dirname, '..');
const srcHarnessDir = path.join(repoRoot, 'tests', 'browser');
const harnessFiles = ['extension-harness.html', 'extension-harness.js'];
function loadDir() {
  return path.resolve(repoRoot, process.env.PROMPT_PAUL_LOAD_EXTENSION_DIR || 'dist-dev');
}
function stage() {
  const destDir = path.join(loadDir(), 'tests', 'browser');
  fs.mkdirSync(destDir, { recursive: true });
  const files = harnessFiles.map((file) => {
    const srcPath = path.join(srcHarnessDir, file);
    if (!fs.existsSync(srcPath)) throw new Error(`Harness file not found in source: ${srcPath}`);
    const destPath = path.join(destDir, file);
    fs.copyFileSync(srcPath, destPath);
    return destPath;
  });
  return { files };
}
if (require.main === module) {
  for (const file of stage().files) console.log(`Harness staged: ${file}`);
}
module.exports = { stage, loadDir };
