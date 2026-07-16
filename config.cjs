const path = require('path')

const resolveProjectPath = (value, fallback) => path.resolve(__dirname, value || fallback)
const runtimeRoot = resolveProjectPath(process.env.RUNTIME_ROOT, 'runtime')
const uploadRootDir = resolveProjectPath(process.env.CLIENT_UPLOAD_ROOT, path.join(runtimeRoot, 'uploads'))
const adapterOutputRoot = resolveProjectPath(process.env.ADAPTER_OUTPUT_ROOT, path.join(runtimeRoot, 'adapter-output'))
const overheatOutputDir = resolveProjectPath(process.env.OVERHEAT_OUTPUT_DIR, adapterOutputRoot)
const defaultReviewDataDir = resolveProjectPath(
  process.env.DEFAULT_REVIEW_DATA_DIR,
  path.join(runtimeRoot, 'review-data')
)
const activeDataDir = resolveProjectPath(process.env.DATA_DIR, defaultReviewDataDir)
const apiPort = Number(process.env.PORT || process.env.API_PORT || 3002)
const frontendPort = Number(process.env.FRONTEND_PORT || 5174)

module.exports = {
  // API服务器配置
  api: {
    port: apiPort,
    host: '0.0.0.0'
  },

  // 前端服务器配置
  frontend: {
    port: frontendPort
  },

  // 默认复核数据目录；上传完成后后端会切换到本次任务的 review 输出目录。
  dataDir: activeDataDir,

  // 图像去重目录
  dedupDir: process.env.DEDUP_DIR || activeDataDir,

  // 去重可视化目录
  visDir: process.env.VIS_DIR || `${activeDataDir}/vis`,

  // 去重可视化对应的 json 和原图所在目录
  visBaseDir: process.env.VIS_BASE_DIR || activeDataDir,

  // 过热识别服务配置。上传完成后默认调用真实接口，再通过适配器输出为系统输入格式。
  overheatRecognition: {
    mode: process.env.OVERHEAT_RECOGNITION_MODE || 'api',
    outputDir: overheatOutputDir,
    adapterOutputRoot,
    apiOutputRoot: process.env.OVERHEAT_API_OUTPUT_ROOT || path.join(uploadRootDir, '.overheat_api_output'),
    apiInputRoot: process.env.OVERHEAT_API_INPUT_ROOT || path.join(uploadRootDir, '.overheat_api_input'),
    apiBaseUrl: process.env.OVERHEAT_API_BASE_URL || 'http://127.0.0.1:38065',
    apiPollIntervalMs: Number(process.env.OVERHEAT_API_POLL_INTERVAL_MS || 3000),
    apiTimeoutMs: Number(process.env.OVERHEAT_API_TIMEOUT_MS || 6 * 60 * 60 * 1000),
    apiFailureDir: resolveProjectPath(
      process.env.OVERHEAT_API_FAILURE_DIR,
      path.join(runtimeRoot, 'overheat-failures')
    ),
    apiTsdkPath: process.env.OVERHEAT_API_TSDK_PATH || '',
    mmdet1Device: process.env.OVERHEAT_API_MMDET1_DEVICE || 'cuda:0',
    mmdet2Device: process.env.OVERHEAT_API_MMDET2_DEVICE || 'cuda:0',
    yoloDevice: process.env.OVERHEAT_API_YOLO_DEVICE || 'cuda:0',
    inputAdapterScript: resolveProjectPath(
      process.env.OVERHEAT_INPUT_ADAPTER_SCRIPT,
      'adapters/overheat/prepare_overheat_input.py'
    ),
    inputAdapterLinkMode: process.env.OVERHEAT_INPUT_LINK_MODE || 'copy',
    adapterScript: resolveProjectPath(
      process.env.RESULT_ADAPTER_SCRIPT,
      'adapters/result/adapt_component_output.py'
    ),
    fakeSourceDir: resolveProjectPath(
      process.env.OVERHEAT_FAKE_SOURCE_DIR,
      path.join(runtimeRoot, 'fake-overheat-samples')
    ),
    fakeFolderLimit: Number(process.env.OVERHEAT_FAKE_FOLDER_LIMIT || 5)
  },

  defectReportTemplate: resolveProjectPath(
    process.env.DEFECT_REPORT_TEMPLATE,
    'assets/report-templates/缺陷报告.xlsx'
  ),

  apiBase: `http://localhost:${apiPort}`
}
