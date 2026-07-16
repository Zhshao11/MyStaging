const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const requiredFiles = [
  'server.cjs',
  'config.cjs',
  'index.html',
  'package.json',
  'package-lock.json',
  'vite.config.js',
  'src/App.vue',
  'src/main.js',
  'src/task-context.js',
  'lib/env.cjs',
  'lib/gpu-job-queue.cjs',
  'lib/r2.cjs',
  'lib/task-store.cjs',
  'lib/upyun-upload.cjs',
  'adapters/overheat/prepare_overheat_input.py',
  'adapters/result/adapt_component_output.py',
  'reporting/generate_defect_report.py',
  'result-visualization/prepare.cjs',
  'result-visualization/generate_result_visuals.py',
  'assets/report-templates/缺陷报告.xlsx'
];

const missing = requiredFiles.filter(file => !fs.existsSync(path.join(root, file)));
if (missing.length) {
  console.error(`Missing required source files:\n${missing.map(file => `- ${file}`).join('\n')}`);
  process.exit(1);
}

const forbidden = ['.env', '.env.upyun', '.cache/task-queue.sqlite'];
let trackedFiles = [];
try {
  trackedFiles = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
} catch (_err) {}
const leaked = forbidden.filter(file => trackedFiles.includes(file));
if (leaked.length) {
  console.error(`Secret/runtime files are tracked by Git:\n${leaked.map(file => `- ${file}`).join('\n')}`);
  process.exit(1);
}

console.log(`Source verification passed (${requiredFiles.length} required files).`);
