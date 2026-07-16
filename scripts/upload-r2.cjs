const path = require('path');

const config = require('../config.cjs');
const { loadEnvFile } = require('../lib/env.cjs');
const { createR2Uploader } = require('../lib/r2.cjs');

const ROOT_DIR = path.resolve(__dirname, '..');
loadEnvFile(path.join(ROOT_DIR, '.env'));

const BASE_DIR = path.resolve(ROOT_DIR, config.dataDir);
const VIS_BASE_DIR = path.resolve(ROOT_DIR, config.visBaseDir || path.dirname(config.visDir || path.join(config.dataDir, 'vis')));
const mode = process.argv.includes('--vis') ? 'vis' : 'images';
const uploader = createR2Uploader({
  rootDir: ROOT_DIR,
  baseDir: mode === 'vis' ? VIS_BASE_DIR : BASE_DIR,
  onProgress: ({ objects, totalObjects, relativePath }) => {
    console.log(`[${objects}/${totalObjects}] ${relativePath}`);
  }
});

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

async function main() {
  if (mode === 'vis') {
    console.log(`Uploading vis images under ${path.join(VIS_BASE_DIR, 'vis')}`);
    const result = await uploader.uploadVisImages();
    console.log(`R2 vis upload finished. files=${result.files}, objects=${result.objects}`);
    return;
  }

  console.log(`Uploading source images under ${BASE_DIR}`);
  const result = await uploader.uploadAllImages();
  console.log(`R2 image upload finished. files=${result.files}, objects=${result.objects}`);
}
