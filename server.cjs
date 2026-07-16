const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const XLSX = require('xlsx');
const { loadEnvFile } = require('./lib/env.cjs');

loadEnvFile(path.resolve(__dirname, '.env'));
loadEnvFile(path.resolve(__dirname, '.env.upyun'));

const config = require('./config.cjs');
const { createR2Uploader } = require('./lib/r2.cjs');
const { createUpyunUploadBridge } = require('./lib/upyun-upload.cjs');
const { TaskStore } = require('./lib/task-store.cjs');
const { GpuJobQueue } = require('./lib/gpu-job-queue.cjs');
const { prepareResultVisualizations } = require('./result-visualization/prepare.cjs');

const app = express();
const PORT = Number(process.env.PORT || config.api.port);
const ALLOW_LEGACY_SHARED_DATA = process.env.ALLOW_LEGACY_SHARED_DATA === '1';
const THUMB_WIDTH = Number(process.env.THUMB_WIDTH || 320);
const RESULT_VIS_MAX_EDGE = Number(process.env.RESULT_VIS_MAX_EDGE || 2560);
const IMAGE_CDN_BASE_URL = trimTrailingSlash(process.env.IMAGE_CDN_BASE_URL || '');
const IMAGE_CDN_PREFIX = trimSlashes(process.env.IMAGE_CDN_PREFIX || 'images');
const THUMB_CDN_PREFIX = trimSlashes(process.env.THUMB_CDN_PREFIX || 'thumbs');
const VIS_CDN_PREFIX = trimSlashes(process.env.VIS_CDN_PREFIX || 'vis');
const VIS_THUMB_CDN_PREFIX = trimSlashes(process.env.VIS_THUMB_CDN_PREFIX || 'vis-thumbs');
const RESULT_VIS_CDN_PREFIX = trimSlashes(process.env.RESULT_VIS_CDN_PREFIX || 'result-vis');
const RESULT_VIS_THUMB_CDN_PREFIX = trimSlashes(process.env.RESULT_VIS_THUMB_CDN_PREFIX || 'result-vis-thumbs');
const REVIEW_IMAGE_INDEX_SCHEMA_VERSION = 2;
const DEFECT_REPORT_TEMPLATE = path.resolve(
  process.env.DEFECT_REPORT_TEMPLATE || config.defectReportTemplate || path.join(__dirname, '..', '缺陷报告', '缺陷报告.xlsx')
);
const DEFECT_REPORT_SCRIPT = path.resolve(__dirname, 'reporting/generate_defect_report.py');
const DEDUP_NO_DEFECT_MESSAGE = '这批文件夹没有缺陷部件，不支持去重';
const DEDUP_ONE_DEFECT_MESSAGE = '这批文件夹只有一个缺陷部件，不支持去重';
const REPORT_NO_OVERHEAT_MESSAGE = '该任务没有过热部件';
const PIPELINE_CACHE_VERSION = String(
  process.env.TASK_PIPELINE_VERSION || 'overheat-pipeline-v1'
).trim();

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api', (_req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store, max-age=0',
    Vary: 'X-Task-Id, X-Client-Id'
  });
  next();
});
app.use((req, res, next) => {
  const requestedTaskId = getRequestTaskId(req);
  if (!requestedTaskId) {
    requestTaskContext.run(legacyRuntimeContext, next);
    return;
  }

  try {
    const task = getClientUploadTask(requestedTaskId);
    requestTaskContext.run(createTaskRuntimeContext(task), next);
  } catch (err) {
    res.status(404).json({ ok: false, error: err.message });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'peidian-review-api',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime())
  });
});

// 返回配置信息（绝对路径等）
app.get('/api/config', (_req, res) => {
  res.json({
    absoluteDataDir: getBaseDedupDir(),
    dataDir: getBaseDir(),
    visDir: getVisDir(),
    visBaseDir: getVisBaseDir(),
    activeTask: getActiveTaskContext()
  })
});

app.get('/api/data-dir', (_req, res) => {
  if (!getActiveTaskContext() && !ALLOW_LEGACY_SHARED_DATA) {
    res.json({
      ok: true,
      dataDir: '',
      dedupDir: '',
      visDir: '',
      visBaseDir: '',
      activeTask: null,
      sharedDataDisabled: true,
      exists: false
    });
    return;
  }
  res.json(getActiveDataDirPayload());
});

app.post('/api/data-dir', (req, res) => {
  if (!ALLOW_LEGACY_SHARED_DATA) {
    res.status(403).json({ ok: false, error: '并发模式下已禁用共享复核路径' });
    return;
  }
  try {
    const payload = setActiveDataDir(req.body?.path || req.body?.dataDir);
    res.json(payload);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/data-dir/default', (_req, res) => {
  if (!ALLOW_LEGACY_SHARED_DATA) {
    res.status(403).json({ ok: false, error: '并发模式下已禁用默认共享路径' });
    return;
  }
  try {
    const payload = setActiveDataDir(DEFAULT_DATA_DIR, {
      dedupDir: DEFAULT_DEDUP_DIR,
      visBaseDir: DEFAULT_VIS_BASE_DIR,
      visDir: DEFAULT_VIS_DIR
    });
    res.json(payload);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/pick-data-dir', async (_req, res) => {
  if (!ALLOW_LEGACY_SHARED_DATA) {
    res.status(403).json({ ok: false, error: '并发模式下已禁用服务器本地路径选择' });
    return;
  }
  try {
    const selectedPath = await pickFolderFromDesktop();
    res.json({
      ok: true,
      path: selectedPath
    });
  } catch (err) {
    res.status(501).json({
      ok: false,
      error: err.message
    });
  }
});

app.post('/api/client-folder-upload/start', (req, res) => {
  try {
    const session = createClientUploadSession(
      req.body?.rootName,
      req.body?.files,
      req.body?.chunkSize,
      req.body?.idempotencyKey,
      {
        ownerKey: getRequestClientId(req),
        previousTaskId: req.body?.previousTaskId
      }
    );
    const resume = getClientUploadResumeState(session);

    if (resume.ready) {
      const readyPayload = runWithTaskContext(session, () => {
        markClientUploadReady(session, {
          source: 'existing-review-output'
        });
        return {
          ...getActiveDataDirPayload(),
          defectSummary: getCurrentDefectSummary()
        };
      });
      res.json({
        ok: true,
        ...toClientUploadSessionPayload(session),
        ...readyPayload,
        resume,
        alreadyReady: true,
      });
      return;
    }

    res.json({
      ok: true,
      ...toClientUploadSessionPayload(session),
      resume
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/client-folder-upload/upyun/sign', async (req, res) => {
  try {
    const task = getClientUploadTask(req.body?.uploadId);
    const file = getClientUploadManifestFile(task, req.body?.relativePath);
    const ticket = await upyunUploadBridge.getFormTicket({
      taskId: task.taskId,
      relativePath: file.relativePath,
      fileSize: file.size,
      contentType: req.body?.contentType
    });
    res.json({ ok: true, ...ticket });
  } catch (err) {
    const status = err.code === 'UPYUN_NOT_CONFIGURED' ? 503 : 400;
    res.status(status).json({ ok: false, error: err.message });
  }
});

app.post('/api/client-folder-upload/upyun/import', async (req, res) => {
  try {
    const task = getClientUploadTask(req.body?.uploadId);
    const file = getClientUploadManifestFile(task, req.body?.relativePath);
    const targetPath = path.join(task.uploadDir, file.relativePath);
    if (!isPathInside(task.uploadDir, targetPath)) {
      throw new Error('文件路径越界');
    }

    const result = await upyunUploadBridge.importObject({
      taskId: task.taskId,
      relativePath: file.relativePath,
      expectedSize: file.size,
      targetPath
    });
    writeClientUploadStatus(task, {
      state: 'uploading',
      uploadProvider: 'upyun',
      lastImportedFile: file.relativePath,
      updatedAt: new Date().toISOString()
    });
    res.json({
      ok: true,
      path: path.relative(CLIENT_UPLOAD_ROOT, targetPath),
      relativePath: file.relativePath,
      ...result
    });
  } catch (err) {
    const status = err.code === 'UPYUN_NOT_CONFIGURED' ? 503 : 500;
    res.status(status).json({ ok: false, error: err.message });
  }
});

app.post('/api/client-folder-upload/file', (req, res) => {
  let targetPath = '';
  let chunkIndex = 0;
  let chunkTotal = 1;
  let expectedFileSize = -1;
  let chunkSize = CLIENT_UPLOAD_CHUNK_SIZE;

  try {
    const uploadId = req.headers['x-upload-id'];
    const relativePath = normalizeClientRelativePath(req.headers['x-relative-path']);
    chunkIndex = parseClientUploadInteger(req.headers['x-chunk-index'], 0);
    chunkTotal = parseClientUploadInteger(req.headers['x-chunk-total'], 1);
    expectedFileSize = parseClientUploadInteger(req.headers['x-file-size'], -1);
    chunkSize = parseClientUploadInteger(req.headers['x-chunk-size'], CLIENT_UPLOAD_CHUNK_SIZE);

    if (chunkIndex < 0 || chunkTotal < 1 || chunkIndex >= chunkTotal) {
      throw new Error('无效的文件分块信息');
    }

    const task = getClientUploadTask(uploadId);
    targetPath = path.join(task.uploadDir, relativePath);

    if (!isPathInside(task.uploadDir, targetPath)) {
      throw new Error('文件路径越界');
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const skipResult = prepareClientUploadChunk(targetPath, {
      chunkIndex,
      chunkTotal,
      fileSize: expectedFileSize,
      chunkSize
    });
    if (skipResult.skip) {
      res.json({
        ok: true,
        skipped: true,
        completed: skipResult.completed,
        path: path.relative(CLIENT_UPLOAD_ROOT, targetPath),
        chunkIndex,
        chunkTotal
      });
      req.resume();
      return;
    }
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
    req.resume();
    return;
  }

  const partPath = getClientUploadPartPath(targetPath);
  const output = fs.createWriteStream(partPath, { flags: 'a' });
  req.pipe(output);

  req.on('error', (err) => {
    output.destroy(err);
  });

  output.on('error', (err) => {
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  output.on('finish', () => {
    try {
      const completed = finalizeClientUploadChunk(targetPath, {
        chunkIndex,
        chunkTotal,
        fileSize: expectedFileSize,
        chunkSize
      });
      res.json({
        ok: true,
        path: path.relative(CLIENT_UPLOAD_ROOT, targetPath),
        chunkIndex,
        chunkTotal,
        completed
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
});

app.post('/api/client-folder-upload/finish', async (req, res) => {
  try {
    const task = getClientUploadTask(req.body?.uploadId);
    const uploadCheck = verifyClientUploadComplete(task);
    if (!uploadCheck.complete) {
      res.status(409).json({
        ok: false,
        error: `还有 ${uploadCheck.missing.length} 个文件未上传完成`,
        uploadCheck
      });
      return;
    }

    const runtimeOutput = ensureClientUploadRuntimeOutput(task);
    if (runtimeOutput.ready || isClientUploadReviewReady(task)) {
      markClientUploadReady(task, {
        source: 'existing-review-output'
      });
      taskStore.updateTask(task.taskId, { state: 'REVIEW_READY', lastError: null });
      const payload = runWithTaskContext(task, () => ({
        ...getActiveDataDirPayload(),
        defectSummary: getCurrentDefectSummary()
      }));
      res.json({
        ok: true,
        ...payload,
        taskId: task.taskId,
        taskDir: task.taskDir,
        uploadDir: task.uploadDir,
        overheatInputDir: task.overheatInputDir,
        outputDir: task.outputDir,
        reusedExistingOutput: true,
      });
      return;
    }

    writeClientUploadStatus(task, {
      state: 'queued',
      updatedAt: new Date().toISOString()
    });
    taskStore.updateTask(task.taskId, { state: 'QUEUED', lastError: null });
    const enqueued = gpuJobQueue.enqueue({
      jobId: createUuidV7(),
      taskId: task.taskId,
      type: 'overheat',
      workUnits: Math.max(1, task.files.length),
      progressMessage: '过热识别排队中'
    });
    writeClientUploadStatus(task, {
      state: 'queued',
      overheatJobId: enqueued.job.jobId,
      updatedAt: new Date().toISOString(),
    });
    res.status(202).json({
      ok: true,
      taskId: task.taskId,
      taskDir: task.taskDir,
      uploadDir: task.uploadDir,
      overheatInputDir: task.overheatInputDir,
      outputDir: task.outputDir,
      queued: true,
      reusedJob: enqueued.reused,
      job: gpuJobQueue.getStatus(enqueued.job.jobId)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/overheat-recognition/run', (req, res) => {
  try {
    const activeTask = getActiveTaskContext();
    if (!activeTask?.taskId) {
      res.status(400).json({ ok: false, error: '过热识别必须绑定任务后排队执行' });
      return;
    }
    const task = getClientUploadTask(activeTask.taskId);
    const enqueued = gpuJobQueue.enqueue({
      jobId: createUuidV7(),
      taskId: task.taskId,
      type: 'overheat',
      workUnits: Math.max(1, task.files.length),
      progressMessage: '过热识别排队中'
    });
    taskStore.updateTask(task.taskId, { state: 'QUEUED', lastError: null });
    res.status(202).json({
      ok: true,
      taskId: task.taskId,
      queued: true,
      reusedJob: enqueued.reused,
      job: gpuJobQueue.getStatus(enqueued.job.jobId)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/overheat-recognition/status', (_req, res) => {
  res.json(lastOverheatRecognitionStatus);
});

app.get('/api/jobs/:jobId', (req, res) => {
  const status = gpuJobQueue.getStatus(String(req.params.jobId || ''));
  if (!status) {
    res.status(404).json({ ok: false, error: '作业不存在' });
    return;
  }
  const activeTaskId = getActiveTaskContext()?.taskId;
  if (activeTaskId && status.taskId !== activeTaskId) {
    res.status(403).json({ ok: false, error: '不能访问其他任务的作业' });
    return;
  }
  res.json({ ok: true, job: status });
});

app.get('/api/tasks/current', (_req, res) => {
  try {
    const taskId = getActiveTaskContext()?.taskId;
    if (!taskId) {
      res.status(404).json({ ok: false, error: '当前窗口没有活动任务' });
      return;
    }
    let task = taskStore.getTask(taskId);
    const ownerKey = getRequestClientId(_req);
    if (task && ownerKey && !task.ownerKey) {
      task = attachClientTaskOwner(task.taskId, ownerKey);
    }
    const latestJob = taskStore.getLatestJob(taskId);
    res.json({
      ok: true,
      task,
      ready: isClientUploadReviewReady(getClientUploadTask(taskId)),
      job: latestJob ? gpuJobQueue.getStatus(latestJob.jobId) : null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/dedup/jobs', (req, res) => {
  try {
    const taskId = getActiveTaskContext()?.taskId;
    if (!taskId) {
      res.status(400).json({ ok: false, error: '图像去重必须绑定任务后排队执行' });
      return;
    }
    const task = getClientUploadTask(taskId);
    const dedupCompletion = getDedupCompletion(task);
    if (dedupCompletion.completed) {
      res.status(409).json({
        ok: false,
        code: 'DEDUP_ALREADY_COMPLETED',
        error: '当前任务已经完成图像去重，无需重复执行',
        dedupCompletion
      });
      return;
    }
    const summary = getCurrentDefectSummary();
    if (!summary.canDedup) {
      res.status(400).json({
        ok: false,
        error: summary.dedupBlockedReason || DEDUP_NO_DEFECT_MESSAGE,
        defectSummary: summary
      });
      return;
    }
    const enqueued = gpuJobQueue.enqueue({
      jobId: createUuidV7(),
      taskId,
      type: 'dedup',
      workUnits: Math.max(1, Number(summary.defectCount || 1)),
      progressMessage: '去重识别排队中'
    });
    res.status(202).json({
      ok: true,
      taskId,
      queued: true,
      reusedJob: enqueued.reused,
      job: gpuJobQueue.getStatus(enqueued.job.jobId)
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 使用相对路径，解析为绝对路径
const RUNTIME_ROOT = path.resolve(process.env.RUNTIME_ROOT || path.join(__dirname, 'runtime'));
const DEFAULT_DATA_DIR = path.resolve(__dirname, config.dataDir);
const DEFAULT_DEDUP_DIR = path.resolve(__dirname, config.dedupDir || config.dataDir);
const DEFAULT_VIS_DIR = path.resolve(__dirname, config.visDir || path.join(config.dataDir, 'vis'));
const DEFAULT_VIS_BASE_DIR = path.resolve(__dirname, config.visBaseDir || path.dirname(DEFAULT_VIS_DIR));
const DEFAULT_RESULT_VIS_DIR = path.resolve(config.resultVisDir || path.join(RUNTIME_ROOT, 'result-visualization'));
const requestTaskContext = new AsyncLocalStorage();
let legacyRuntimeContext = {
  dataDir: DEFAULT_DATA_DIR,
  dedupDir: DEFAULT_DEDUP_DIR,
  visDir: DEFAULT_VIS_DIR,
  visBaseDir: DEFAULT_VIS_BASE_DIR,
  resultVisDir: DEFAULT_RESULT_VIS_DIR,
  activeTask: null
};
const THUMB_CACHE_DIR = path.join(RUNTIME_ROOT, 'thumbs');
const CLIENT_UPLOAD_ROOT = path.resolve(process.env.CLIENT_UPLOAD_ROOT || path.join(RUNTIME_ROOT, 'uploads'));
const ADAPTER_OUTPUT_ROOT = path.resolve(
  config.overheatRecognition?.adapterOutputRoot
  || config.overheatRecognition?.outputDir
  || path.join(RUNTIME_ROOT, 'adapter-output')
);
const OVERHEAT_OUTPUT_DIR = path.resolve(config.overheatRecognition?.outputDir || ADAPTER_OUTPUT_ROOT);
const OVERHEAT_API_INPUT_ROOT = path.resolve(config.overheatRecognition?.apiInputRoot || path.join(CLIENT_UPLOAD_ROOT, '.overheat_api_input'));
const OVERHEAT_API_OUTPUT_ROOT = path.resolve(config.overheatRecognition?.apiOutputRoot || path.join(CLIENT_UPLOAD_ROOT, '.overheat_api_output'));
const OVERHEAT_API_BASE_URL = trimTrailingSlash(config.overheatRecognition?.apiBaseUrl || 'http://127.0.0.1:38065');
const OVERHEAT_API_POLL_INTERVAL_MS = Math.max(500, Number(config.overheatRecognition?.apiPollIntervalMs || 3000));
const OVERHEAT_API_TIMEOUT_MS = Math.max(1000, Number(config.overheatRecognition?.apiTimeoutMs || 6 * 60 * 60 * 1000));
const OVERHEAT_API_FAILURE_DIR = config.overheatRecognition?.apiFailureDir || '';
const OVERHEAT_API_TSDK_PATH = config.overheatRecognition?.apiTsdkPath || '';
const OVERHEAT_API_MMDET1_DEVICE = config.overheatRecognition?.mmdet1Device || 'cuda:0';
const OVERHEAT_API_MMDET2_DEVICE = config.overheatRecognition?.mmdet2Device || 'cuda:0';
const OVERHEAT_API_YOLO_DEVICE = config.overheatRecognition?.yoloDevice || 'cuda:0';
const DEDUP_API_BASE_URL = trimTrailingSlash(process.env.DEDUP_API_BASE_URL || 'http://127.0.0.1:8000');
const OVERHEAT_WORKER_BASE_PORT = Number(process.env.OVERHEAT_WORKER_BASE_PORT || 38100);
const DEDUP_WORKER_BASE_PORT = Number(process.env.DEDUP_WORKER_BASE_PORT || 8100);
const GPU_QUEUE_DEVICES = parseGpuDeviceList(
  process.env.GPU_QUEUE_DEVICES || process.env.GPU_QUEUE_DEVICE || '0'
);
const GPU_WORKER_SLOTS = GPU_QUEUE_DEVICES.map((deviceIndex, index) => ({
  deviceIndex,
  overheatBaseUrl: index === 0
    ? OVERHEAT_API_BASE_URL
    : `http://127.0.0.1:${OVERHEAT_WORKER_BASE_PORT + deviceIndex}`,
  dedupBaseUrl: index === 0
    ? DEDUP_API_BASE_URL
    : `http://127.0.0.1:${DEDUP_WORKER_BASE_PORT + deviceIndex}`
}));
const DEDUP_API_POLL_INTERVAL_MS = Math.max(500, Number(process.env.DEDUP_API_POLL_INTERVAL_MS || 1000));
const DEDUP_API_TIMEOUT_MS = Math.max(1000, Number(process.env.DEDUP_API_TIMEOUT_MS || 6 * 60 * 60 * 1000));
const OVERHEAT_INPUT_ADAPTER_SCRIPT = path.resolve(config.overheatRecognition?.inputAdapterScript || path.join(__dirname, '..', 'overheat_input_adapter', 'prepare_overheat_input.py'));
const OVERHEAT_INPUT_ADAPTER_LINK_MODE = ['hardlink', 'symlink', 'copy'].includes(config.overheatRecognition?.inputAdapterLinkMode)
  ? config.overheatRecognition.inputAdapterLinkMode
  : 'hardlink';
const RESULT_ADAPTER_SCRIPT = path.resolve(config.overheatRecognition?.adapterScript || path.join(__dirname, '..', 'result_adapter', 'adapt_component_output.py'));
const OVERHEAT_FAKE_SOURCE_DIR = path.resolve(
  config.overheatRecognition?.fakeSourceDir || path.join(__dirname, 'peidian_project')
);
const OVERHEAT_FAKE_FOLDER_LIMIT = Math.max(1, Number(config.overheatRecognition?.fakeFolderLimit || 5));
const CLIENT_UPLOAD_CHUNK_SIZE = Number(process.env.CLIENT_UPLOAD_CHUNK_SIZE || 8 * 1024 * 1024);
const CLIENT_UPLOAD_MANIFEST_FILE = '.upload-manifest.json';
const CLIENT_UPLOAD_STATUS_FILE = '.upload-status.json';
const CLIENT_DEDUP_STATUS_FILE = '.dedup-status.json';
const CLIENT_UPLOAD_RAW_DIR = '_upload';
const CLIENT_UPLOAD_REVIEW_DIR = process.env.CLIENT_UPLOAD_REVIEW_DIR || 'review_input';
const CLIENT_UPLOAD_OVERHEAT_INPUT_DIR = process.env.CLIENT_UPLOAD_OVERHEAT_INPUT_DIR || 'overheat_input';
const CLIENT_UPLOAD_VIS_PREFIX = process.env.CLIENT_UPLOAD_VIS_PREFIX || 'vis_review_';
const upyunUploadBridge = createUpyunUploadBridge({
  serviceName: process.env.UPYUN_SERVICE,
  operatorName: process.env.UPYUN_OPERATOR,
  operatorPassword: process.env.UPYUN_PASSWORD,
  apiDomain: process.env.UPYUN_API_DOMAIN || 'v0.api.upyun.com',
  objectPrefix: process.env.UPYUN_OBJECT_PREFIX || 'client-uploads-staging',
  uploadTtlDays: process.env.UPYUN_UPLOAD_TTL_DAYS || 1
});
const RESULT_VIS_GENERATOR_SCRIPT = path.resolve(__dirname, 'result-visualization/generate_result_visuals.py');
const REVIEW_INDEX_CACHE_PATH = path.join(RUNTIME_ROOT, 'review-image-index.json');
const REVIEW_STATUS_FILE = 'review_status.json';
const LEGACY_REVIEW_STATUS_PATH = path.join(RUNTIME_ROOT, 'review-status.json');
fs.mkdirSync(CLIENT_UPLOAD_ROOT, { recursive: true });
fs.mkdirSync(ADAPTER_OUTPUT_ROOT, { recursive: true });
fs.mkdirSync(OVERHEAT_API_INPUT_ROOT, { recursive: true });
fs.mkdirSync(OVERHEAT_API_OUTPUT_ROOT, { recursive: true });
const taskStore = new TaskStore(
  process.env.TASK_DATABASE_PATH || path.join(RUNTIME_ROOT, 'task-queue.sqlite')
);
const gpuJobQueue = new GpuJobQueue({
  store: taskStore,
  slots: GPU_WORKER_SLOTS,
  minFreeMb: process.env.GPU_QUEUE_MIN_FREE_MB || 4096,
  maxUtilization: process.env.GPU_QUEUE_MAX_UTILIZATION || 60,
  pollIntervalMs: process.env.GPU_QUEUE_POLL_INTERVAL_MS || 2000,
  overheatDefaultSeconds: process.env.GPU_QUEUE_OVERHEAT_DEFAULT_SECONDS || 600,
  dedupDefaultSeconds: process.env.GPU_QUEUE_DEDUP_DEFAULT_SECONDS || 300
});
console.log(`GPU worker slots: ${GPU_WORKER_SLOTS.map(slot => slot.deviceIndex).join(', ')}`);
const DEDUP_REVIEW_DIR_NAME = '设备编号汇总最终结果_添加过热';
const DEDUP_REVIEW_RESULT_COLUMN = '人工复核是否重复';
const DEDUP_REVIEWED_AT_COLUMN = '人工复核时间';
const HEATMAP_RENDER_VERSION = '2';
const dedupReviewWorkbookCache = new Map();
const folderDefectsCache = new Map();
const allDefectsCache = new Map();
const folderListCache = new Map();
const npyMatrixCache = new Map();
const heatmapCache = new Map();
let reviewImageIndexCache = null;
const resultVisualRuntime = new Map();
let lastOverheatRecognitionStatus = {
  ok: false,
  running: false,
  mode: config.overheatRecognition?.mode || 'fake',
  message: 'not-started'
};

console.log(`Data directory: ${getBaseDir()}`);
console.log(`Review vis directory: ${getVisDir()}`);
if (IMAGE_CDN_BASE_URL) {
  console.log(`Image CDN enabled: ${IMAGE_CDN_BASE_URL}`);
}
console.log(upyunUploadBridge.configured
  ? `Client upload provider: UPYUN (${upyunUploadBridge.serviceName})`
  : 'Client upload provider: UPYUN not configured');

function resetRuntimeCaches() {
  dedupReviewWorkbookCache.clear();
  folderDefectsCache.clear();
  allDefectsCache.clear();
  folderListCache.clear();
  npyMatrixCache.clear();
  heatmapCache.clear();
  reviewImageIndexCache = null;
  resultVisualRuntime.delete(getRuntimeContextKey());
}

function getRuntimeContextKey() {
  return getActiveTaskContext()?.taskId || `legacy:${getBaseDir()}`;
}

function getResultVisualRuntime() {
  const key = getRuntimeContextKey();
  if (!resultVisualRuntime.has(key)) {
    resultVisualRuntime.set(key, {
      promise: null,
      status: {
        ok: false,
        running: false,
        message: 'not-started'
      }
    });
  }
  return resultVisualRuntime.get(key);
}

function resolveUserDataDir(inputPath) {
  const rawPath = String(inputPath || '').trim();
  if (!rawPath) {
    throw new Error('复核文件路径不能为空');
  }

  const resolvedPath = path.resolve(rawPath.startsWith('~')
    ? path.join(process.env.HOME || '', rawPath.slice(1))
    : rawPath);

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`文件夹不存在: ${resolvedPath}`);
  }

  const stat = fs.statSync(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`请选择文件夹，不是文件: ${resolvedPath}`);
  }

  return resolvedPath;
}

function setActiveDataDir(nextDataDir, options = {}) {
  const resolvedPath = resolveUserDataDir(nextDataDir);
  const context = buildActiveDataContext(resolvedPath, options);
  Object.assign(legacyRuntimeContext, {
    ...context,
    resultVisDir: context.activeTask?.taskDir
      ? path.join(context.activeTask.taskDir, 'result-visualization')
      : DEFAULT_RESULT_VIS_DIR
  });
  resetRuntimeCaches();

  console.log(`Active data directory switched: ${getBaseDir()}`);
  if (getActiveTaskContext()) {
    console.log(`Active upload task: ${getActiveTaskContext().taskId}`);
    console.log(`Active upload task root: ${getActiveTaskContext().taskDir}`);
  }
  console.log(`Active review vis directory switched: ${getVisDir()}`);

  return getActiveDataDirPayload();
}

function getRequestTaskId(req) {
  return String(
    req.headers?.['x-task-id'] ||
    req.query?.taskId ||
    req.body?.taskId ||
    ''
  ).trim();
}

function getRequestClientId(req) {
  return normalizeClientId(
    req.headers?.['x-client-id'] ||
    req.body?.clientId ||
    ''
  );
}

function getRuntimeContext() {
  return requestTaskContext.getStore() || legacyRuntimeContext;
}

function getBaseDir() {
  return getRuntimeContext().dataDir;
}

function getBaseDedupDir() {
  return getRuntimeContext().dedupDir;
}

function getVisDir() {
  return getRuntimeContext().visDir;
}

function getVisBaseDir() {
  return getRuntimeContext().visBaseDir;
}

function getResultVisDir() {
  return getRuntimeContext().resultVisDir;
}

function getActiveTaskContext() {
  return getRuntimeContext().activeTask;
}

function createTaskRuntimeContext(task) {
  const activeTask = {
    taskId: task.taskId,
    uploadId: task.uploadId,
    rootName: task.rootName,
    safeRootName: task.safeRootName,
    taskDir: task.taskDir,
    uploadDir: task.uploadDir,
    outputDir: task.outputDir,
    overheatInputDir: task.overheatInputDir,
    adapterArchiveDir: task.adapterArchiveDir,
    apiOutputDir: task.apiOutputDir,
    visDir: task.visDir
  };

  return {
    dataDir: task.outputDir,
    dedupDir: task.outputDir,
    visBaseDir: task.outputDir,
    visDir: task.visDir,
    resultVisDir: path.join(task.taskDir, 'result-visualization'),
    activeTask
  };
}

function runWithTaskContext(task, callback) {
  return requestTaskContext.run(createTaskRuntimeContext(task), callback);
}

function buildActiveDataContext(resolvedPath, options = {}) {
  const explicitTask = options.taskDir
    ? normalizeClientUploadTaskOptions(options)
    : inferClientUploadTaskFromPath(resolvedPath);

  if (explicitTask) {
    const dataDir = resolveUserDataDir(explicitTask.outputDir);
    const requestedVisDir = path.resolve(explicitTask.visDir || getClientUploadVisDir(explicitTask.taskDir, explicitTask.taskId));
    const visDir = prepareTaskVisDirectory(dataDir, requestedVisDir);
    const activeTask = {
      taskId: explicitTask.taskId,
      rootName: explicitTask.rootName,
      safeRootName: explicitTask.safeRootName,
      taskDir: explicitTask.taskDir,
      uploadDir: explicitTask.uploadDir,
      overheatInputDir: explicitTask.overheatInputDir,
      outputDir: dataDir,
      adapterArchiveDir: explicitTask.adapterArchiveDir,
      apiOutputDir: explicitTask.apiOutputDir,
      visDir
    };

    return {
      dataDir,
      dedupDir: dataDir,
      visBaseDir: dataDir,
      visDir,
      activeTask
    };
  }

  const dataDir = resolvedPath;
  return {
    dataDir,
    dedupDir: options.dedupDir ? resolveUserDataDir(options.dedupDir) : dataDir,
    visBaseDir: options.visBaseDir ? resolveUserDataDir(options.visBaseDir) : dataDir,
    visDir: options.visDir ? path.resolve(options.visDir) : path.join(dataDir, 'vis'),
    activeTask: null
  };
}

function normalizeClientUploadTaskOptions(options) {
  const taskDir = path.resolve(options.taskDir);
  const taskId = String(options.taskId || path.basename(taskDir).split('-').pop() || '').trim();
  const manifestTask = readClientUploadTaskFromDir(taskDir);
  const safeRootName = options.safeRootName || manifestTask?.safeRootName || sanitizeClientUploadName(options.rootName || manifestTask?.rootName || 'client-folder');
  return {
    taskId,
    rootName: options.rootName || manifestTask?.rootName || '',
    safeRootName,
    taskDir,
    uploadDir: path.resolve(options.uploadDir || path.join(taskDir, CLIENT_UPLOAD_RAW_DIR)),
    overheatInputDir: path.resolve(options.overheatInputDir || getClientUploadOverheatInputDir(taskDir)),
    outputDir: path.resolve(options.outputDir || getClientUploadReviewOutputDir(safeRootName, taskId, taskDir)),
    adapterArchiveDir: path.resolve(options.adapterArchiveDir || getClientUploadAdapterArchiveDir(safeRootName, taskId)),
    apiOutputDir: path.resolve(options.apiOutputDir || getClientUploadApiOutputDir(safeRootName, taskId)),
    visDir: path.resolve(options.visDir || getClientUploadVisDir(taskDir, taskId))
  };
}

function inferClientUploadTaskFromPath(resolvedPath) {
  const candidates = [resolvedPath, path.dirname(resolvedPath)];
  for (const candidate of candidates) {
    const task = readClientUploadTaskFromDir(candidate);
    if (task) return task;
  }

  return null;
}

function readClientUploadTaskFromDir(taskDir) {
  const resolvedTaskDir = path.resolve(taskDir);
  if (!isPathInside(CLIENT_UPLOAD_ROOT, resolvedTaskDir)) return null;

  const manifestPath = path.join(resolvedTaskDir, CLIENT_UPLOAD_MANIFEST_FILE);
  const manifest = readJsonFile(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.files) || !manifest.taskId) return null;

  const taskId = String(manifest.taskId);
  const safeRootName = manifest.safeRootName || sanitizeClientUploadName(manifest.rootName || 'client-folder');
  return {
    taskId,
    uploadId: String(manifest.uploadId || taskId),
    rootName: manifest.rootName || '',
    safeRootName,
    taskDir: resolvedTaskDir,
    uploadDir: path.join(resolvedTaskDir, CLIENT_UPLOAD_RAW_DIR),
    overheatInputDir: getClientUploadOverheatInputDir(resolvedTaskDir),
    outputDir: getClientUploadReviewOutputDir(safeRootName, taskId, resolvedTaskDir),
    adapterArchiveDir: getClientUploadAdapterArchiveDir(safeRootName, taskId),
    apiOutputDir: getClientUploadApiOutputDir(safeRootName, taskId),
    visDir: getClientUploadVisDir(resolvedTaskDir, taskId),
    manifestPath,
    statusPath: path.join(resolvedTaskDir, CLIENT_UPLOAD_STATUS_FILE),
    manifestHash: manifest.manifestHash,
    contentFingerprint: manifest.contentFingerprint || manifest.manifestHash,
    ownerKey: manifest.ownerKey || '',
    pipelineVersion: manifest.pipelineVersion || '',
    chunkSize: manifest.chunkSize || CLIENT_UPLOAD_CHUNK_SIZE,
    files: manifest.files
  };
}

function prepareTaskVisDirectory(reviewDir, taskVisDir) {
  const pipelineVisDir = path.join(reviewDir, 'vis');
  const resolvedTaskVisDir = path.resolve(taskVisDir);
  fs.mkdirSync(resolvedTaskVisDir, { recursive: true });

  if (path.resolve(pipelineVisDir) === resolvedTaskVisDir) {
    return resolvedTaskVisDir;
  }

  try {
    ensureDirectorySymlink(pipelineVisDir, resolvedTaskVisDir);
    return resolvedTaskVisDir;
  } catch (err) {
    console.warn(`Failed to link task vis directory ${pipelineVisDir} -> ${resolvedTaskVisDir}:`, err.message);
    fs.mkdirSync(pipelineVisDir, { recursive: true });
    return pipelineVisDir;
  }
}

function ensureDirectorySymlink(linkPath, targetDir) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });

  const existing = getLinkStat(linkPath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      if (currentTarget === path.resolve(targetDir)) return;
      fs.unlinkSync(linkPath);
    } else if (existing.isDirectory()) {
      moveDirectoryEntries(linkPath, targetDir);
      fs.rmSync(linkPath, { recursive: true, force: true });
    } else {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  }

  const relativeTarget = path.relative(path.dirname(linkPath), targetDir) || '.';
  fs.symlinkSync(relativeTarget, linkPath, 'dir');
}

function getLinkStat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (_err) {
    return null;
  }
}

function moveDirectoryEntries(sourceDir, targetDir) {
  if (!fs.existsSync(sourceDir)) return;
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir)) {
    const sourcePath = path.join(sourceDir, entry);
    const targetPath = path.join(targetDir, entry);
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    try {
      fs.renameSync(sourcePath, targetPath);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.cpSync(sourcePath, targetPath, { recursive: true, force: true });
      fs.rmSync(sourcePath, { recursive: true, force: true });
    }
  }
}

async function runOverheatRecognition(inputDir, options = {}) {
  const resolvedInputDir = resolveUserDataDir(inputDir);
  const outputDir = resolveOverheatRecognitionOutputDir(resolvedInputDir, options.outputDir);
  const mode = config.overheatRecognition?.mode || 'fake';

  lastOverheatRecognitionStatus = {
    ok: false,
    running: true,
    mode,
    inputDir: resolvedInputDir,
    outputDir,
    overheatInputDir: options.overheatInputDir ? path.resolve(options.overheatInputDir) : undefined,
    apiOutputDir: options.apiOutputDir ? path.resolve(options.apiOutputDir) : undefined,
    startedAt: new Date().toISOString(),
    message: 'running'
  };

  try {
    let result;
    if (mode === 'fake') {
      options.onProgress?.(15, '正在准备过热识别数据');
      result = await runFakeOverheatRecognition(resolvedInputDir, outputDir);
    } else {
      const overheatInputDir = resolveOverheatApiInputDir(
        resolvedInputDir,
        outputDir,
        options.overheatInputDir || options.apiInputDir || options.normalizedInputDir
      );

      lastOverheatRecognitionStatus = {
        ...lastOverheatRecognitionStatus,
        overheatInputDir,
        message: 'preparing-api-input'
      };
      options.onProgress?.(8, '正在整理过热识别输入');

      const inputAdapter = options.resumeApiTaskId
        ? { resumed: true, inputDir: resolvedInputDir, outputDir: overheatInputDir }
        : await prepareOverheatApiInput(resolvedInputDir, overheatInputDir);
      options.onProgress?.(15, '过热识别输入准备完成');
      result = await runExternalOverheatRecognition(overheatInputDir, outputDir, {
        ...options,
        rawInputDir: resolvedInputDir,
        overheatInputDir,
        inputAdapter
      });
    }

    lastOverheatRecognitionStatus = {
      ok: true,
      running: false,
      ...result,
      finishedAt: new Date().toISOString(),
      message: 'done'
    };
    options.onProgress?.(98, '过热识别结果已生成');
    return lastOverheatRecognitionStatus;
  } catch (err) {
    lastOverheatRecognitionStatus = {
      ok: false,
      running: false,
      mode,
      inputDir: resolvedInputDir,
      outputDir,
      overheatInputDir: options.overheatInputDir ? path.resolve(options.overheatInputDir) : undefined,
      error: err.message,
      finishedAt: new Date().toISOString(),
      message: 'failed'
    };
    throw err;
  }
}

function resolveOverheatRecognitionOutputDir(inputDir, requestedOutputDir) {
  if (requestedOutputDir) {
    return path.resolve(requestedOutputDir);
  }

  const safeName = sanitizeClientUploadName(path.basename(inputDir) || 'recognition-task');
  const digest = crypto.createHash('sha1').update(inputDir).digest('hex').slice(0, 12);
  return path.join(OVERHEAT_OUTPUT_DIR, `${safeName}-${digest}`);
}

function resolveOverheatApiInputDir(inputDir, outputDir, requestedInputDir) {
  if (requestedInputDir) {
    return path.resolve(requestedInputDir);
  }

  return getStandaloneOverheatApiInputDir(outputDir || inputDir);
}

async function prepareOverheatApiInput(rawInputDir, overheatInputDir) {
  if (!fs.existsSync(OVERHEAT_INPUT_ADAPTER_SCRIPT)) {
    throw new Error(`过热接口输入适配器不存在: ${OVERHEAT_INPUT_ADAPTER_SCRIPT}`);
  }

  const resolvedRawInputDir = path.resolve(rawInputDir);
  const resolvedOverheatInputDir = path.resolve(overheatInputDir);
  if (resolvedOverheatInputDir === resolvedRawInputDir || isPathInside(resolvedOverheatInputDir, resolvedRawInputDir)) {
    throw new Error(`过热接口输入适配器输出目录不能是原始上传目录或其上级目录: ${resolvedOverheatInputDir}`);
  }

  prepareCleanOutputDir(resolvedOverheatInputDir, {
    protectedRoots: [CLIENT_UPLOAD_ROOT, OVERHEAT_API_INPUT_ROOT],
    chmodMode: 0o775
  });

  return execFileJson('python3', [
    OVERHEAT_INPUT_ADAPTER_SCRIPT,
    '--input',
    resolvedRawInputDir,
    '--output',
    resolvedOverheatInputDir,
    '--overwrite',
    '--link-mode',
    OVERHEAT_INPUT_ADAPTER_LINK_MODE
  ], {
    cwd: path.dirname(OVERHEAT_INPUT_ADAPTER_SCRIPT),
    timeout: 60 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024
  });
}

async function runExternalOverheatRecognition(inputDir, outputDir, options = {}) {
  const apiBaseUrl = trimTrailingSlash(options.apiBaseUrl || OVERHEAT_API_BASE_URL);
  if (!apiBaseUrl) {
    throw new Error('过热识别接口地址为空，请配置 OVERHEAT_API_BASE_URL');
  }
  if (!fs.existsSync(RESULT_ADAPTER_SCRIPT)) {
    throw new Error(`适配器脚本不存在: ${RESULT_ADAPTER_SCRIPT}`);
  }

  const apiOutputDir = path.resolve(options.apiOutputDir || getStandaloneOverheatApiOutputDir(outputDir));
  if (options.resumeApiTaskId) {
    fs.mkdirSync(apiOutputDir, { recursive: true });
  } else {
    prepareCleanOutputDir(apiOutputDir, {
      protectedRoots: [CLIENT_UPLOAD_ROOT, OVERHEAT_API_OUTPUT_ROOT, ADAPTER_OUTPUT_ROOT],
      chmodMode: 0o777
    });
  }

  let apiTaskId = String(options.resumeApiTaskId || '').trim();
  if (!apiTaskId) {
    const submitPayload = buildOverheatApiPayload(inputDir, apiOutputDir);
    const submitted = await submitExternalOverheatTask(apiBaseUrl, submitPayload);
    apiTaskId = submitted.task_id || submitted.taskId || submitted.id;
    options.onExternalTask?.(apiTaskId);
  }
  if (!apiTaskId) {
    throw new Error('过热识别接口没有返回 task_id');
  }
  options.onProgress?.(20, '过热识别服务已接收任务');

  const apiStatus = await waitForExternalOverheatTask(apiBaseUrl, apiTaskId, {
    inputDir: options.rawInputDir || inputDir,
    overheatInputDir: inputDir,
    outputDir,
    apiOutputDir,
    onProgress: options.onProgress
  });

  options.onProgress?.(88, '正在转换过热识别结果');
  prepareCleanOutputDir(outputDir, {
    protectedRoots: [CLIENT_UPLOAD_ROOT, OVERHEAT_API_OUTPUT_ROOT, ADAPTER_OUTPUT_ROOT],
    chmodMode: 0o775
  });
  const adapterResult = await runResultAdapter(apiOutputDir, outputDir);
  const outputStats = collectDatasetStats(outputDir);
  if (!isReviewReadyDatasetStats(outputStats)) {
    throw new Error(`适配器输出不是有效复核输入: ${outputDir}`);
  }

  return {
    mode: config.overheatRecognition?.mode || 'api',
    source: 'overheat-api-adapter',
    inputDir: options.rawInputDir || inputDir,
    overheatInputDir: inputDir,
    apiBaseUrl,
    apiTaskId,
    apiOutputDir,
    outputDir,
    apiStatus,
    inputAdapter: options.inputAdapter || null,
    adapter: adapterResult,
    outputStats
  };
}

function getStandaloneOverheatApiInputDir(outputDir) {
  const safeName = sanitizeClientUploadName(path.basename(outputDir) || 'recognition-task');
  const digest = crypto.createHash('sha1').update(outputDir).digest('hex').slice(0, 12);
  return path.join(OVERHEAT_API_INPUT_ROOT, `${safeName}-${digest}`);
}

function getStandaloneOverheatApiOutputDir(outputDir) {
  const safeName = sanitizeClientUploadName(path.basename(outputDir) || 'recognition-task');
  const digest = crypto.createHash('sha1').update(outputDir).digest('hex').slice(0, 12);
  return path.join(OVERHEAT_API_OUTPUT_ROOT, `${safeName}-${digest}`);
}

function prepareCleanOutputDir(targetDir, options = {}) {
  const resolvedDir = path.resolve(targetDir);
  const protectedRoots = (options.protectedRoots || []).map(root => path.resolve(root));
  if (protectedRoots.includes(resolvedDir)) {
    throw new Error(`拒绝清空受保护目录: ${resolvedDir}`);
  }
  fs.rmSync(resolvedDir, { recursive: true, force: true });
  fs.mkdirSync(resolvedDir, { recursive: true });
  if (options.chmodMode) {
    try {
      fs.chmodSync(resolvedDir, options.chmodMode);
    } catch (err) {
      console.warn(`Failed to chmod ${resolvedDir}:`, err.message);
    }
  }
}

function buildOverheatApiPayload(inputDir, apiOutputDir) {
  const payload = {
    input_dir: inputDir,
    output_dir: apiOutputDir,
    mmdet1_device: OVERHEAT_API_MMDET1_DEVICE,
    mmdet2_device: OVERHEAT_API_MMDET2_DEVICE,
    yolo_device: OVERHEAT_API_YOLO_DEVICE
  };

  payload.failure_dir = path.join(apiOutputDir, 'failure_images');
  if (OVERHEAT_API_TSDK_PATH) payload.tsdk_path = OVERHEAT_API_TSDK_PATH;
  return payload;
}

async function submitExternalOverheatTask(apiBaseUrl, payload) {
  return fetchJsonWithTimeout(`${apiBaseUrl}/tasks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  }, 30000);
}

async function waitForExternalOverheatTask(apiBaseUrl, apiTaskId, context = {}) {
  const startedAt = Date.now();
  let lastStatus = null;

  while (Date.now() - startedAt <= OVERHEAT_API_TIMEOUT_MS) {
    const status = await fetchJsonWithTimeout(`${apiBaseUrl}/tasks/${encodeURIComponent(apiTaskId)}`, {
      method: 'GET'
    }, 30000);
    lastStatus = status;
    const state = String(status.status || status.state || '').toLowerCase();

    lastOverheatRecognitionStatus = {
      ...lastOverheatRecognitionStatus,
      ...context,
      apiTaskId,
      apiStatus: status,
      apiState: state || 'unknown',
      elapsedMs: Date.now() - startedAt,
      message: `api-${state || 'unknown'}`
    };
    const apiProgress = Number(status.progress ?? status.percent ?? status.percentage);
    const mappedProgress = Number.isFinite(apiProgress)
      ? 20 + Math.max(0, Math.min(100, apiProgress)) * 0.65
      : Math.min(82, 24 + Math.floor((Date.now() - startedAt) / 30000));
    context.onProgress?.(mappedProgress, status.message || `过热识别处理中（${state || '运行中'}）`);

    if (['finished', 'success', 'succeeded', 'done', 'completed'].includes(state)) {
      return status;
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(state)) {
      throw new Error(status.error || status.message || `过热识别任务失败: ${apiTaskId}`);
    }

    await sleep(OVERHEAT_API_POLL_INTERVAL_MS);
  }

  throw new Error(`过热识别任务超时: ${apiTaskId}, 最后状态: ${JSON.stringify(lastStatus)}`);
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_err) {
        data = null;
      }
    }

    if (!response.ok) {
      throw new Error(data?.error || data?.message || text || `HTTP ${response.status}`);
    }
    if (!data) {
      throw new Error(`接口没有返回 JSON: ${url}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function runResultAdapter(inputDir, outputDir) {
  return new Promise((resolve, reject) => {
    execFile(
      'python3',
      [
        RESULT_ADAPTER_SCRIPT,
        '--input',
        inputDir,
        '--output',
        outputDir,
        '--overwrite'
      ],
      {
        cwd: path.dirname(RESULT_ADAPTER_SCRIPT),
        maxBuffer: 64 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        const outputText = String(stdout || '').trim();
        const errorText = String(stderr || '').trim();
        const parsed = parseTrailingJsonObject(outputText);

        if (error) {
          reject(new Error(errorText || outputText || error.message));
          return;
        }

        resolve({
          inputDir,
          outputDir,
          stats: parsed,
          stdout: outputText.split(/\r?\n/).slice(-20).join('\n'),
          stderr: errorText
        });
      }
    );
  });
}

function parseTrailingJsonObject(text) {
  const rawText = String(text || '').trim();
  for (let index = rawText.lastIndexOf('{'); index >= 0; index = rawText.lastIndexOf('{', index - 1)) {
    try {
      return JSON.parse(rawText.slice(index));
    } catch (_err) {}
  }
  return null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runFakeOverheatRecognition(inputDir, outputDir) {
  const inputStats = collectDatasetStats(inputDir);

  if (isReviewReadyDatasetStats(inputStats)) {
    const copyResult = copyReviewReadyUpload(inputDir, outputDir);

    return {
      mode: 'fake',
      source: 'uploaded-review-ready-folder',
      inputDir,
      outputDir,
      copiedFromUpload: true,
      ...copyResult,
      inputStats
    };
  }

  const fakeSourceDir = resolveUserDataDir(OVERHEAT_FAKE_SOURCE_DIR);
  const sourceFolders = fs.readdirSync(fakeSourceDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== 'vis' && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
    .slice(0, OVERHEAT_FAKE_FOLDER_LIMIT);

  if (!sourceFolders.length) {
    throw new Error(`fake 过热识别样例目录为空: ${fakeSourceDir}`);
  }

  prepareCleanOutputDir(outputDir, {
    protectedRoots: [CLIENT_UPLOAD_ROOT, OVERHEAT_API_OUTPUT_ROOT, ADAPTER_OUTPUT_ROOT],
    chmodMode: 0o775
  });

  const copiedFolders = [];
  for (const folderName of sourceFolders) {
    const sourcePath = path.join(fakeSourceDir, folderName);
    const targetPath = path.join(outputDir, folderName);
    fs.cpSync(sourcePath, targetPath, { recursive: true, force: true });
    copiedFolders.push(folderName);
  }

  return {
    mode: 'fake',
    source: 'fake-sample',
    inputDir,
    outputDir,
    fakeSourceDir,
    copiedFolders,
    copiedFolderCount: copiedFolders.length,
    inputStats
  };
}

function copyReviewReadyUpload(inputDir, outputDir) {
  const uploadTask = inferClientUploadTaskFromPath(inputDir);
  const rootFolderName = uploadTask
    ? sanitizeClientUploadName(uploadTask.rootName || uploadTask.safeRootName || 'client-folder')
    : '';
  const rootFileTargetDir = rootFolderName ? path.join(outputDir, rootFolderName) : outputDir;
  let rootFileCount = 0;
  let folderCount = 0;

  fs.mkdirSync(outputDir, { recursive: true });

  for (const entry of fs.readdirSync(inputDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const sourcePath = path.join(inputDir, entry.name);

    if (entry.isFile()) {
      fs.mkdirSync(rootFileTargetDir, { recursive: true });
      fs.cpSync(sourcePath, path.join(rootFileTargetDir, entry.name), { force: true });
      rootFileCount += 1;
      continue;
    }

    if (entry.isDirectory()) {
      if (entry.name === 'vis' || entry.name.startsWith('设备编号')) continue;
      fs.cpSync(sourcePath, path.join(outputDir, entry.name), { recursive: true, force: true });
      folderCount += 1;
    }
  }

  return {
    uploadTaskId: uploadTask?.taskId || '',
    wrappedRootFilesIn: rootFileCount ? path.relative(outputDir, rootFileTargetDir) || '.' : '',
    rootFileCount,
    copiedFolderCount: folderCount
  };
}

function isReviewReadyDatasetStats(stats) {
  return Boolean(
    stats &&
    stats.imageCount > 0 &&
    stats.jsonCount > 0 &&
    stats.npyCount > 0
  );
}

function collectDatasetStats(rootDir) {
  const stats = {
    imageCount: 0,
    jsonCount: 0,
    npyCount: 0,
    otherCount: 0,
    fileCount: 0,
    folderCount: 0
  };
  const stack = [rootDir];

  while (stack.length) {
    const currentDir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (_err) {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stats.folderCount += 1;
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      stats.fileCount += 1;
      if (/\.(jpe?g|png|bmp|webp|tiff?)$/i.test(entry.name)) {
        stats.imageCount += 1;
      } else if (/\.json$/i.test(entry.name)) {
        stats.jsonCount += 1;
      } else if (/\.npy$/i.test(entry.name)) {
        stats.npyCount += 1;
      } else {
        stats.otherCount += 1;
      }
    }
  }

  return stats;
}

function createClientUploadSession(
  rootName = '',
  files = [],
  chunkSize = CLIENT_UPLOAD_CHUNK_SIZE,
  idempotencyKey = '',
  options = {}
) {
  const normalizedFiles = normalizeClientUploadManifest(files);
  if (!normalizedFiles.length) {
    throw new Error('上传文件夹为空');
  }

  const normalizedRootName = String(rootName || '');
  const safeRootName = sanitizeClientUploadName(rootName || 'client-folder');
  const contentFingerprint = createClientUploadManifestHash(normalizedFiles);
  const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
  const ownerKey = normalizeClientId(options.ownerKey || '');
  const previousTaskId = String(options.previousTaskId || '').trim();
  let existingTask = normalizedIdempotencyKey
    ? taskStore.getTaskByIdempotencyKey(normalizedIdempotencyKey)
    : null;
  let reuseReason = existingTask ? 'idempotency-key' : '';

  if (!existingTask && ownerKey) {
    existingTask = taskStore.getTaskByOwnerFingerprint(
      ownerKey,
      contentFingerprint,
      PIPELINE_CACHE_VERSION,
      normalizedRootName
    );
    if (existingTask) reuseReason = 'browser-folder-fingerprint';
  }

  if (!existingTask && ownerKey && previousTaskId) {
    const previousTask = taskStore.getTask(previousTaskId);
    const previousPipelineMatches = !previousTask?.pipelineVersion
      || previousTask.pipelineVersion === PIPELINE_CACHE_VERSION;
    if (
      previousTask
      && (!previousTask.ownerKey || previousTask.ownerKey === ownerKey)
      && previousTask.contentFingerprint === contentFingerprint
      && previousTask.rootName === normalizedRootName
      && previousPipelineMatches
    ) {
      existingTask = attachClientTaskOwner(previousTask.taskId, ownerKey);
      reuseReason = 'active-task-fingerprint';
    }
  }

  if (existingTask) {
    const task = getClientUploadTask(existingTask.taskId);
    return {
      ...task,
      reusedExistingTask: true,
      reuseReason
    };
  }

  const taskId = createUuidV7();
  const uploadId = crypto.randomUUID();
  const taskDir = path.join(CLIENT_UPLOAD_ROOT, `${safeRootName}-${taskId}`);
  const uploadDir = path.join(taskDir, CLIENT_UPLOAD_RAW_DIR);
  const overheatInputDir = getClientUploadOverheatInputDir(taskDir);
  const outputDir = getClientUploadReviewOutputDir(safeRootName, taskId, taskDir);
  const adapterArchiveDir = getClientUploadAdapterArchiveDir(safeRootName, taskId);
  const apiOutputDir = getClientUploadApiOutputDir(safeRootName, taskId);
  const visDir = getClientUploadVisDir(taskDir, taskId);
  const manifestPath = path.join(taskDir, CLIENT_UPLOAD_MANIFEST_FILE);
  const statusPath = path.join(taskDir, CLIENT_UPLOAD_STATUS_FILE);
  const safeChunkSize = Math.max(1, Number(chunkSize || CLIENT_UPLOAD_CHUNK_SIZE));

  fs.mkdirSync(uploadDir, { recursive: true });
  writeJsonFile(manifestPath, {
    schemaVersion: 3,
    rootName: normalizedRootName,
    safeRootName,
    taskId,
    uploadId,
    ownerKey,
    pipelineVersion: PIPELINE_CACHE_VERSION,
    contentFingerprint,
    manifestHash: contentFingerprint,
    chunkSize: safeChunkSize,
    files: normalizedFiles,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  if (!fs.existsSync(statusPath)) {
    writeJsonFile(statusPath, {
      state: 'uploading',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  }

  taskStore.createTask({
    taskId,
    uploadId,
    idempotencyKey: normalizedIdempotencyKey,
    contentFingerprint,
    ownerKey,
    pipelineVersion: PIPELINE_CACHE_VERSION,
    rootName: normalizedRootName,
    safeRootName,
    taskDir,
    state: 'UPLOADING',
    metadata: {
      fileCount: normalizedFiles.length,
      totalBytes: normalizedFiles.reduce((total, file) => total + file.size, 0)
    }
  });

  return {
    taskId,
    uploadId,
    rootName: normalizedRootName,
    safeRootName,
    taskDir,
    uploadDir,
    overheatInputDir,
    outputDir,
    adapterArchiveDir,
    apiOutputDir,
    visDir,
    manifestPath,
    statusPath,
    manifestHash: contentFingerprint,
    contentFingerprint,
    ownerKey,
    pipelineVersion: PIPELINE_CACHE_VERSION,
    reusedExistingTask: false,
    reuseReason: '',
    chunkSize: safeChunkSize,
    files: normalizedFiles
  };
}

function toClientUploadSessionPayload(task) {
  return {
    taskId: task.taskId,
    uploadId: task.uploadId,
    rootName: task.rootName,
    safeRootName: task.safeRootName,
    taskDir: task.taskDir,
    uploadDir: task.uploadDir,
    overheatInputDir: task.overheatInputDir,
    outputDir: task.outputDir,
    adapterArchiveDir: task.adapterArchiveDir,
    apiOutputDir: task.apiOutputDir,
    visDir: task.visDir,
    relativeUploadDir: path.relative(__dirname, task.uploadDir),
    relativeVisDir: path.relative(__dirname, task.visDir),
    chunkSize: task.chunkSize,
    fileCount: task.files.length,
    contentFingerprint: task.contentFingerprint || task.manifestHash,
    pipelineVersion: task.pipelineVersion || PIPELINE_CACHE_VERSION,
    reusedExistingTask: Boolean(task.reusedExistingTask),
    reuseReason: task.reuseReason || ''
  };
}

function getClientUploadTask(identifier) {
  const requestedId = String(identifier || '').trim();
  if (!/^[0-9a-f-]{24,36}$/i.test(requestedId)) {
    throw new Error('无效的上传会话');
  }

  const storedTask = taskStore.getTask(requestedId);
  if (storedTask) {
    return readClientUploadTaskRecord(storedTask);
  }

  const matches = fs.existsSync(CLIENT_UPLOAD_ROOT)
    ? fs.readdirSync(CLIENT_UPLOAD_ROOT).filter(name => name.endsWith(`-${requestedId}`))
    : [];
  if (!matches.length) {
    throw new Error('上传会话不存在或已过期');
  }

  const taskDir = path.join(CLIENT_UPLOAD_ROOT, matches[0]);
  if (!isPathInside(CLIENT_UPLOAD_ROOT, taskDir) || !fs.existsSync(taskDir)) {
    throw new Error('上传目录无效');
  }

  const manifestPath = path.join(taskDir, CLIENT_UPLOAD_MANIFEST_FILE);
  const manifest = readJsonFile(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error('上传清单不存在或已损坏');
  }

  const taskId = String(manifest.taskId || requestedId);
  const uploadId = String(manifest.uploadId || taskId);
  const safeRootName = manifest.safeRootName || sanitizeClientUploadName(manifest.rootName || 'client-folder');
  taskStore.registerTask({
    taskId,
    uploadId,
    contentFingerprint: manifest.contentFingerprint || manifest.manifestHash || taskId,
    ownerKey: manifest.ownerKey || '',
    pipelineVersion: manifest.pipelineVersion || '',
    rootName: manifest.rootName || '',
    safeRootName,
    taskDir,
    state: mapLegacyTaskState(readJsonFile(path.join(taskDir, CLIENT_UPLOAD_STATUS_FILE), {})?.state),
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
    metadata: { migratedFromManifest: true }
  });
  return {
    taskId,
    uploadId,
    rootName: manifest.rootName || '',
    safeRootName,
    taskDir,
    uploadDir: path.join(taskDir, CLIENT_UPLOAD_RAW_DIR),
    overheatInputDir: getClientUploadOverheatInputDir(taskDir),
    outputDir: getClientUploadReviewOutputDir(safeRootName, taskId, taskDir),
    adapterArchiveDir: getClientUploadAdapterArchiveDir(safeRootName, taskId),
    apiOutputDir: getClientUploadApiOutputDir(safeRootName, taskId),
    visDir: getClientUploadVisDir(taskDir, taskId),
    manifestPath,
    statusPath: path.join(taskDir, CLIENT_UPLOAD_STATUS_FILE),
    manifestHash: manifest.manifestHash,
    contentFingerprint: manifest.contentFingerprint || manifest.manifestHash,
    ownerKey: manifest.ownerKey || '',
    pipelineVersion: manifest.pipelineVersion || '',
    chunkSize: manifest.chunkSize || CLIENT_UPLOAD_CHUNK_SIZE,
    files: manifest.files
  };
}

function readClientUploadTaskRecord(storedTask) {
  const taskDir = path.resolve(storedTask.taskDir);
  const manifestPath = path.join(taskDir, CLIENT_UPLOAD_MANIFEST_FILE);
  const manifest = readJsonFile(manifestPath, null);
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error('上传清单不存在或已损坏');
  }
  const safeRootName = storedTask.safeRootName || manifest.safeRootName || sanitizeClientUploadName(manifest.rootName || 'client-folder');
  return {
    taskId: storedTask.taskId,
    uploadId: storedTask.uploadId,
    rootName: storedTask.rootName || manifest.rootName || '',
    safeRootName,
    taskDir,
    uploadDir: path.join(taskDir, CLIENT_UPLOAD_RAW_DIR),
    overheatInputDir: getClientUploadOverheatInputDir(taskDir),
    outputDir: getClientUploadReviewOutputDir(safeRootName, storedTask.taskId, taskDir),
    adapterArchiveDir: getClientUploadAdapterArchiveDir(safeRootName, storedTask.taskId),
    apiOutputDir: getClientUploadApiOutputDir(safeRootName, storedTask.taskId),
    visDir: getClientUploadVisDir(taskDir, storedTask.taskId),
    manifestPath,
    statusPath: path.join(taskDir, CLIENT_UPLOAD_STATUS_FILE),
    manifestHash: manifest.manifestHash,
    contentFingerprint: storedTask.contentFingerprint || manifest.contentFingerprint || manifest.manifestHash,
    ownerKey: storedTask.ownerKey || manifest.ownerKey || '',
    pipelineVersion: storedTask.pipelineVersion || manifest.pipelineVersion || '',
    chunkSize: manifest.chunkSize || CLIENT_UPLOAD_CHUNK_SIZE,
    files: manifest.files
  };
}

function getClientUploadManifestFile(task, requestedPath) {
  const relativePath = normalizeClientRelativePath(requestedPath);
  const file = task.files.find(item => item.relativePath === relativePath);
  if (!file) {
    throw new Error('文件不在当前上传清单中');
  }
  return file;
}

function getClientUploadVisDir(taskDir, taskId) {
  return path.join(taskDir, `${CLIENT_UPLOAD_VIS_PREFIX}${taskId}`);
}

function getClientUploadOverheatInputDir(taskDir) {
  return path.join(taskDir, CLIENT_UPLOAD_OVERHEAT_INPUT_DIR);
}

function getClientUploadReviewOutputDir(safeRootName, taskId, taskDir = '') {
  const resolvedTaskDir = taskDir
    ? path.resolve(taskDir)
    : path.join(CLIENT_UPLOAD_ROOT, `${sanitizeClientUploadName(safeRootName || 'client-folder')}-${taskId}`);
  return path.join(resolvedTaskDir, CLIENT_UPLOAD_REVIEW_DIR);
}

function getClientUploadAdapterArchiveDir(safeRootName, taskId) {
  return path.join(ADAPTER_OUTPUT_ROOT, `${sanitizeClientUploadName(safeRootName || 'client-folder')}-${taskId}`);
}

function getClientUploadApiOutputDir(safeRootName, taskId) {
  return path.join(OVERHEAT_API_OUTPUT_ROOT, `${sanitizeClientUploadName(safeRootName || 'client-folder')}-${taskId}`);
}

function getClientUploadActiveOptions(task) {
  return {
    taskId: task.taskId,
    rootName: task.rootName,
    safeRootName: task.safeRootName,
    taskDir: task.taskDir,
    uploadDir: task.uploadDir,
    overheatInputDir: task.overheatInputDir,
    outputDir: task.outputDir,
    adapterArchiveDir: task.adapterArchiveDir,
    apiOutputDir: task.apiOutputDir,
    visDir: task.visDir || getClientUploadVisDir(task.taskDir, task.taskId)
  };
}

function sanitizeClientUploadName(name) {
  return String(name || 'client-folder')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'client-folder';
}

function normalizeClientUploadManifest(files) {
  if (!Array.isArray(files)) return [];
  const seen = new Set();
  return files
    .map(file => ({
      relativePath: normalizeClientRelativePath(file?.relativePath || file?.path || file?.name),
      size: Number(file?.size || 0),
      lastModified: Number(file?.lastModified || 0)
    }))
    .filter(file => {
      if (!file.relativePath || !Number.isFinite(file.size) || file.size < 0) return false;
      if (seen.has(file.relativePath)) return false;
      seen.add(file.relativePath);
      return true;
    })
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function createClientUploadManifestHash(files) {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file.relativePath);
    hash.update('\0');
    hash.update(String(file.size));
    hash.update('\0');
    hash.update(String(file.lastModified));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function getClientUploadResumeState(task) {
  const fileStates = task.files.map(file => getClientUploadFileState(task, file));
  const completedCount = fileStates.filter(file => file.completed).length;
  const uploadComplete = completedCount === fileStates.length;
  const runtimeOutput = uploadComplete
    ? ensureClientUploadRuntimeOutput(task)
    : { ready: false, migrated: false };
  const status = readJsonFile(task.statusPath, {});
  const ready = status?.state === 'ready'
    && fs.existsSync(task.outputDir)
    && uploadComplete;
  const reviewReady = uploadComplete && (runtimeOutput.ready || isClientUploadReviewReady(task));

  return {
    state: (ready || reviewReady) ? 'ready' : (uploadComplete ? 'uploaded' : 'uploading'),
    ready: ready || reviewReady,
    uploadComplete,
    completedCount,
    totalCount: fileStates.length,
    migratedFromAdapterOutput: runtimeOutput.migrated || false,
    files: fileStates
  };
}

function getClientUploadFileState(task, file) {
  const relativePath = normalizeClientRelativePath(file.relativePath);
  const finalPath = path.join(task.uploadDir, relativePath);
  const partPath = getClientUploadPartPath(finalPath);

  if (!isPathInside(task.uploadDir, finalPath)) {
    throw new Error('文件路径越界');
  }

  const finalSize = getFileSize(finalPath);
  if (finalSize === file.size) {
    return {
      relativePath,
      size: file.size,
      completed: true,
      uploadedBytes: file.size,
      uploadedChunks: Math.max(1, Math.ceil(file.size / task.chunkSize))
    };
  }

  let uploadedBytes = getFileSize(partPath) || 0;
  if (uploadedBytes > 0 && uploadedBytes < file.size) {
    const safeBytes = Math.floor(uploadedBytes / task.chunkSize) * task.chunkSize;
    if (safeBytes !== uploadedBytes) {
      fs.truncateSync(partPath, safeBytes);
      uploadedBytes = safeBytes;
    }
  }
  if (uploadedBytes > file.size) {
    fs.truncateSync(partPath, file.size);
    uploadedBytes = file.size;
  }

  return {
    relativePath,
    size: file.size,
    completed: false,
    uploadedBytes,
    uploadedChunks: Math.floor(uploadedBytes / task.chunkSize)
  };
}

function prepareClientUploadChunk(targetPath, { chunkIndex, chunkTotal, fileSize, chunkSize }) {
  if (fileSize < 0) {
    throw new Error('缺少文件大小信息');
  }

  const finalSize = getFileSize(targetPath);
  if (finalSize === fileSize) {
    return { skip: true, completed: true };
  }

  const partPath = getClientUploadPartPath(targetPath);
  const partSize = getFileSize(partPath) || 0;
  if (fs.existsSync(partPath) && partSize === fileSize && fileSize >= 0) {
    fs.renameSync(partPath, targetPath);
    return { skip: true, completed: true };
  }

  const { expectedStart, expectedEnd } = getClientUploadChunkBounds({
    chunkIndex,
    chunkTotal,
    fileSize,
    chunkSize
  });

  if (partSize >= expectedEnd && expectedEnd > expectedStart) {
    return { skip: true, completed: false };
  }

  if (partSize > expectedStart) {
    fs.truncateSync(partPath, expectedStart);
  }

  if (partSize < expectedStart) {
    throw new Error(`缺少前置分块：${path.basename(targetPath)} 需要从第 ${Math.floor(partSize / chunkSize) + 1} 块继续`);
  }

  return { skip: false, completed: false };
}

function finalizeClientUploadChunk(targetPath, { chunkIndex, chunkTotal, fileSize, chunkSize }) {
  const partPath = getClientUploadPartPath(targetPath);
  const { expectedEnd } = getClientUploadChunkBounds({
    chunkIndex,
    chunkTotal,
    fileSize,
    chunkSize
  });
  const partSize = getFileSize(partPath);
  if (partSize === null) {
    throw new Error('分块临时文件不存在');
  }
  if (partSize < expectedEnd) {
    throw new Error('分块写入不完整');
  }

  if (chunkIndex === chunkTotal - 1) {
    if (partSize !== fileSize) {
      if (partSize > fileSize) {
        fs.truncateSync(partPath, fileSize);
      } else {
        throw new Error('文件写入不完整');
      }
    }
    fs.renameSync(partPath, targetPath);
    return true;
  }

  return false;
}

function getClientUploadChunkBounds({ chunkIndex, fileSize, chunkSize }) {
  const expectedStart = chunkIndex * chunkSize;
  const expectedEnd = Math.min(fileSize, expectedStart + chunkSize);
  if (expectedStart > fileSize) {
    throw new Error('分块位置超过文件大小');
  }
  return { expectedStart, expectedEnd };
}

function verifyClientUploadComplete(task) {
  const missing = [];
  for (const file of task.files) {
    const finalPath = path.join(task.uploadDir, file.relativePath);
    if (!isPathInside(task.uploadDir, finalPath) || getFileSize(finalPath) !== file.size) {
      missing.push(file.relativePath);
    }
  }

  return {
    complete: missing.length === 0,
    missing,
    totalCount: task.files.length,
    completedCount: task.files.length - missing.length
  };
}

function isClientUploadReviewReady(task) {
  if (!task?.outputDir || !fs.existsSync(task.outputDir)) return false;
  return isReviewReadyDatasetStats(collectDatasetStats(task.outputDir));
}

function ensureClientUploadRuntimeOutput(task) {
  if (!task?.outputDir) return { ready: false, migrated: false };
  if (isClientUploadReviewReady(task)) return { ready: true, migrated: false };

  const archiveDir = task.adapterArchiveDir || getClientUploadAdapterArchiveDir(task.safeRootName, task.taskId);
  if (!archiveDir || path.resolve(archiveDir) === path.resolve(task.outputDir) || !fs.existsSync(archiveDir)) {
    return { ready: false, migrated: false };
  }

  const archiveStats = collectDatasetStats(archiveDir);
  if (!isReviewReadyDatasetStats(archiveStats)) {
    return { ready: false, migrated: false };
  }

  fs.mkdirSync(path.dirname(task.outputDir), { recursive: true });
  ensureDirectorySymlink(archiveDir, task.outputDir);

  const ready = isClientUploadReviewReady(task);
  if (ready) {
    writeClientUploadStatus(task, {
      state: 'ready',
      outputDir: task.outputDir,
      adapterArchiveDir: archiveDir,
      migratedFromAdapterOutput: true,
      migratedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  }

  return { ready, migrated: ready };
}

function linkClientUploadAdapterArchive(task, outputDir) {
  if (!task?.adapterArchiveDir || !outputDir) return;
  const archiveDir = path.resolve(task.adapterArchiveDir);
  const resolvedOutputDir = path.resolve(outputDir);
  if (archiveDir === resolvedOutputDir) return;
  ensureDirectorySymlink(archiveDir, resolvedOutputDir);
}

function markClientUploadReady(task, patch = {}) {
  writeClientUploadStatus(task, {
    state: 'ready',
    outputDir: task.outputDir,
    adapterArchiveDir: task.adapterArchiveDir,
    apiOutputDir: task.apiOutputDir,
    visDir: task.visDir,
    updatedAt: new Date().toISOString(),
    ...patch
  });
  taskStore.updateTask(task.taskId, { state: 'REVIEW_READY', lastError: null });
}

function writeClientUploadStatus(task, patch) {
  const previous = readJsonFile(task.statusPath, {});
  writeJsonFile(task.statusPath, {
    ...previous,
    ...patch
  });
}

function getClientUploadPartPath(targetPath) {
  return `${targetPath}.part`;
}

function getFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (_err) {
    return null;
  }
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return fallback;
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, filePath);
}

function normalizeClientRelativePath(relativePath) {
  const rawPath = String(relativePath || '');
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch (_err) {
    decodedPath = rawPath;
  }
  const normalized = decodedPath.split(/[\\/]+/).filter(Boolean).join('/');
  if (!normalized || normalized.includes('..') || path.isAbsolute(normalized)) {
    throw new Error('无效的文件相对路径');
  }
  return normalized;
}

function parseClientUploadInteger(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(Array.isArray(value) ? value[0] : value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error('无效的上传参数');
  }
  return parsed;
}

function getActiveDataDirPayload() {
  return {
    ok: true,
    dataDir: getBaseDir(),
    dedupDir: getBaseDedupDir(),
    visDir: getVisDir(),
    visBaseDir: getVisBaseDir(),
    activeTask: getActiveTaskContext(),
    exists: fs.existsSync(getBaseDir()),
    defectSummary: getCurrentDefectSummary()
  };
}

function pickFolderWithCommand(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 120000, env }, (error, stdout, stderr) => {
      if (error) {
        const nextError = new Error(String(stderr || error.message || '').trim() || '目录选择已取消');
        nextError.code = error.code;
        reject(nextError);
        return;
      }
      const selectedPath = String(stdout || '').trim();
      if (!selectedPath) {
        reject(new Error('目录选择已取消'));
        return;
      }
      resolve(selectedPath);
    });
  });
}

function getDesktopPickerEnvs() {
  const envs = [process.env];
  const home = process.env.HOME || '';
  const xauthority = path.join(home, '.Xauthority');
  const baseEnv = fs.existsSync(xauthority)
    ? { ...process.env, XAUTHORITY: process.env.XAUTHORITY || xauthority }
    : process.env;

  if (!process.env.DISPLAY && fs.existsSync('/tmp/.X11-unix')) {
    try {
      const displays = fs.readdirSync('/tmp/.X11-unix')
        .filter(name => /^X\d+$/.test(name))
        .map(name => `:${name.slice(1)}`);
      displays.forEach(display => {
        envs.push({ ...baseEnv, DISPLAY: display });
      });
    } catch (_err) {}
  }

  return envs;
}

async function pickFolderFromDesktop() {
  const candidates = [
    { command: 'zenity', args: ['--file-selection', '--directory', '--title=请选择复核文件夹'] },
    { command: 'kdialog', args: ['--getexistingdirectory', getBaseDir()] },
    { command: 'yad', args: ['--file-selection', '--directory', '--title=请选择复核文件夹'] }
  ];

  let lastError = null;
  const envs = getDesktopPickerEnvs();
  for (const env of envs) {
    for (const candidate of candidates) {
      try {
        return await pickFolderWithCommand(candidate.command, candidate.args, env);
      } catch (err) {
        lastError = err;
      }
    }
  }

  const hint = '无法弹出系统目录选择框。请确认后端是在本机桌面终端启动的，并且有 DISPLAY/WAYLAND_DISPLAY 图形会话。';
  throw new Error(lastError?.message ? `${hint} 原因：${lastError.message}` : hint);
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

function trimSlashes(value) {
  return value.replace(/^\/+|\/+$/g, '');
}

function encodeObjectKey(value) {
  return value.split('/').map(encodeURIComponent).join('/');
}

function buildPublicUrl(prefix, filepath) {
  if (!IMAGE_CDN_BASE_URL) return '';
  const objectKey = [getTaskScopedCdnPrefix(prefix), filepath].filter(Boolean).join('/');
  return `${IMAGE_CDN_BASE_URL}/${encodeObjectKey(objectKey)}`;
}

function getTaskScopedCdnPrefix(prefix) {
  const taskId = getActiveTaskContext()?.taskId;
  return taskId ? `${trimSlashes(prefix)}/${taskId}` : trimSlashes(prefix);
}

function shouldUseImageCdn() {
  return Boolean(IMAGE_CDN_BASE_URL && !getActiveTaskContext());
}

function buildLocalUrl(prefix, filepath) {
  const url = `${prefix}/${encodeURIComponent(filepath)}`;
  const taskId = getActiveTaskContext()?.taskId;
  return taskId ? appendQueryParam(url, 'taskId', taskId) : url;
}

function appendVersion(url, fullPath) {
  if (!url || !fs.existsSync(fullPath)) return url;
  const mtimeMs = Math.round(fs.statSync(fullPath).mtimeMs);
  return appendQueryParam(url, 'v', mtimeMs);
}

function appendQueryParam(url, key, value) {
  if (!url) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

function buildImagePayload(name, filepath, isVis = false) {
  const useImageCdn = shouldUseImageCdn();
  const resultVisPath = toResultVisPath(filepath);
  const resultVisFullPath = path.join(getResultVisDir(), resultVisPath);
  const resultVisExists = !isVis && fs.existsSync(resultVisFullPath);
  const resultVisualStatus = getResultVisualRuntime().status;
  const resultVisUploaded = resultVisualStatus?.ok
    && !resultVisualStatus?.running
    && !resultVisualStatus?.result?.uploadError;
  return {
    name,
    path: filepath,
    sourceImageUrl: useImageCdn
      ? buildPublicUrl(isVis ? VIS_CDN_PREFIX : IMAGE_CDN_PREFIX, filepath)
      : buildLocalUrl(isVis ? '/api/vis-image' : '/api/image', filepath),
    imageUrl: resultVisExists
      ? (
          useImageCdn && resultVisUploaded
            ? buildPublicUrl(RESULT_VIS_CDN_PREFIX, resultVisPath)
            : appendVersion(buildLocalUrl('/api/result-vis-image', resultVisPath), resultVisFullPath)
        )
      : (
          useImageCdn
            ? buildPublicUrl(isVis ? VIS_CDN_PREFIX : IMAGE_CDN_PREFIX, filepath)
            : buildLocalUrl(isVis ? '/api/vis-image' : '/api/image', filepath)
        ),
    thumbUrl: resultVisExists
      ? (
          useImageCdn && resultVisUploaded
            ? buildPublicUrl(RESULT_VIS_THUMB_CDN_PREFIX, `${resultVisPath}.webp`)
            : appendVersion(buildLocalUrl('/api/result-vis-thumb', resultVisPath), resultVisFullPath)
        )
      : (
          useImageCdn
            ? buildPublicUrl(isVis ? VIS_THUMB_CDN_PREFIX : THUMB_CDN_PREFIX, `${filepath}.webp`)
            : buildLocalUrl(isVis ? '/api/vis-thumb' : '/api/thumb', filepath)
        ),
    isImage: true
  };
}

function buildImageListPayload(name, filepath, isVis = false, status = null) {
  return {
    name,
    path: filepath,
    isImage: true,
    isVis,
    deferImageLoad: true,
    status: status || (hasAbnormalOverheatingResult(getBaseDir(), getReviewFolderName(filepath), getImageBaseName(filepath))
      ? '异常'
      : '正常')
  };
}

function toResultVisPath(filepath) {
  const parsed = path.posix.parse(filepath.split(path.sep).join('/'));
  return path.posix.join(parsed.dir, `${parsed.name}_result_vis.jpg`);
}

function hasResultVisualization(filePath) {
  return fs.existsSync(path.join(getResultVisDir(), toResultVisPath(filePath)));
}

function getDisplayImageInfo(filePath) {
  const resultVisPath = toResultVisPath(filePath);
  const resultVisFullPath = path.join(getResultVisDir(), resultVisPath);
  if (fs.existsSync(resultVisFullPath)) {
    return {
      path: resultVisPath,
      fullPath: resultVisFullPath,
      url: appendVersion(buildLocalUrl('/api/result-vis-image', resultVisPath), resultVisFullPath),
      dimensions: getImageDimensions(resultVisFullPath),
      generated: true
    };
  }

  return null;
}

function buildDisplayImageUrl(filePath, includeNormal = true) {
  const url = buildLocalUrl('/api/display-image', filePath);
  return includeNormal ? appendQueryParam(url, 'includeNormal', '1') : url;
}

function isDisplayImageCurrent(filePath, displayInfo) {
  if (!displayInfo?.fullPath || !fs.existsSync(displayInfo.fullPath)) return false;

  const fullPath = path.join(getBaseDir(), filePath);
  const folderName = getReviewFolderName(filePath);
  const baseName = getImageBaseName(filePath);
  const reviewJson = findReviewJson(getBaseDir(), folderName, baseName);
  const npyPath = getDataPath(getBaseDir(), folderName, `${baseName}.npy`);
  if (!fs.existsSync(fullPath) || !reviewJson || !fs.existsSync(npyPath)) return false;

  const outputStat = fs.statSync(displayInfo.fullPath);
  const sourceStat = fs.statSync(fullPath);
  const jsonStat = fs.statSync(reviewJson.fullPath);
  const npyStat = fs.statSync(npyPath);
  const generatorMtime = fs.existsSync(RESULT_VIS_GENERATOR_SCRIPT)
    ? fs.statSync(RESULT_VIS_GENERATOR_SCRIPT).mtimeMs
    : 0;
  return outputStat.mtimeMs >= Math.max(sourceStat.mtimeMs, jsonStat.mtimeMs, npyStat.mtimeMs, generatorMtime);
}

async function ensureDisplayImage(filePath, includeNormal = true) {
  const fullPath = path.join(getBaseDir(), filePath);
  if (!isPathInside(getBaseDir(), fullPath) || !fs.existsSync(fullPath)) {
    throw new Error('Display source image not found');
  }

  const folderName = getReviewFolderName(filePath);
  const baseName = getImageBaseName(filePath);
  if (!hasReviewRequiredFiles(getBaseDir(), folderName, baseName)) {
    throw new Error('Display source files are incomplete');
  }

  const existingDisplayInfo = getDisplayImageInfo(filePath);
  if (isDisplayImageCurrent(filePath, existingDisplayInfo)) {
    return existingDisplayInfo.fullPath;
  }

  await prepareResultVisualizations({
    dataDir: getBaseDir(),
    outputDir: getResultVisDir(),
    upload: false,
    imagePath: filePath,
    includeNormal,
    maxEdge: RESULT_VIS_MAX_EDGE,
    skipSignature: true
  });

  const displayInfo = getDisplayImageInfo(filePath);
  if (!displayInfo?.fullPath || !fs.existsSync(displayInfo.fullPath)) {
    throw new Error('Display image was not generated');
  }

  return displayInfo.fullPath;
}

function buildReviewSourcePayload(name, filepath) {
  return {
    name,
    path: filepath,
    imageUrl: buildLocalUrl('/api/image', filepath),
    thumbUrl: buildLocalUrl('/api/thumb', filepath),
    isImage: true
  };
}

function buildVisImagePayload(name, filepath) {
  return {
    name,
    path: filepath,
    imageUrl: buildLocalUrl('/api/vis-image', filepath),
    thumbUrl: buildLocalUrl('/api/vis-thumb', filepath),
    isImage: true,
    isVis: true
  };
}

function getImageFiles(dir) {
  if (!fs.existsSync(dir)) return [];

  const result = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...getImageFiles(fullPath));
    } else if (/\.(jpe?g|png)$/i.test(entry.name)) {
      result.push(fullPath);
    }
  }

  return result;
}

function getVisStatus() {
  const files = getImageFiles(getVisDir());
  const latestMtimeMs = files.reduce((latest, filePath) => {
    const stat = fs.statSync(filePath);
    return Math.max(latest, stat.mtimeMs);
  }, 0);

  return {
    exists: fs.existsSync(getVisDir()),
    count: files.length,
    latestMtimeMs
  };
}

function getDataPath(baseDir, folderName, fileName) {
  return folderName === '.'
    ? path.join(baseDir, fileName)
    : path.join(baseDir, folderName, fileName);
}

function getRelativeDataPath(folderName, fileName) {
  return folderName === '.' ? fileName : `${folderName}/${fileName}`;
}

function getReviewFolderName(filePath) {
  const parts = filePath.split('/');
  return parts.length > 1 ? parts[0] : '.';
}

function normalizeRelativeFilePath(filePath) {
  return String(filePath || '').split(path.sep).join('/').replace(/^\/+/, '');
}

function getImageFolderName(filePath) {
  const normalized = normalizeRelativeFilePath(filePath);
  const dirName = path.posix.dirname(normalized);
  return dirName && dirName !== '.' ? dirName : '.';
}

function getImageBaseName(filePath) {
  return path.basename(filePath).replace(/\.(jpe?g|png)$/i, '');
}

function getReviewJsonCandidates(baseDir, folderName, baseName) {
  return [
    `${baseName}_overheating.json`,
    `${baseName}.json`
  ].map(fileName => ({
    fileName,
    fullPath: getDataPath(baseDir, folderName, fileName),
    relativePath: getRelativeDataPath(folderName, fileName)
  }));
}

function findReviewJson(baseDir, folderName, baseName) {
  return getReviewJsonCandidates(baseDir, folderName, baseName)
    .find(candidate => fs.existsSync(candidate.fullPath)) || null;
}

const NORMAL_RESULT_VALUES = new Set(['', '正常', '正常设备', 'nan', 'None', 'null', '无字段', '未找到设备']);

function isAbnormalResultValue(value) {
  const result = String(value ?? '').trim();
  return !NORMAL_RESULT_VALUES.has(result);
}

function getMetricValue(value) {
  if (value && typeof value === 'object' && 'value' in value) return value.value;
  return value ?? null;
}

function getMetricCoordinateText(value) {
  const coordinates = value && typeof value === 'object' ? value.coordinates : null;
  if (!Array.isArray(coordinates) || !coordinates.length) return '';
  const point = coordinates[0];
  return Array.isArray(point) ? `(${point.join(', ')})` : String(point);
}

function hasValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

function formatTempText(value) {
  const metric = getMetricValue(value);
  if (!hasValue(metric)) return '';
  const num = Number(metric);
  return Number.isFinite(num) ? `${num.toFixed(1)} ℃` : '';
}

function formatNumberText(value, digits = 2) {
  const metric = getMetricValue(value);
  if (!hasValue(metric)) return '';
  const num = Number(metric);
  return Number.isFinite(num) ? num.toFixed(digits) : '';
}

function formatDateText(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function formatFileSize(size) {
  if (!Number.isFinite(size)) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function addDetail(details, label, value, group = '基本') {
  if (!hasValue(value)) return;
  details.push({
    group,
    label,
    value: String(value)
  });
}

function getReviewImageFullPath(baseDir, folderName, imageName) {
  const fullPath = getDataPath(baseDir, folderName, imageName);
  return fs.existsSync(fullPath) ? fullPath : null;
}

function findImageNameForBase(baseDir, folderName, baseName) {
  for (const ext of ['.jpg', '.JPG', '.jpeg', '.JPEG', '.png', '.PNG']) {
    const fileName = `${baseName}${ext}`;
    if (fs.existsSync(getDataPath(baseDir, folderName, fileName))) return fileName;
  }
  return `${baseName}.jpg`;
}

function getImageDimensions(fullPath) {
  try {
    const buffer = fs.readFileSync(fullPath);
    if (buffer.length >= 24 && buffer.toString('ascii', 1, 4) === 'PNG') {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20)
      };
    }

    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      const sizeMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
      while (offset < buffer.length - 9) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }

        const marker = buffer[offset + 1];
        if (marker === 0xda || marker === 0xd9) break;
        const length = buffer.readUInt16BE(offset + 2);
        if (sizeMarkers.has(marker)) {
          return {
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7)
          };
        }
        offset += 2 + length;
      }
    }
  } catch (err) {
    return null;
  }

  return null;
}

function findFirstMetadataValue(data, keys) {
  const sources = [
    data,
    data?.image_info,
    data?.photo_info,
    data?.infrared_info,
    data?.metadata,
    data?.meta,
    data?.exif
  ].filter(source => source && typeof source === 'object' && !Array.isArray(source));

  for (const source of sources) {
    for (const key of keys) {
      if (hasValue(source[key])) return source[key];
    }
  }
  return '';
}

function buildReviewShape(shape, index, imageName) {
  const result = String(shape.overheating_result ?? '').trim();
  const label = String(shape.label ?? shape.component_type ?? '').trim();
  const defectLevel = String(shape.defect_level ?? '').trim();
  const defectType = String(shape.defect_type ?? shape.defect_kind ?? '').trim();
  const deltaLevel = String(shape.delta_level ?? '').trim();
  const maxTemp = getMetricValue(shape.max_temp);
  const avgTemp = getMetricValue(shape.avg_temp);
  const maxDiff = getMetricValue(shape.max_diff);
  const number = shape.number ?? '';
  const newNumber = shape.new_number ?? '';
  const objectId = shape.object_id ?? shape.number ?? shape.new_number ?? '';
  const description = String(
    shape.defect_description ??
    shape.description ??
    shape.defect_appearance ??
    ''
  ).trim();

  return {
    id: index,
    sequence: index + 1,
    imageName,
    object_id: objectId,
    number,
    new_number: newNumber,
    label,
    points: shape.points || shape.boundary_point || [],
    overheating_result: result,
    delta_level: deltaLevel,
    defect_level: defectLevel,
    defect_type: defectType,
    defect_description: description,
    max_temp: maxTemp,
    max_temp_point: getMetricCoordinateText(shape.max_temp),
    avg_temp: avgTemp,
    min_temp: getMetricValue(shape.min_temp),
    max_diff: maxDiff,
    score: shape.score ?? null,
    isDefect: isAbnormalResultValue(result)
  };
}

function buildDefectDetail(shape) {
  const fields = [];
  addDetail(fields, '序号', shape.sequence);
  addDetail(fields, '图片名称', shape.imageName);
  addDetail(fields, '缺陷部件', shape.label);
  addDetail(fields, '部件编号', shape.object_id);
  addDetail(fields, '识别结果', shape.overheating_result);
  addDistinctDetail(fields, '缺陷类型', shape.defect_type, [shape.overheating_result]);
  addDistinctDetail(fields, '缺陷等级', shape.defect_level, [shape.overheating_result, shape.defect_type]);
  addDistinctDetail(fields, '温差判定等级', shape.delta_level, [
    shape.overheating_result,
    shape.defect_type,
    shape.defect_level
  ]);
  addDetail(fields, '最高温', formatTempText(shape.max_temp));
  addDetail(fields, '最高温坐标', shape.max_temp_point);
  addDetail(fields, '平均温', formatTempText(shape.avg_temp));
  addDetail(fields, '温差', formatTempText(shape.max_diff));
  addDetail(fields, '置信度', formatNumberText(shape.score, 4));
  addDetail(fields, '缺陷描述', shape.defect_description);

  return {
    id: `${shape.imageName}-${shape.id}`,
    shapeId: shape.id,
    imagePath: shape.imagePath || '',
    imageName: shape.imageName,
    label: shape.label,
    result: shape.overheating_result,
    defectLevel: shape.defect_level,
    defectType: shape.defect_type,
    deltaLevel: shape.delta_level,
    description: shape.defect_description,
    fields
  };
}

function addDistinctDetail(fields, label, value, existingValues = []) {
  const normalized = String(value ?? '').trim();
  if (!normalized) return;
  const duplicate = existingValues.some(item => String(item ?? '').trim() === normalized);
  if (!duplicate) addDetail(fields, label, normalized);
}

function getReviewJsonFilesInFolder(baseDir, folderName) {
  const folderPath = folderName === '.' ? baseDir : path.join(baseDir, folderName);
  if (!fs.existsSync(folderPath)) return [];

  const preferred = new Map();
  for (const fileName of fs.readdirSync(folderPath)) {
    if (!/\.json$/i.test(fileName)) continue;
    const rawBaseName = path.basename(fileName, path.extname(fileName));
    const baseName = rawBaseName.replace(/_overheating$/i, '');
    const existing = preferred.get(baseName);
    if (!existing || /_overheating$/i.test(rawBaseName)) {
      preferred.set(baseName, {
        baseName,
        fileName,
        fullPath: path.join(folderPath, fileName)
      });
    }
  }

  return Array.from(preferred.values())
    .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
}

function getFolderDefectsCacheKey(baseDir, folderName) {
  return getReviewJsonFilesInFolder(baseDir, folderName)
    .map(jsonFile => {
      const stat = fs.statSync(jsonFile.fullPath);
      return `${jsonFile.fileName}:${stat.size}:${Math.round(stat.mtimeMs)}`;
    })
    .join('|');
}

function clearReviewDefectCaches(baseDir = null, folderName = null) {
  if (!baseDir) {
    folderDefectsCache.clear();
    allDefectsCache.clear();
    folderListCache.clear();
    reviewImageIndexCache = null;
    try {
      fs.rmSync(REVIEW_INDEX_CACHE_PATH, { force: true });
    } catch (_err) {}
    return;
  }

  allDefectsCache.delete(baseDir);
  if (baseDir === getBaseDir()) {
    folderListCache.clear();
    reviewImageIndexCache = null;
    try {
      fs.rmSync(REVIEW_INDEX_CACHE_PATH, { force: true });
    } catch (_err) {}
  }
  if (!folderName) {
    for (const key of folderDefectsCache.keys()) {
      if (key.startsWith(`${baseDir}::`)) folderDefectsCache.delete(key);
    }
    return;
  }

  folderDefectsCache.delete(`${baseDir}::${folderName}`);
}

function buildFolderDefects(baseDir, folderName) {
  const defects = [];
  for (const jsonFile of getReviewJsonFilesInFolder(baseDir, folderName)) {
    try {
      const data = JSON.parse(fs.readFileSync(jsonFile.fullPath, 'utf8'));
      const imageName = data.image_name || findImageNameForBase(baseDir, folderName, jsonFile.baseName);
      const imagePath = getRelativeDataPath(folderName, imageName);
      const shapes = getReviewObjects(data)
        .map((shape, index) => ({
          ...buildReviewShape(shape, index, imageName),
          imagePath
        }))
        .filter(shape => shape.isDefect);
      defects.push(...shapes.map(shape => buildDefectDetail(shape)));
    } catch (err) {
      console.error(`Failed to read folder defect json ${jsonFile.fullPath}:`, err.message);
    }
  }

  return defects.map((defect, index) => ({
    ...defect,
    index: index + 1
  }));
}

function getFolderDefects(baseDir, folderName) {
  const cacheKey = getFolderDefectsCacheKey(baseDir, folderName);
  const mapKey = `${baseDir}::${folderName}`;
  const cache = folderDefectsCache.get(mapKey);
  if (cache?.key === cacheKey) return cache.defects;

  const defects = buildFolderDefects(baseDir, folderName);
  folderDefectsCache.set(mapKey, { key: cacheKey, defects });
  return defects;
}

function getAllReviewFolderNames(baseDir) {
  if (!fs.existsSync(baseDir)) return ['.'];

  const folderNames = ['.'];
  for (const item of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    if (item.name === 'vis' || item.name.startsWith('设备编号')) continue;
    folderNames.push(item.name);
  }

  return folderNames;
}

function getAllDefectsCacheKey(baseDir) {
  const parts = [];
  for (const folderName of getAllReviewFolderNames(baseDir)) {
    const folderPath = folderName === '.' ? baseDir : path.join(baseDir, folderName);
    if (!fs.existsSync(folderPath)) continue;
    const stat = fs.statSync(folderPath);
    const jsonCount = fs.readdirSync(folderPath).filter(fileName => /\.json$/i.test(fileName)).length;
    parts.push(`${folderName}:${Math.round(stat.mtimeMs)}:${jsonCount}`);
  }
  return parts.join('|');
}

function getAllDefects(baseDir) {
  const cacheKey = getAllDefectsCacheKey(baseDir);
  const cache = allDefectsCache.get(baseDir);
  if (cache?.key === cacheKey) return cache.defects;

  const defects = getAllReviewFolderNames(baseDir)
    .flatMap(folderName => getFolderDefects(baseDir, folderName))
    .map((defect, index) => ({
      ...defect,
      index: index + 1
    }));
  allDefectsCache.set(baseDir, { key: cacheKey, defects });
  return defects;
}

function isAcceptedOverheatReview(value) {
  const normalized = String(value || '').trim();
  return normalized === '正确' || normalized === '完全正确';
}

function getCurrentDefectSummary() {
  const index = getReviewImageIndex();
  const reviewItems = buildReviewStatusItems();
  const defectImagePaths = new Set(
    reviewItems
      .map(item => item.imagePath)
      .filter(Boolean)
  );
  const defectCount = reviewItems.length;
  const activeTaskId = getActiveTaskContext()?.taskId || '';
  const dedupCompletion = activeTaskId
    ? getDedupCompletion(getClientUploadTask(activeTaskId))
    : { completed: false };
  const overheatReviewProgress = getReviewProgress();
  const dedupReviewProgress = getDedupReviewProgress();
  const overheatReviewComplete = overheatReviewProgress.total > 0
    && overheatReviewProgress.unreviewed === 0;
  const dedupReviewRequired = defectCount > 1;
  const dedupReviewComplete = !dedupReviewRequired || (
    dedupCompletion.completed && dedupReviewProgress.unreviewed === 0
  );
  const reportDefectCount = reviewItems.filter(item =>
    item.reviewed && isAcceptedOverheatReview(item.humanReview)
  ).length;
  const reportBlockedReasons = [];

  if (defectCount <= 0) {
    reportBlockedReasons.push(REPORT_NO_OVERHEAT_MESSAGE);
  } else if (!overheatReviewComplete) {
    reportBlockedReasons.push(
      `过热复核尚未完成：已复核 ${overheatReviewProgress.reviewed} / ${overheatReviewProgress.total}`
    );
  }

  if (dedupReviewRequired && !dedupCompletion.completed) {
    reportBlockedReasons.push('图像去重尚未完成，请先完成图像去重和去重复核');
  } else if (!dedupReviewComplete) {
    reportBlockedReasons.push(
      `去重复核尚未完成：已复核 ${dedupReviewProgress.reviewed} / ${dedupReviewProgress.total}`
    );
  }

  if (overheatReviewComplete && reportDefectCount <= 0) {
    reportBlockedReasons.push('人工复核后没有需要导出的过热缺陷');
  }

  let dedupBlockedReason = '';
  if (dedupCompletion.completed) {
    dedupBlockedReason = '当前任务已经完成图像去重';
  } else if (defectCount === 0) {
    dedupBlockedReason = DEDUP_NO_DEFECT_MESSAGE;
  } else if (defectCount === 1) {
    dedupBlockedReason = DEDUP_ONE_DEFECT_MESSAGE;
  }

  return {
    ok: true,
    dataDir: getBaseDir(),
    taskId: getActiveTaskContext()?.taskId || '',
    defectCount,
    overheatCount: defectCount,
    defectImageCount: defectImagePaths.size,
    reviewImageCount: index.images.filter(image => image.hasRequiredFiles).length,
    canDedup: defectCount > 1 && !dedupCompletion.completed,
    dedupCompleted: dedupCompletion.completed,
    dedupCompletion,
    overheatReviewProgress,
    dedupReviewProgress,
    overheatReviewComplete,
    dedupReviewRequired,
    dedupReviewComplete,
    reportDefectCount,
    reportBlockedReasons,
    reportBlockedMessage: reportBlockedReasons.join('\n'),
    canExportReport: reportBlockedReasons.length === 0,
    dedupBlockedReason,
    dedupEmptyMessage: dedupCompletion.completed
      ? '当前任务已完成图像去重'
      : (defectCount > 1 ? '请对缺陷部件进行去重' : '暂无需要去重的部件')
  };
}

function getDedupCompletion(task) {
  const statusPath = path.join(task.taskDir, CLIENT_DEDUP_STATUS_FILE);
  const marker = readJsonFile(statusPath, null);
  const successfulJob = taskStore.getLatestSuccessfulJob(task.taskId, 'dedup');
  const completed = marker?.state === 'completed' || Boolean(successfulJob);
  return {
    completed,
    jobId: marker?.jobId || successfulJob?.jobId || '',
    completedAt: marker?.completedAt || successfulJob?.finishedAt || '',
    deviceIndex: marker?.deviceIndex ?? successfulJob?.assignedDevice ?? null,
    visDir: task.visDir,
    visImageCount: getImageFiles(task.visDir).length
  };
}

function buildPhotoDetails({ data, sourceImageName, sourceFullPath, temperatureStats }) {
  const details = [];
  addDetail(details, '图片名称', sourceImageName, '图像信息');

  const dimensions = sourceFullPath ? getImageDimensions(sourceFullPath) : null;
  if (dimensions) addDetail(details, '图像分辨率', `${dimensions.width} × ${dimensions.height}`, '图像信息');

  if (sourceFullPath && fs.existsSync(sourceFullPath)) {
    const stat = fs.statSync(sourceFullPath);
    addDetail(details, '文件大小', formatFileSize(stat.size), '图像信息');
    addDetail(details, '修改日期', formatDateText(stat.mtime), '图像信息');
  }

  if (temperatureStats) {
    addDetail(details, '温度矩阵分辨率', `${temperatureStats.width} × ${temperatureStats.height}`, '温度信息');
    addDetail(details, '全局最高温', formatTempText(temperatureStats.maxTemp), '温度信息');
    addDetail(details, '最高温坐标', `(${temperatureStats.maxX}, ${temperatureStats.maxY})`, '温度信息');
    addDetail(details, '全局最低温', formatTempText(temperatureStats.minTemp), '温度信息');
    addDetail(details, '最低温坐标', `(${temperatureStats.minX}, ${temperatureStats.minY})`, '温度信息');
  }

  addDetail(details, '温度单位', findFirstMetadataValue(data, ['温度单位', 'temperature_unit', 'temp_unit']), '环境信息');
  addDetail(details, '产品型号', findFirstMetadataValue(data, ['产品型号', 'camera_model', 'product_model', 'model']), '图像信息');
  addDetail(details, '创建日期', findFirstMetadataValue(data, ['创建日期', 'create_time', 'created_at', 'datetime']), '图像信息');
  addDetail(details, '区域编号', findFirstMetadataValue(data, ['区域编号', 'area_id', 'region_id']), '环境信息');
  addDetail(details, '反射温度', findFirstMetadataValue(data, ['反射温度', 'reflected_temperature', 'reflect_temp']), '环境信息');
  addDetail(details, '发射率', findFirstMetadataValue(data, ['发射率', 'emissivity']), '环境信息');
  addDetail(details, '距离', findFirstMetadataValue(data, ['距离', 'distance']), '环境信息');
  addDetail(details, '空气湿度', findFirstMetadataValue(data, ['空气湿度', 'humidity']), '环境信息');

  return details;
}

function hasAbnormalOverheatingResult(baseDir, folderName, baseName) {
  const reviewJson = findReviewJson(baseDir, folderName, baseName);
  if (!reviewJson) return false;

  try {
    const data = JSON.parse(fs.readFileSync(reviewJson.fullPath, 'utf8'));
    return getReviewObjects(data).some(shape => isAbnormalResultValue(shape?.overheating_result));
  } catch (err) {
    console.error(`Failed to read overheating json ${reviewJson.fullPath}:`, err.message);
    return false;
  }
}

function hasReviewRequiredFiles(baseDir, folderName, baseName) {
  const npyPath = getDataPath(baseDir, folderName, `${baseName}.npy`);
  return Boolean(findReviewJson(baseDir, folderName, baseName)) && fs.existsSync(npyPath);
}

function shouldShowVisImage(filePath) {
  return getDedupReviewRows(filePath).length > 0;
}

function buildAbnormalDedupVisKeySet(folderName) {
  const excelPath = getDedupReviewExcelPath(folderName);
  const rows = readDedupReviewWorkbookRows(excelPath);
  const keys = new Set();

  rows.forEach(row => {
    const key = getDedupReviewMatchKey(row);
    if (key && isAbnormalDedupReviewRow(row)) {
      keys.add(key);
    }
  });

  return keys;
}

function filterVisFilesWithAbnormalRows(files) {
  const keySetByFolder = new Map();

  return files.filter(filePath => {
    const folderName = getImageFolderName(filePath);
    const visKey = getImageBaseName(filePath);
    if (!keySetByFolder.has(folderName)) {
      keySetByFolder.set(folderName, buildAbnormalDedupVisKeySet(folderName));
    }

    return keySetByFolder.get(folderName).has(visKey);
  });
}

function shouldShowResultImage(filePath) {
  const folderName = getReviewFolderName(filePath);
  const baseName = getImageBaseName(filePath);
  if (!hasReviewRequiredFiles(getBaseDir(), folderName, baseName)) return false;
  return hasAbnormalOverheatingResult(getBaseDir(), folderName, baseName);
}

function shouldShowReviewImage(filePath, mode = 'defect') {
  const folderName = getReviewFolderName(filePath);
  const baseName = getImageBaseName(filePath);
  if (!hasReviewRequiredFiles(getBaseDir(), folderName, baseName)) return false;
  if (mode === 'all') return true;
  return shouldShowResultImage(filePath);
}

function getReviewIndexSignature() {
  if (!fs.existsSync(getBaseDir())) return `base:${getBaseDir()}:missing`;
  const entries = fs.readdirSync(getBaseDir(), { withFileTypes: true });
  const parts = [`schema:${REVIEW_IMAGE_INDEX_SCHEMA_VERSION}`, `base:${getBaseDir()}`];
  const pushDirState = (name, fullPath) => {
    const stat = fs.statSync(fullPath);
    parts.push(`${name}:${Math.round(stat.mtimeMs)}:${stat.size}`);
  };

  pushDirState('.', getBaseDir());
  for (const item of entries) {
    if (!item.isDirectory()) continue;
    if (item.name === 'vis' || item.name.startsWith('设备编号')) continue;
    pushDirState(item.name, path.join(getBaseDir(), item.name));
  }

  return parts.join('|');
}

function readReviewIndexFromDisk(signature) {
  if (!fs.existsSync(REVIEW_INDEX_CACHE_PATH)) return null;
  try {
    const index = JSON.parse(fs.readFileSync(REVIEW_INDEX_CACHE_PATH, 'utf8'));
    if (
      index?.schemaVersion !== REVIEW_IMAGE_INDEX_SCHEMA_VERSION ||
      index?.signature !== signature ||
      index?.baseDir !== getBaseDir() ||
      !Array.isArray(index?.images)
    ) {
      return null;
    }
    return index;
  } catch (_err) {
    return null;
  }
}

function writeReviewIndexToDisk(index) {
  try {
    fs.mkdirSync(path.dirname(REVIEW_INDEX_CACHE_PATH), { recursive: true });
    fs.writeFileSync(REVIEW_INDEX_CACHE_PATH, `${JSON.stringify(index)}\n`);
  } catch (err) {
    console.error(`Failed to write review image index cache: ${err.message}`);
  }
}

function createEmptyReviewStatusStore() {
  return {
    baseDir: getBaseDir(),
    taskId: getActiveTaskContext()?.taskId || '',
    version: 2,
    updatedAt: new Date().toISOString(),
    items: {}
  };
}

function getReviewStatusPath() {
  return path.join(getBaseDir(), REVIEW_STATUS_FILE);
}

function readReviewStatusStore() {
  const statusPath = getReviewStatusPath();
  if (!fs.existsSync(statusPath)) {
    const legacyStore = readLegacyReviewStatusStore();
    if (legacyStore) {
      const migrated = normalizeReviewStatusStore(legacyStore);
      writeReviewStatusStore(migrated);
      return migrated;
    }
    return createEmptyReviewStatusStore();
  }

  try {
    const store = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    if (!store?.items || typeof store.items !== 'object') {
      return createEmptyReviewStatusStore();
    }
    return normalizeReviewStatusStore(store);
  } catch (err) {
    console.error(`Failed to read review status store ${statusPath}: ${err.message}`);
    return createEmptyReviewStatusStore();
  }
}

function writeReviewStatusStore(store) {
  const statusPath = getReviewStatusPath();
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  store.baseDir = getBaseDir();
  store.taskId = getActiveTaskContext()?.taskId || store.taskId || '';
  store.version = 2;
  store.updatedAt = new Date().toISOString();
  fs.writeFileSync(statusPath, `${JSON.stringify(store, null, 2)}\n`);
}

function readLegacyReviewStatusStore() {
  if (!fs.existsSync(LEGACY_REVIEW_STATUS_PATH)) return null;
  try {
    const store = JSON.parse(fs.readFileSync(LEGACY_REVIEW_STATUS_PATH, 'utf8'));
    if (store?.baseDir !== getBaseDir() || !store.items || typeof store.items !== 'object') {
      return null;
    }
    return {
      ...store,
      migratedFrom: path.relative(__dirname, LEGACY_REVIEW_STATUS_PATH),
      migratedAt: new Date().toISOString()
    };
  } catch (err) {
    console.error(`Failed to read legacy review status store: ${err.message}`);
    return null;
  }
}

function normalizeReviewStatusStore(store) {
  return {
    ...createEmptyReviewStatusStore(),
    ...store,
    baseDir: getBaseDir(),
    taskId: getActiveTaskContext()?.taskId || store.taskId || '',
    version: 2,
    items: store.items || {}
  };
}

function normalizeReviewShapeId(shapeId) {
  const value = shapeId && typeof shapeId === 'object' ? shapeId.value : shapeId;
  return String(value ?? '').trim();
}

function getReviewStatusKey(imagePath, shapeId) {
  return `${String(imagePath || '').trim()}::${normalizeReviewShapeId(shapeId)}`;
}

function getReviewShapeStatus(imagePath, shapeId, store = readReviewStatusStore()) {
  const item = store.items[getReviewStatusKey(imagePath, shapeId)];
  return {
    reviewed: Boolean(item?.reviewed),
    humanReview: item?.humanReview || '',
    reviewedAt: item?.reviewedAt || ''
  };
}

function normalizeReviewStatusRow(row) {
  const imagePath = String(row?.image_name || row?.imagePath || row?.sourcePath || '').trim();
  const shapeId = normalizeReviewShapeId(row?.shape_id ?? row?.shapeId ?? row?.object_id);
  if (!imagePath || shapeId === '') return null;

  return {
    imagePath,
    shapeId,
    label: String(row?.label || '').trim(),
    algoResult: String(row?.algo_result || row?.algoResult || '').trim(),
    humanReview: String(row?.human_review || row?.humanReview || '正确').trim()
  };
}

function applyReviewStatusRows(rows) {
  const store = readReviewStatusStore();
  let saved = 0;
  const reviewedAt = new Date().toISOString();

  for (const row of rows || []) {
    const normalized = normalizeReviewStatusRow(row);
    if (!normalized) continue;
    const key = getReviewStatusKey(normalized.imagePath, normalized.shapeId);
    store.items[key] = {
      ...store.items[key],
      ...normalized,
      reviewed: true,
      reviewedAt
    };
    saved += 1;
  }

  if (saved > 0) writeReviewStatusStore(store);
  return { saved, store };
}

function buildReviewStatusItems() {
  const store = readReviewStatusStore();
  const items = [];
  const images = getReviewImageIndex().images
    .filter(image => image.hasRequiredFiles && image.isDefect);

  for (const image of images) {
    const imageName = image.reviewImageName || image.name || path.basename(image.path);
    const defectShapes = Array.isArray(image.defectShapes) ? image.defectShapes : [];

    defectShapes.forEach((shape, index) => {
      const status = getReviewShapeStatus(image.path, shape.id, store);
      items.push({
        imagePath: image.path,
        imageName,
        folderName: image.folderName,
        shapeId: shape.id,
        sequence: shape.sequence || index + 1,
        label: shape.label,
        objectId: shape.objectId,
        reviewed: status.reviewed,
        humanReview: status.humanReview,
        reviewedAt: status.reviewedAt
      });
    });
  }

  return items;
}

function findReviewProgressAfterIndex(items, afterImagePath, afterShapeId) {
  if (!afterImagePath) return -1;
  const normalizedImagePath = String(afterImagePath);
  const normalizedShapeId = normalizeReviewShapeId(afterShapeId);

  if (normalizedShapeId !== '') {
    return items.findIndex(item =>
      item.imagePath === normalizedImagePath &&
      normalizeReviewShapeId(item.shapeId) === normalizedShapeId
    );
  }

  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].imagePath === normalizedImagePath) return index;
  }

  return -1;
}

function getReviewProgress(options = {}) {
  const items = buildReviewStatusItems();
  const reviewed = items.filter(item => item.reviewed).length;
  const afterIndex = findReviewProgressAfterIndex(items, options.afterImagePath, options.afterShapeId);
  const nextUnreviewed = items.slice(afterIndex + 1).find(item => !item.reviewed) || null;
  const firstUnreviewed = items.find(item => !item.reviewed) || null;

  return {
    total: items.length,
    reviewed,
    unreviewed: Math.max(items.length - reviewed, 0),
    firstUnreviewed,
    nextUnreviewed,
    statusPath: path.relative(getBaseDir(), getReviewStatusPath())
  };
}

function buildReviewImageIndex(signature) {
  const images = [];
  if (!fs.existsSync(getBaseDir())) {
    return { baseDir: getBaseDir(), signature, images, createdAt: new Date().toISOString() };
  }

  const items = fs.readdirSync(getBaseDir(), { withFileTypes: true });
  const scanFolder = (folderName, folderPath) => {
    const fileNames = fs.readdirSync(folderPath)
      .filter(fileName => /\.(jpe?g|png)$/i.test(fileName))
      .filter(fileName => !fileName.includes('_overheating_to_'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    for (const fileName of fileNames) {
      const baseName = getImageBaseName(fileName);
      const filePath = getRelativeDataPath(folderName, fileName);
      const reviewJson = findReviewJson(getBaseDir(), folderName, baseName);
      const npyPath = getDataPath(getBaseDir(), folderName, `${baseName}.npy`);
      let isDefect = false;
      let reviewImageName = fileName;
      let defectShapes = [];

      if (reviewJson && fs.existsSync(npyPath)) {
        try {
          const data = JSON.parse(fs.readFileSync(reviewJson.fullPath, 'utf8'));
          reviewImageName = data.image_name || fileName;
          defectShapes = getReviewObjects(data)
            .map((shape, index) => buildReviewShape(shape, index, reviewImageName))
            .filter(shape => shape.isDefect)
            .map(shape => ({
              id: shape.id,
              sequence: shape.sequence,
              label: shape.label,
              objectId: shape.object_id
            }));
          isDefect = defectShapes.length > 0;
        } catch (err) {
          console.error(`Failed to index review json ${reviewJson.fullPath}:`, err.message);
        }
      }

      images.push({
        folderName,
        folderPath: folderName,
        name: fileName,
        path: filePath,
        reviewImageName,
        hasRequiredFiles: Boolean(reviewJson && fs.existsSync(npyPath)),
        isDefect,
        defectShapes,
        status: isDefect ? '异常' : '正常'
      });
    }
  };

  scanFolder('.', getBaseDir());
  for (const item of items) {
    if (!item.isDirectory()) continue;
    if (item.name === 'vis' || item.name.startsWith('设备编号')) continue;
    scanFolder(item.name, path.join(getBaseDir(), item.name));
  }

  return {
    baseDir: getBaseDir(),
    schemaVersion: REVIEW_IMAGE_INDEX_SCHEMA_VERSION,
    signature,
    images,
    createdAt: new Date().toISOString()
  };
}

function getReviewImageIndex() {
  const signature = getReviewIndexSignature();
  if (reviewImageIndexCache?.signature === signature) return reviewImageIndexCache;

  const diskIndex = readReviewIndexFromDisk(signature);
  if (diskIndex) {
    reviewImageIndexCache = diskIndex;
    return reviewImageIndexCache;
  }

  reviewImageIndexCache = buildReviewImageIndex(signature);
  writeReviewIndexToDisk(reviewImageIndexCache);
  return reviewImageIndexCache;
}

function getFolderListCacheKey(mode) {
  const signature = getReviewIndexSignature();
  return `${mode}:${signature}`;
}

function stripReviewFolderHash(folderName) {
  const parts = String(folderName || '').split('_');
  if (parts.length > 1 && /^[0-9a-f]{8}$/i.test(parts[parts.length - 1])) {
    parts.pop();
  }
  return parts.join('_');
}

function isTowerNamePart(value) {
  const text = String(value || '').trim();
  return /^(?:N#?|#)?\d+/i.test(text);
}

function parseReviewFolderHierarchy(folderName) {
  if (!folderName || folderName === '.') {
    return { lineName: '.', towerName: '' };
  }

  const cleanName = stripReviewFolderHash(folderName);
  const parts = cleanName.split('_').filter(Boolean);
  if (parts.length <= 1) {
    return { lineName: cleanName, towerName: '未分塔号' };
  }

  let towerStart = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (isTowerNamePart(parts[i])) {
      towerStart = i;
      break;
    }
  }

  if (towerStart <= 0) {
    towerStart = parts.length - 1;
  }

  return {
    lineName: parts.slice(0, towerStart).join('_') || cleanName,
    towerName: parts.slice(towerStart).join('_') || '未分塔号'
  };
}

function getActiveReviewDisplayName() {
  return String(
    getActiveTaskContext()?.rootName ||
    getActiveTaskContext()?.safeRootName ||
    path.basename(getBaseDir())
  ).trim() || path.basename(getBaseDir());
}

function buildReviewFolders(mode = 'defect') {
  const baseName = getActiveReviewDisplayName();
  const lineMap = new Map();
  const rootImages = [];
  const visibleImages = getReviewImageIndex().images
    .filter(image => image.hasRequiredFiles)
    .filter(image => mode === 'all' || image.isDefect);

  for (const image of visibleImages) {
    if (image.folderName === '.') {
      rootImages.push(image);
      continue;
    }

    const { lineName, towerName } = parseReviewFolderHierarchy(image.folderName);
    if (!lineMap.has(lineName)) {
      lineMap.set(lineName, {
        name: lineName,
        path: `line:${lineName}`,
        towerMap: new Map()
      });
    }

    const lineNode = lineMap.get(lineName);
    if (!lineNode.towerMap.has(towerName)) {
      lineNode.towerMap.set(towerName, {
        name: towerName,
        path: `line:${lineName}/tower:${towerName}`,
        children: []
      });
    }

    lineNode.towerMap.get(towerName).children.push(image);
  }

  const children = Array.from(lineMap.values())
    .map(lineNode => {
      const towerChildren = Array.from(lineNode.towerMap.values())
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .map((towerNode, index) => ({
          name: String(index + 1),
          path: towerNode.path,
          originalName: towerNode.name,
          children: towerNode.children
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
            .map(image => buildImageListPayload(image.name, image.path, false, image.status))
        }));

      return {
        name: lineNode.name,
        path: lineNode.path,
        children: towerChildren
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  if (rootImages.length) {
    const { lineName, towerName } = parseReviewFolderHierarchy(baseName);
    const rootTowerName = towerName && towerName !== '未分塔号' ? towerName : '根目录';
    children.unshift({
      name: lineName,
      path: `line:${lineName}`,
      children: [{
        name: '1',
        path: `line:${lineName}/tower:${rootTowerName}`,
        originalName: rootTowerName,
        children: rootImages
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
          .map(image => buildImageListPayload(image.name, image.path, false, image.status))
      }]
    });
  }

  return [{
    name: baseName,
    path: '.',
    children
  }];
}

function getReviewFolders(mode = 'defect') {
  const cacheKey = getFolderListCacheKey(mode);
  const cache = folderListCache.get(mode);
  if (cache?.key === cacheKey) return cache.folders;

  const folders = buildReviewFolders(mode);
  folderListCache.set(mode, { key: cacheKey, folders });
  return folders;
}

function getReviewBaseName(filePath) {
  const fileName = getImageBaseName(filePath);
  return fileName.split('_to_')[0].replace(/_overheating$/i, '');
}

function normalizeExcelImageName(value) {
  return path.basename(String(value ?? '').trim()).replace(/\.(jpe?g|png|bmp|webp)$/i, '');
}

function getDedupReviewExcelPath(folderName) {
  const normalizedFolder = normalizeRelativeFilePath(folderName) || '.';
  const folderParts = normalizedFolder === '.' ? [] : normalizedFolder.split('/').filter(Boolean);
  const flatFolderName = folderParts.join('_');
  const leafFolderName = folderParts[folderParts.length - 1] || '';
  const fileNames = normalizedFolder === '.'
    ? ['Result.xlsx']
    : Array.from(new Set([
        normalizedFolder.includes('/') ? '' : `Result_${normalizedFolder}.xlsx`,
        flatFolderName ? `Result_${flatFolderName}.xlsx` : '',
        leafFolderName ? `Result_${leafFolderName}.xlsx` : '',
        normalizedFolder.includes('/') ? '' : `${normalizedFolder}.xlsx`,
        flatFolderName ? `${flatFolderName}.xlsx` : '',
        leafFolderName ? `${leafFolderName}.xlsx` : ''
      ].filter(Boolean)));
  const searchDirs = normalizedFolder === '.'
    ? [path.join(getVisBaseDir(), DEDUP_REVIEW_DIR_NAME)]
    : [
        path.join(getVisBaseDir(), DEDUP_REVIEW_DIR_NAME),
        path.join(getVisBaseDir(), normalizedFolder, DEDUP_REVIEW_DIR_NAME)
      ];
  const candidates = [];

  searchDirs.forEach(dir => {
    fileNames.forEach(fileName => {
      candidates.push(path.join(dir, fileName));
    });
  });

  return candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
}

function readDedupReviewWorkbookRows(excelPath) {
  if (!fs.existsSync(excelPath)) return [];

  const stat = fs.statSync(excelPath);
  const cache = dedupReviewWorkbookCache.get(excelPath);
  if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
    return cache.rows;
  }

  try {
    const workbook = XLSX.readFile(excelPath, { cellDates: false });
    const sheetName = workbook.SheetNames[0];
    const sheet = sheetName ? workbook.Sheets[sheetName] : null;
    const rows = sheet
      ? XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false })
      : [];

    dedupReviewWorkbookCache.set(excelPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      rows
    });
    return rows;
  } catch (err) {
    console.error(`Failed to read dedup review workbook ${excelPath}:`, err.message);
    return [];
  }
}

function getDedupReviewMatchKey(row) {
  const fileName = normalizeExcelImageName(row['文件名']);
  const sourceImage = normalizeExcelImageName(row['来源图片']);
  if (!fileName || !sourceImage) return '';
  return `${fileName}_to_${sourceImage}`;
}

function isAbnormalDedupReviewRow(row) {
  return isAbnormalResultValue(row?.['过热结果']);
}

function normalizeDedupReviewChoice(value, fallback = '是') {
  const choice = String(value ?? '').trim();
  if (choice === '是' || choice === '否') return choice;
  return fallback;
}

function normalizeComponentIdentity(value) {
  return String(value ?? '').replace(/\s+/g, '').trim();
}

function readReviewImageRecord(baseDir, folderName, baseName) {
  const reviewJson = findReviewJson(baseDir, folderName, baseName);
  if (!reviewJson) return null;

  try {
    const data = JSON.parse(fs.readFileSync(reviewJson.fullPath, 'utf8'));
    const imageName = data.image_name || findImageNameForBase(baseDir, folderName, baseName);
    const imagePath = getRelativeDataPath(folderName, imageName);
    return {
      data,
      imageName,
      imagePath,
      jsonPath: reviewJson.relativePath
    };
  } catch (err) {
    console.error(`Failed to read review image record ${reviewJson.fullPath}:`, err.message);
    return null;
  }
}

function getDedupReviewComponent(folderName, imageBaseName, componentId) {
  const record = readReviewImageRecord(getVisBaseDir(), folderName, imageBaseName);
  const wanted = normalizeComponentIdentity(componentId);
  if (!record) {
    const imagePath = getRelativeDataPath(folderName, `${imageBaseName}.jpg`);
    return {
      imageName: `${imageBaseName}.jpg`,
      imagePath,
      imageUrl: buildLocalUrl('/api/review-image', imagePath),
      thumbUrl: buildLocalUrl('/api/review-thumb', imagePath),
      componentId: String(componentId || '').trim(),
      shape: null
    };
  }

  const shapes = getReviewObjects(record.data).map((shape, index) => buildReviewShape(shape, index, record.imageName));
  const matchedShape = shapes.find(shape => {
    const candidates = [
      shape.number,
      shape.new_number,
      shape.object_id,
      `${shape.label}${shape.sequence}`
    ].map(normalizeComponentIdentity);
    return candidates.includes(wanted);
  }) || null;

  return {
    imageName: record.imageName,
    imagePath: record.imagePath,
    imageUrl: buildLocalUrl('/api/review-image', record.imagePath),
    thumbUrl: buildLocalUrl('/api/review-thumb', record.imagePath),
    componentId: String(componentId || '').trim(),
    shape: matchedShape
      ? {
          id: matchedShape.id,
          sequence: matchedShape.sequence,
          label: matchedShape.label,
          object_id: matchedShape.object_id,
          number: matchedShape.number,
          new_number: matchedShape.new_number,
          points: matchedShape.points,
          overheating_result: matchedShape.overheating_result,
          max_temp: matchedShape.max_temp,
          avg_temp: matchedShape.avg_temp,
          max_diff: matchedShape.max_diff
        }
      : null
  };
}

function getDedupReviewRows(filePath) {
  const folderName = getImageFolderName(filePath);
  const visKey = getImageBaseName(filePath);
  const excelPath = getDedupReviewExcelPath(folderName);
  const rows = readDedupReviewWorkbookRows(excelPath);

  return rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => getDedupReviewMatchKey(row) === visKey && isAbnormalDedupReviewRow(row))
    .map(({ row, index }) => {
      const image1Name = normalizeExcelImageName(row['文件名']);
      const image2Name = normalizeExcelImageName(row['来源图片']);
      const image1 = String(row['设备ID'] || image1Name || '图片1').trim();
      const image2 = String(
        row['设备去重后ID(匹配点数最多)'] ||
        row['设备去重后ID'] ||
        image2Name ||
        '图片2'
      ).trim();
      const image1Component = getDedupReviewComponent(folderName, image1Name, image1);
      const image2Component = getDedupReviewComponent(folderName, image2Name, image2);
      const reviewedChoice = normalizeDedupReviewChoice(row[DEDUP_REVIEW_RESULT_COLUMN], '');

      return {
        id: `${visKey}-${index}`,
        image1,
        image2,
        image1Name,
        image2Name,
        image1Component,
        image2Component,
        duplicate: reviewedChoice || normalizeDedupReviewChoice(row['是否为重复部件'], '是'),
        reviewed: Boolean(reviewedChoice),
        reviewedAt: String(row[DEDUP_REVIEWED_AT_COLUMN] || '').trim(),
        overheatingResult: String(row['过热结果'] ?? '').trim()
      };
    });
}

function buildDedupReviewStatusItems() {
  return getImageFiles(getVisDir())
    .map(filePath => path.relative(getVisDir(), filePath).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .flatMap(visPath => getDedupReviewRows(visPath).map(row => ({
      visPath,
      rowId: row.id,
      image1: row.image1,
      image2: row.image2,
      image1Name: row.image1Name,
      image2Name: row.image2Name,
      duplicate: row.duplicate,
      reviewed: row.reviewed,
      reviewedAt: row.reviewedAt
    })));
}

function findDedupReviewProgressAfterIndex(items, afterVisPath, afterRowId) {
  if (!afterVisPath) return -1;
  const normalizedVisPath = normalizeRelativeFilePath(afterVisPath);
  const normalizedRowId = String(afterRowId || '').trim();
  if (normalizedRowId) {
    return items.findIndex(item =>
      item.visPath === normalizedVisPath && item.rowId === normalizedRowId
    );
  }

  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].visPath === normalizedVisPath) return index;
  }
  return -1;
}

function getDedupReviewProgress(options = {}) {
  const items = buildDedupReviewStatusItems();
  const reviewed = items.filter(item => item.reviewed).length;
  const afterIndex = findDedupReviewProgressAfterIndex(
    items,
    options.afterVisPath,
    options.afterRowId
  );
  const nextUnreviewed = items.slice(afterIndex + 1).find(item => !item.reviewed) || null;
  const firstUnreviewed = items.find(item => !item.reviewed) || null;

  return {
    total: items.length,
    reviewed,
    unreviewed: Math.max(items.length - reviewed, 0),
    firstUnreviewed,
    nextUnreviewed
  };
}

function saveDedupReviewRows(visPath, reviewRows) {
  if (!visPath || typeof visPath !== 'string') {
    throw new Error('去重可视化图片路径不能为空');
  }

  const visFullPath = path.join(getVisDir(), visPath);
  if (!isPathInside(getVisDir(), visFullPath)) {
    throw new Error('无效的去重可视化图片路径');
  }

  const folderName = getImageFolderName(visPath);
  const visKey = getImageBaseName(visPath);
  const excelPath = getDedupReviewExcelPath(folderName);
  if (!fs.existsSync(excelPath)) {
    throw new Error(`去重复核 Excel 不存在: ${path.relative(getVisBaseDir(), excelPath)}`);
  }

  const workbook = XLSX.readFile(excelPath, { cellDates: false });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('去重复核 Excel 没有工作表');
  }

  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
  const selectionById = new Map(
    reviewRows.map(row => [
      String(row?.id ?? ''),
      normalizeDedupReviewChoice(row?.duplicate, '')
    ]).filter(([, choice]) => choice === '是' || choice === '否')
  );
  let saved = 0;
  const reviewedAt = new Date().toISOString();

  rows.forEach((row, index) => {
    const id = `${visKey}-${index}`;
    const choice = selectionById.get(id);
    if (!choice) return;
    if (getDedupReviewMatchKey(row) !== visKey || !isAbnormalDedupReviewRow(row)) return;

    row[DEDUP_REVIEW_RESULT_COLUMN] = choice;
    row[DEDUP_REVIEWED_AT_COLUMN] = reviewedAt;
    saved += 1;
  });

  const headers = rows.reduce((keys, row) => {
    Object.keys(row).forEach(key => {
      if (!keys.includes(key)) keys.push(key);
    });
    return keys;
  }, []);
  if (!headers.includes(DEDUP_REVIEW_RESULT_COLUMN)) {
    headers.push(DEDUP_REVIEW_RESULT_COLUMN);
  }
  if (!headers.includes(DEDUP_REVIEWED_AT_COLUMN)) {
    headers.push(DEDUP_REVIEWED_AT_COLUMN);
  }

  workbook.Sheets[sheetName] = XLSX.utils.json_to_sheet(rows, { header: headers });
  XLSX.writeFile(workbook, excelPath);
  dedupReviewWorkbookCache.delete(excelPath);

  return {
    saved,
    reviewedAt,
    excelPath: path.relative(getVisBaseDir(), excelPath)
  };
}

function getReviewPayload(filePath) {
  const folderName = getReviewFolderName(filePath);
  const baseName = getImageBaseName(filePath);
  const reviewJson = findReviewJson(getBaseDir(), folderName, baseName);
  if (!reviewJson) {
    throw new Error(`Review json not found: ${getRelativeDataPath(folderName, `${baseName}.json`)}`);
  }

  const data = JSON.parse(fs.readFileSync(reviewJson.fullPath, 'utf8'));
  const sourceImageName = data.image_name || path.basename(filePath);
  const sourcePath = filePath;
  const sourceFullPath = getReviewImageFullPath(getBaseDir(), folderName, sourceImageName);
  const heatmapPath = folderName === '.' ? `${baseName}.npy` : `${folderName}/${baseName}.npy`;
  const heatmapFullPath = getDataPath(getBaseDir(), folderName, `${baseName}.npy`);
  const temperatureStats = fs.existsSync(heatmapFullPath)
    ? getTemperatureStats(readNpyMatrix(heatmapFullPath))
    : null;
  const reviewStatusStore = readReviewStatusStore();
  const shapes = getReviewObjects(data).map((shape, index) => {
    const reviewShape = buildReviewShape(shape, index, sourceImageName);
    return {
      ...reviewShape,
      reviewStatus: getReviewShapeStatus(sourcePath, reviewShape.id, reviewStatusStore)
    };
  });
  const sourcePayload = buildReviewSourcePayload(sourceImageName, sourcePath);
  const displayInfo = getDisplayImageInfo(filePath);
  const displayImageUrl = isDisplayImageCurrent(filePath, displayInfo)
    ? displayInfo.url
    : buildDisplayImageUrl(filePath, true);
  const displayDimensions = displayInfo?.dimensions || getImageDimensions(sourceFullPath);
  const currentDefects = shapes
    .filter(shape => shape.isDefect)
    .map(shape => buildDefectDetail(shape));
  const folderDefects = getFolderDefects(getBaseDir(), folderName);

  return {
    visPath: filePath,
    sourcePath,
    sourceImageName,
    jsonPath: reviewJson.relativePath,
    jsonScope: 'data',
    imageUrl: displayImageUrl,
    sourceImageUrl: sourcePayload.imageUrl,
    thumbUrl: sourcePayload.thumbUrl,
    visImageUrl: displayImageUrl,
    displayImagePath: displayInfo?.path || toResultVisPath(filePath),
    displayImageDimensions: displayDimensions,
    sourceImageDimensions: getImageDimensions(sourceFullPath),
    heatmapUrl: temperatureStats
      ? appendQueryParam(
          appendVersion(buildLocalUrl('/api/heatmap', heatmapPath), heatmapFullPath),
          'hm',
          HEATMAP_RENDER_VERSION
        )
      : '',
    temperatureStats,
    shapes,
    currentDefects,
    folderDefects,
    allDefects: folderDefects,
    photoDetails: buildPhotoDetails({
      data,
      sourceImageName,
      sourceFullPath,
      temperatureStats
    })
  };
}

function getVisReviewPayload(filePath) {
  const folderName = getImageFolderName(filePath);
  const baseName = getReviewBaseName(filePath);
  const jsonPath = getDataPath(getVisBaseDir(), folderName, `${baseName}_overheating.json`);
  const dedupRows = getDedupReviewRows(filePath);
  if (!dedupRows.length) {
    throw new Error(`No abnormal dedup review rows found for: ${filePath}`);
  }

  const data = fs.existsSync(jsonPath)
    ? JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    : {};
  const sourceImageName = data.image_name || `${baseName}.JPG`;
  const sourcePath = folderName === '.' ? sourceImageName : `${folderName}/${sourceImageName}`;
  const shapes = getReviewObjects(data).map((shape, index) => ({
    id: index,
    label: shape.label || '',
    points: shape.points || shape.boundary_point || [],
    overheating_result: shape.overheating_result || '',
    delta_level: shape.delta_level || '',
    avg_temp: shape.avg_temp ?? null,
    max_temp: shape.max_temp ?? null,
    min_temp: shape.min_temp ?? null,
    max_diff: shape.max_diff ?? null,
    score: shape.score ?? null
  }));

  return {
    reviewType: 'dedup',
    visPath: filePath,
    sourcePath,
    sourceImageName,
    jsonPath: `${folderName}/${baseName}_overheating.json`,
    jsonScope: 'vis',
    visImageUrl: buildLocalUrl('/api/vis-image', filePath),
    imageUrl: buildLocalUrl('/api/review-image', sourcePath),
    thumbUrl: buildLocalUrl('/api/review-thumb', sourcePath),
    heatmapUrl: '',
    temperatureStats: null,
    shapes,
    dedupRows
  };
}

function getSiblingReviewImages(filePath, mode = 'defect', radius = 1) {
  const folderName = getReviewFolderName(filePath);
  const folderPath = folderName === '.' ? getBaseDir() : path.join(getBaseDir(), folderName);
  if (!fs.existsSync(folderPath)) return [];

  const images = fs.readdirSync(folderPath)
    .filter(fileName => /\.(jpe?g|png)$/i.test(fileName))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(fileName => getRelativeDataPath(folderName, fileName))
    .filter(imagePath => shouldShowReviewImage(imagePath, mode));

  const index = images.indexOf(filePath);
  if (index < 0) return [];

  const siblings = [];
  for (let offset = 1; offset <= radius; offset += 1) {
    if (images[index - offset]) siblings.push(images[index - offset]);
    if (images[index + offset]) siblings.push(images[index + offset]);
  }
  return siblings;
}

function getReviewObjects(data) {
  if (Array.isArray(data.results)) return data.results;
  if (Array.isArray(data.shapes)) return data.shapes;
  return [];
}

function getReviewObjectsKey(data) {
  if (Array.isArray(data.results)) return 'results';
  if (Array.isArray(data.shapes)) return 'shapes';
  data.results = [];
  return 'results';
}

function getReviewJsonFullPath(jsonPath, jsonScope = 'data') {
  if (!jsonPath || typeof jsonPath !== 'string') {
    throw new Error('Review json path is required');
  }

  const baseDir = jsonScope === 'vis' ? getVisBaseDir() : getBaseDir();
  const fullPath = path.join(baseDir, jsonPath);
  if (!isPathInside(baseDir, fullPath) || !/\.json$/i.test(path.basename(fullPath))) {
    throw new Error('Invalid review json path');
  }

  return fullPath;
}

function normalizeReviewBox(rawBox, imageWidth, imageHeight) {
  const width = Number(imageWidth);
  const height = Number(imageHeight);
  const maxX = Number.isFinite(width) && width > 0 ? width - 1 : Number.MAX_SAFE_INTEGER;
  const maxY = Number.isFinite(height) && height > 0 ? height - 1 : Number.MAX_SAFE_INTEGER;
  const x0 = clampNumber(Math.round(Number(rawBox?.x0)), 0, maxX);
  const y0 = clampNumber(Math.round(Number(rawBox?.y0)), 0, maxY);
  const x1 = clampNumber(Math.round(Number(rawBox?.x1)), 0, maxX);
  const y1 = clampNumber(Math.round(Number(rawBox?.y1)), 0, maxY);
  const left = Math.min(x0, x1);
  const top = Math.min(y0, y1);
  const right = Math.max(x0, x1);
  const bottom = Math.max(y0, y1);

  if (right - left < 2 || bottom - top < 2) {
    throw new Error('补录框太小');
  }

  return {
    x0: left,
    y0: top,
    x1: right,
    y1: bottom
  };
}

function boxToBoundaryPoint(box) {
  return [
    [box.x0, box.y0],
    [box.x1, box.y0],
    [box.x1, box.y1],
    [box.x0, box.y1]
  ];
}

function createMissedReviewObject(payload, box, manualIndex) {
  const boundaryPoint = boxToBoundaryPoint(box);
  const defectType = payload.defectType || '一般缺陷';

  return {
    label: payload.componentType,
    boundary_point: boundaryPoint,
    points: boundaryPoint,
    overheating_result: '补录漏检',
    defect_type: defectType,
    defect_level: defectType,
    human_review: `补录漏检 (${defectType})`,
    manual_missed: true,
    object_id: `补录_${manualIndex}`,
    created_at: new Date().toISOString(),
    avg_temp: null,
    max_temp: null,
    min_temp: null,
    max_diff: null,
    score: null
  };
}

function readNpyMatrix(filePath) {
  const stat = fs.statSync(filePath);
  const cache = npyMatrixCache.get(filePath);
  if (cache?.mtimeMs === stat.mtimeMs && cache?.size === stat.size) {
    return cache.matrix;
  }

  const buffer = fs.readFileSync(filePath);
  if (buffer.toString('latin1', 0, 6) !== '\x93NUMPY') {
    throw new Error('Invalid npy file');
  }

  const major = buffer[6];
  const headerLength = major === 1 ? buffer.readUInt16LE(8) : buffer.readUInt32LE(8);
  const headerStart = major === 1 ? 10 : 12;
  const header = buffer.toString('latin1', headerStart, headerStart + headerLength);
  const descr = header.match(/'descr':\s*'([^']+)'/)?.[1];
  const fortranOrder = header.match(/'fortran_order':\s*(True|False)/)?.[1] === 'True';
  const shapeText = header.match(/'shape':\s*\(([^)]*)\)/)?.[1] || '';
  const shape = shapeText
    .split(',')
    .map(value => Number(value.trim()))
    .filter(Number.isFinite);

  if (fortranOrder) throw new Error('Fortran-order npy is not supported');
  if (!descr || shape.length < 2) throw new Error('Unsupported npy header');

  const height = shape[0];
  const width = shape[1];
  const dataOffset = headerStart + headerLength;
  const count = width * height;
  const values = new Float32Array(count);
  let min = Infinity;
  let max = -Infinity;
  let minIndex = 0;
  let maxIndex = 0;

  for (let i = 0; i < count; i += 1) {
    const offset = dataOffset + getNpyValueSize(descr) * i;
    const value = readNpyValue(buffer, offset, descr);
    values[i] = value;
    if (value < min) {
      min = value;
      minIndex = i;
    }
    if (value > max) {
      max = value;
      maxIndex = i;
    }
  }

  const matrix = {
    width,
    height,
    values,
    min,
    max,
    minX: minIndex % width,
    minY: Math.floor(minIndex / width),
    maxX: maxIndex % width,
    maxY: Math.floor(maxIndex / width)
  };
  npyMatrixCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    matrix
  });
  return matrix;
}

function getTemperatureStats(matrix) {
  return {
    width: matrix.width,
    height: matrix.height,
    maxTemp: matrix.max,
    maxX: matrix.maxX,
    maxY: matrix.maxY,
    minTemp: matrix.min,
    minX: matrix.minX,
    minY: matrix.minY
  };
}

function getNpyFullPathForImagePath(imagePath) {
  const folderName = getReviewFolderName(imagePath);
  const baseName = getImageBaseName(imagePath);
  const npyPath = getDataPath(getBaseDir(), folderName, `${baseName}.npy`);
  return { folderName, baseName, npyPath };
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function measurePointTemperature(matrix, x, y) {
  const cx = clampNumber(Math.round(Number(x)), 0, matrix.width - 1);
  const cy = clampNumber(Math.round(Number(y)), 0, matrix.height - 1);
  return {
    mode: 'point',
    x: cx,
    y: cy,
    temp: matrix.values[cy * matrix.width + cx]
  };
}

function measureBoxTemperature(matrix, rawX0, rawY0, rawX1, rawY1) {
  const left = clampNumber(Math.floor(Math.min(Number(rawX0), Number(rawX1))), 0, matrix.width - 1);
  const top = clampNumber(Math.floor(Math.min(Number(rawY0), Number(rawY1))), 0, matrix.height - 1);
  const right = clampNumber(Math.ceil(Math.max(Number(rawX0), Number(rawX1))), left + 1, matrix.width);
  const bottom = clampNumber(Math.ceil(Math.max(Number(rawY0), Number(rawY1))), top + 1, matrix.height);
  let maxTemp = -Infinity;
  let sum = 0;
  let count = 0;

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const value = matrix.values[y * matrix.width + x];
      if (value > maxTemp) maxTemp = value;
      sum += value;
      count += 1;
    }
  }

  return {
    mode: 'box',
    x0: left,
    y0: top,
    x1: right,
    y1: bottom,
    maxTemp,
    avgTemp: count ? sum / count : null
  };
}

function getNpyValueSize(descr) {
  if (descr.endsWith('f4')) return 4;
  if (descr.endsWith('f8')) return 8;
  if (descr.endsWith('i2') || descr.endsWith('u2')) return 2;
  if (descr.endsWith('i4') || descr.endsWith('u4')) return 4;
  throw new Error(`Unsupported npy dtype: ${descr}`);
}

function readNpyValue(buffer, offset, descr) {
  const littleEndian = descr.startsWith('<') || descr.startsWith('|');
  if (descr.endsWith('f4')) return littleEndian ? buffer.readFloatLE(offset) : buffer.readFloatBE(offset);
  if (descr.endsWith('f8')) return littleEndian ? buffer.readDoubleLE(offset) : buffer.readDoubleBE(offset);
  if (descr.endsWith('i2')) return littleEndian ? buffer.readInt16LE(offset) : buffer.readInt16BE(offset);
  if (descr.endsWith('u2')) return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  if (descr.endsWith('i4')) return littleEndian ? buffer.readInt32LE(offset) : buffer.readInt32BE(offset);
  if (descr.endsWith('u4')) return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  throw new Error(`Unsupported npy dtype: ${descr}`);
}

function createHeatmapBmp(matrix) {
  const { width, height, values, min, max } = matrix;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const imageSize = rowStride * height;
  const fileSize = 54 + imageSize;
  const output = Buffer.alloc(fileSize);

  output.write('BM', 0, 2, 'ascii');
  output.writeUInt32LE(fileSize, 2);
  output.writeUInt32LE(54, 10);
  output.writeUInt32LE(40, 14);
  output.writeInt32LE(width, 18);
  output.writeInt32LE(height, 22);
  output.writeUInt16LE(1, 26);
  output.writeUInt16LE(24, 28);
  output.writeUInt32LE(0, 30);
  output.writeUInt32LE(imageSize, 34);
  output.writeInt32LE(2835, 38);
  output.writeInt32LE(2835, 42);

  const range = max > min ? max - min : 1;
  for (let y = 0; y < height; y += 1) {
    const destRow = height - 1 - y;
    const rowOffset = 54 + destRow * rowStride;
    for (let x = 0; x < width; x += 1) {
      const value = values[y * width + x];
      const ratio = Math.max(0, Math.min(1, (value - min) / range));
      const [r, g, b] = infernoColor(ratio);
      const offset = rowOffset + x * 3;
      output[offset] = b;
      output[offset + 1] = g;
      output[offset + 2] = r;
    }
  }

  drawBmpTemperatureMarkers(output, matrix, rowStride);

  return output;
}

function getHeatmapBmp(fullPath) {
  const stat = fs.statSync(fullPath);
  const cache = heatmapCache.get(fullPath);
  if (cache?.mtimeMs === stat.mtimeMs && cache?.size === stat.size) {
    return cache.compressed;
  }

  const matrix = readNpyMatrix(fullPath);
  const bmp = createHeatmapBmp(matrix);
  const compressed = zlib.gzipSync(bmp);
  heatmapCache.set(fullPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    compressed
  });
  return compressed;
}

const BMP_FONT_5X7 = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '11100'],
  'A': ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  'C': ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  'I': ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  'M': ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  'N': ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  'X': ['10001', '10001', '01010', '00100', '01010', '10001', '10001']
};

function drawBmpTemperatureMarkers(buffer, matrix, rowStride) {
  const maxLabel = `MAX ${formatBmpTemp(matrix.max)}C`;
  drawBmpMarker(buffer, matrix.width, matrix.height, rowStride, matrix.maxX, matrix.maxY, [255, 0, 0], maxLabel);
}

function formatBmpTemp(value) {
  return Number.isFinite(value) ? Number(value).toFixed(2) : '-';
}

function drawBmpMarker(buffer, width, height, rowStride, x, y, color, label) {
  const cx = clampNumber(Math.round(x), 0, width - 1);
  const cy = clampNumber(Math.round(y), 0, height - 1);
  const radius = Math.max(8, Math.round(Math.min(width, height) / 48));
  const stroke = Math.max(2, Math.round(radius / 5));

  drawBmpCross(buffer, width, height, rowStride, cx, cy, radius + 2, stroke + 2, [255, 255, 255]);
  drawBmpCross(buffer, width, height, rowStride, cx, cy, radius, stroke, color);
  drawBmpLabel(buffer, width, height, rowStride, cx + radius + 6, cy - radius - 18, label, color);
}

function drawBmpCross(buffer, width, height, rowStride, x, y, radius, stroke, color) {
  const halfStroke = Math.floor(stroke / 2);
  for (let offset = -radius; offset <= radius; offset += 1) {
    for (let s = -halfStroke; s <= halfStroke; s += 1) {
      setBmpPixel(buffer, width, height, rowStride, x + offset, y + s, color);
      setBmpPixel(buffer, width, height, rowStride, x + s, y + offset, color);
    }
  }
}

function drawBmpLabel(buffer, width, height, rowStride, rawX, rawY, text, color) {
  const scale = 2;
  const charWidth = 5 * scale;
  const charHeight = 7 * scale;
  const gap = scale;
  const paddingX = 5;
  const paddingY = 4;
  const normalizedText = String(text).toUpperCase();
  const textWidth = normalizedText.length * charWidth + Math.max(0, normalizedText.length - 1) * gap;
  const boxWidth = textWidth + paddingX * 2;
  const boxHeight = charHeight + paddingY * 2;
  const x = clampNumber(Math.round(rawX), 0, Math.max(0, width - boxWidth));
  const y = clampNumber(Math.round(rawY), 0, Math.max(0, height - boxHeight));

  fillBmpRect(buffer, width, height, rowStride, x, y, boxWidth, boxHeight, [0, 0, 0]);
  drawBmpRect(buffer, width, height, rowStride, x, y, boxWidth, boxHeight, [255, 255, 255]);

  let cursorX = x + paddingX;
  for (const char of normalizedText) {
    drawBmpChar(buffer, width, height, rowStride, cursorX, y + paddingY, char, scale, color);
    cursorX += charWidth + gap;
  }
}

function drawBmpChar(buffer, width, height, rowStride, x, y, char, scale, color) {
  const glyph = BMP_FONT_5X7[char] || BMP_FONT_5X7[' '];
  for (let row = 0; row < glyph.length; row += 1) {
    for (let col = 0; col < glyph[row].length; col += 1) {
      if (glyph[row][col] !== '1') continue;
      fillBmpRect(buffer, width, height, rowStride, x + col * scale, y + row * scale, scale, scale, color);
    }
  }
}

function fillBmpRect(buffer, width, height, rowStride, x, y, rectWidth, rectHeight, color) {
  for (let dy = 0; dy < rectHeight; dy += 1) {
    for (let dx = 0; dx < rectWidth; dx += 1) {
      setBmpPixel(buffer, width, height, rowStride, x + dx, y + dy, color);
    }
  }
}

function drawBmpRect(buffer, width, height, rowStride, x, y, rectWidth, rectHeight, color) {
  for (let dx = 0; dx < rectWidth; dx += 1) {
    setBmpPixel(buffer, width, height, rowStride, x + dx, y, color);
    setBmpPixel(buffer, width, height, rowStride, x + dx, y + rectHeight - 1, color);
  }
  for (let dy = 0; dy < rectHeight; dy += 1) {
    setBmpPixel(buffer, width, height, rowStride, x, y + dy, color);
    setBmpPixel(buffer, width, height, rowStride, x + rectWidth - 1, y + dy, color);
  }
}

function setBmpPixel(buffer, width, height, rowStride, x, y, color) {
  if (x < 0 || x >= width || y < 0 || y >= height) return;
  const destRow = height - 1 - y;
  const offset = 54 + destRow * rowStride + x * 3;
  buffer[offset] = color[2];
  buffer[offset + 1] = color[1];
  buffer[offset + 2] = color[0];
}

function infernoColor(value) {
  const stops = [
    [0, [0, 0, 4]],
    [0.13, [31, 12, 72]],
    [0.25, [85, 15, 109]],
    [0.38, [136, 34, 106]],
    [0.5, [186, 54, 85]],
    [0.63, [227, 89, 51]],
    [0.75, [249, 140, 10]],
    [0.88, [249, 201, 50]],
    [1, [252, 255, 164]]
  ];

  for (let i = 1; i < stops.length; i += 1) {
    const [stopValue, color] = stops[i];
    const [prevValue, prevColor] = stops[i - 1];
    if (value <= stopValue) {
      const local = (value - prevValue) / (stopValue - prevValue);
      return color.map((channel, index) => Math.round(prevColor[index] + (channel - prevColor[index]) * local));
    }
  }

  return stops[stops.length - 1][1];
}

function sendImageFile(res, fullPath) {
  res.set({
    'Cache-Control': 'public, max-age=86400, immutable'
  });
  res.sendFile(fullPath, { dotfiles: 'allow' });
}

function isPathInside(baseDir, fullPath) {
  const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
  return relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}

function getThumbPath(fullPath) {
  const sourceStat = fs.statSync(fullPath);
  const cacheKey = crypto
    .createHash('sha1')
    .update(`${fullPath}:${sourceStat.mtimeMs}:${sourceStat.size}:${THUMB_WIDTH}`)
    .digest('hex');

  return path.join(THUMB_CACHE_DIR, `${cacheKey}.webp`);
}

function ensureThumbFile(sourcePath, thumbPath) {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(thumbPath)) {
      resolve();
      return;
    }

    fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
    execFile(
      'cwebp',
      [
        '-quiet',
        '-q',
        '70',
        '-resize',
        String(THUMB_WIDTH),
        '0',
        sourcePath,
        '-o',
        thumbPath
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

async function sendThumbFile(res, fullPath) {
  const thumbPath = getThumbPath(fullPath);

  try {
    await ensureThumbFile(fullPath, thumbPath);
    res.set({
      'Cache-Control': 'public, max-age=86400, immutable',
      'Content-Type': 'image/webp'
    });
    res.sendFile(thumbPath, { dotfiles: 'allow' });
  } catch (err) {
    console.error(`Failed to create thumbnail for ${fullPath}:`, err.message);
    sendImageFile(res, fullPath);
  }
}

// Get folder structure
app.get('/api/folders', (req, res) => {
  try {
    const mode = req.query?.mode === 'all' ? 'all' : 'defect';
    res.json(getReviewFolders(mode));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/defect-summary', (_req, res) => {
  try {
    res.json(getCurrentDefectSummary());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Get vis folder structure
app.get('/api/vis-folders', (req, res) => {
  try {
    getVisFolders().then(folders => res.json(folders)).catch(err => {
      res.status(500).json({ error: err.message });
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function getVisFolders() {
  if (!fs.existsSync(getVisDir())) {
    return [];
  }

  const files = getImageFiles(getVisDir())
    .map(filePath => path.relative(getVisDir(), filePath).split(path.sep).join('/'));
  return buildVisFoldersFromRelativeFiles(files);
}

function parseVisFolderHierarchy(folderName) {
  const normalizedFolder = normalizeRelativeFilePath(folderName) || '.';
  if (normalizedFolder === '.') {
    const { lineName, towerName } = parseReviewFolderHierarchy(getActiveReviewDisplayName());
    return {
      lineName,
      towerName: towerName && towerName !== '未分塔号' ? towerName : '根目录'
    };
  }

  const folderParts = normalizedFolder.split('/').filter(Boolean);
  if (folderParts.length >= 2) {
    return {
      lineName: folderParts.slice(0, -1).join('/'),
      towerName: folderParts[folderParts.length - 1] || '未分塔号'
    };
  }

  return parseReviewFolderHierarchy(folderParts[0] || normalizedFolder);
}

function buildVisFoldersFromRelativeFiles(files) {
  const baseName = getActiveReviewDisplayName();
  const lineMap = new Map();
  const rootImages = [];

  for (const filePath of filterVisFilesWithAbnormalRows(files)) {
    const normalizedPath = normalizeRelativeFilePath(filePath);
    const folderName = getImageFolderName(normalizedPath);
    const fileName = path.posix.basename(normalizedPath);
    const image = { fileName, filePath: normalizedPath };

    if (folderName === '.') {
      rootImages.push(image);
      continue;
    }

    const { lineName, towerName } = parseVisFolderHierarchy(folderName);
    if (!lineMap.has(lineName)) {
      lineMap.set(lineName, {
        name: lineName,
        path: `vis-line:${lineName}`,
        towerMap: new Map()
      });
    }

    const lineNode = lineMap.get(lineName);
    if (!lineNode.towerMap.has(towerName)) {
      lineNode.towerMap.set(towerName, {
        name: towerName,
        path: `vis-line:${lineName}/tower:${towerName}`,
        children: []
      });
    }

    lineNode.towerMap.get(towerName).children.push(image);
  }

  const children = Array.from(lineMap.values())
    .map(lineNode => {
      const towerChildren = Array.from(lineNode.towerMap.values())
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .map((towerNode, index) => ({
          name: String(index + 1),
          path: towerNode.path,
          originalName: towerNode.name,
          children: towerNode.children
            .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
            .map(({ fileName, filePath }) => buildVisImagePayload(fileName, filePath))
        }));

      return {
        name: lineNode.name,
        path: lineNode.path,
        children: towerChildren
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  if (rootImages.length) {
    const { lineName, towerName } = parseVisFolderHierarchy('.');
    children.unshift({
      name: lineName,
      path: `vis-line:${lineName}`,
      children: [{
        name: '1',
        path: `vis-line:${lineName}/tower:${towerName}`,
        originalName: towerName,
        children: rootImages
          .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
          .map(({ fileName, filePath }) => buildVisImagePayload(fileName, filePath))
      }]
    });
  }

  if (!children.length) return [];

  return [{
    name: baseName,
    path: 'vis',
    children
  }];
}

app.get('/api/vis-status', (_req, res) => {
  try {
    res.json(getVisStatus());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/result-visualizations/status', (_req, res) => {
  res.json(getResultVisualRuntime().status);
});

app.post('/api/result-visualizations/prepare', async (_req, res) => {
  try {
    const runtime = getResultVisualRuntime();
    if (!runtime.promise) {
      runtime.status = {
        ok: false,
        running: true,
        message: 'running',
        startedAt: new Date().toISOString()
      };

      const resultVisUploader = createR2Uploader({
        rootDir: __dirname,
        baseDir: getResultVisDir(),
        imagePrefix: RESULT_VIS_CDN_PREFIX,
        thumbPrefix: RESULT_VIS_THUMB_CDN_PREFIX
      });

      runtime.promise = prepareResultVisualizations({
        dataDir: getBaseDir(),
        outputDir: getResultVisDir(),
        upload: shouldUseImageCdn(),
        uploader: {
          uploadAllImages: () => resultVisUploader.uploadImagesFromDir(getResultVisDir(), {
            imagePrefix: getTaskScopedCdnPrefix(RESULT_VIS_CDN_PREFIX),
            thumbPrefix: getTaskScopedCdnPrefix(RESULT_VIS_THUMB_CDN_PREFIX)
          })
        },
        imagePrefix: RESULT_VIS_CDN_PREFIX,
        thumbPrefix: RESULT_VIS_THUMB_CDN_PREFIX
      })
        .then((result) => {
          clearReviewDefectCaches(getBaseDir());
          runtime.status = {
            ok: true,
            running: false,
            message: 'ready',
            finishedAt: new Date().toISOString(),
            result
          };
          return runtime.status;
        })
        .catch((err) => {
          runtime.status = {
            ok: false,
            running: false,
            message: err.message,
            finishedAt: new Date().toISOString()
          };
          return runtime.status;
        })
        .finally(() => {
          runtime.promise = null;
        });
    }

    const status = await runtime.promise;
    res.status(status.ok ? 200 : 500).json(status);
  } catch (err) {
    res.status(500).json({ ok: false, running: false, message: err.message });
  }
});

app.get(/^\/api\/review-detail\/(.+)$/, (req, res) => {
  try {
    const filepath = decodeURIComponent(req.params[0]);
    res.json(getReviewPayload(filepath));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get(/^\/api\/vis-review-detail\/(.+)$/, (req, res) => {
  try {
    const filepath = decodeURIComponent(req.params[0]);
    res.json(getVisReviewPayload(filepath));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get(/^\/api\/preload-review-images\/(.+)$/, (req, res) => {
  try {
    const filepath = decodeURIComponent(req.params[0]);
    const mode = req.query?.mode === 'all' ? 'all' : 'defect';
    const siblings = getSiblingReviewImages(filepath, mode, 1);
    res.json({
      images: siblings.map(imagePath => ({
        path: imagePath,
        imageUrl: buildDisplayImageUrl(imagePath, true)
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/review-progress', (req, res) => {
  try {
    res.json(getReviewProgress({
      afterImagePath: req.query?.afterImagePath ? String(req.query.afterImagePath) : '',
      afterShapeId: req.query?.afterShapeId ? String(req.query.afterShapeId) : ''
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dedup-review-progress', (req, res) => {
  try {
    res.json(getDedupReviewProgress({
      afterVisPath: req.query?.afterVisPath ? String(req.query.afterVisPath) : '',
      afterRowId: req.query?.afterRowId ? String(req.query.afterRowId) : ''
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/review-progress/mark', (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows)
      ? req.body.rows
      : [req.body?.row || req.body].filter(Boolean);
    const result = applyReviewStatusRows(rows);
    res.json({
      ok: true,
      saved: result.saved,
      progress: getReviewProgress()
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/temperature/measure', (req, res) => {
  try {
    const imagePath = req.body?.imagePath;
    const mode = req.body?.mode;
    if (!imagePath || !['point', 'box'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid measurement request' });
    }

    const { npyPath } = getNpyFullPathForImagePath(imagePath);
    if (!isPathInside(getBaseDir(), npyPath)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!fs.existsSync(npyPath)) {
      return res.status(404).json({ error: 'Temperature matrix not found' });
    }

    const matrix = readNpyMatrix(npyPath);
    const payload = mode === 'point'
      ? measurePointTemperature(matrix, req.body.x, req.body.y)
      : measureBoxTemperature(matrix, req.body.x0, req.body.y0, req.body.x1, req.body.y1);

    res.json({
      ...payload,
      imagePath,
      stats: getTemperatureStats(matrix)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/review-results', (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const statusResult = applyReviewStatusRows(rows);
    const outputPath = path.join(getBaseDir(), 'review_results.csv');
    const exists = fs.existsSync(outputPath);
    const header = 'image_name,object_id,label,algo_result,human_review\n';
    const csv = rows.map(row => [
      row.image_name,
      row.object_id,
      row.label,
      row.algo_result,
      row.human_review
    ].map(escapeCsv).join(',')).join('\n');

    fs.appendFileSync(outputPath, `${exists ? '' : header}${csv}${csv ? '\n' : ''}`);
    res.json({
      ok: true,
      saved: rows.length,
      statusSaved: statusResult.saved,
      progress: getReviewProgress()
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/dedup-review-results', (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const result = saveDedupReviewRows(req.body?.visPath, rows);

    res.json({
      ok: true,
      ...result,
      progress: getDedupReviewProgress()
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/report/generate', async (req, res) => {
  try {
    const defectSummary = getCurrentDefectSummary();
    const forceExport = req.body?.forceExport === true;
    if (forceExport && !defectSummary.dedupCompleted) {
      res.status(400).json({
        ok: false,
        error: '图像去重尚未完成，不能导出报告',
        defectSummary
      });
      return;
    }
    if (!forceExport && !defectSummary.canExportReport) {
      res.status(400).json({
        ok: false,
        error: defectSummary.reportBlockedMessage || REPORT_NO_OVERHEAT_MESSAGE,
        defectSummary
      });
      return;
    }

    const result = await generateDefectReport({ allowIncompleteReview: forceExport });
    res.json({ ...result, forceExport });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get(/^\/api\/report\/download\/(.+)$/, (req, res) => {
  try {
    const fileName = path.basename(decodeURIComponent(req.params[0] || ''));
    if (!fileName || !/\.xlsx$/i.test(fileName)) {
      return res.status(400).json({ ok: false, error: '无效的报告文件名' });
    }

    const taskId = String(req.query?.taskId || '').trim();
    const reportRoot = getReportRootForTaskId(taskId);
    const filePath = path.join(reportRoot, fileName);
    if (!isPathInside(reportRoot, filePath) || !fs.existsSync(filePath)) {
      return res.status(404).json({ ok: false, error: '报告文件不存在' });
    }

    res.download(filePath, fileName);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/review-missed', (req, res) => {
  try {
    const componentOptions = ['绝缘子', '断路器', '刀闸', '套管', '避雷器', '跌落式熔断器', '其他'];
    const defectOptions = ['一般缺陷', '严重缺陷', '危机缺陷'];
    const componentType = req.body?.componentType;
    const defectType = req.body?.defectType;

    if (!componentOptions.includes(componentType)) {
      return res.status(400).json({ ok: false, error: '无效的部件类型' });
    }

    if (!defectOptions.includes(defectType)) {
      return res.status(400).json({ ok: false, error: '无效的缺陷类型' });
    }

    const jsonFullPath = getReviewJsonFullPath(req.body?.jsonPath, req.body?.jsonScope);
    if (!fs.existsSync(jsonFullPath)) {
      return res.status(404).json({ ok: false, error: '复核 JSON 不存在' });
    }

    const data = JSON.parse(fs.readFileSync(jsonFullPath, 'utf8'));
    const objectsKey = getReviewObjectsKey(data);
    const objects = data[objectsKey];
    const box = normalizeReviewBox(req.body?.box, req.body?.imageWidth, req.body?.imageHeight);
    const manualIndex = objects.filter(item => item?.manual_missed).length + 1;
    const missedObject = createMissedReviewObject({
      componentType,
      defectType
    }, box, manualIndex);

    objects.push(missedObject);
    const missedShapeId = objects.length - 1;
    fs.writeFileSync(jsonFullPath, `${JSON.stringify(data, null, 2)}\n`);
    const cacheBaseDir = req.body?.jsonScope === 'vis' ? getVisBaseDir() : getBaseDir();
    clearReviewDefectCaches(cacheBaseDir, getReviewFolderName(req.body?.sourcePath || req.body?.visPath || ''));
    let reviewProgress = null;
    if (req.body?.jsonScope !== 'vis') {
      applyReviewStatusRows([{
        image_name: req.body?.sourcePath,
        shape_id: missedShapeId,
        label: missedObject.label,
        algo_result: missedObject.overheating_result,
        human_review: '正确'
      }]);
      reviewProgress = getReviewProgress();
    }

    res.json({
      ok: true,
      saved: missedObject,
      shapeId: missedShapeId,
      jsonPath: req.body?.jsonPath,
      total: objects.length,
      reviewProgress
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

async function generateDefectReport(options = {}) {
  if (!fs.existsSync(getBaseDir())) {
    throw new Error(`复核数据目录不存在: ${getBaseDir()}`);
  }
  if (!fs.existsSync(DEFECT_REPORT_SCRIPT)) {
    throw new Error(`报告生成脚本不存在: ${DEFECT_REPORT_SCRIPT}`);
  }

  const reportRoot = getCurrentReportRoot();
  const timestamp = formatReportTimestamp(new Date());
  const taskLabel = sanitizeClientUploadName(
    getActiveTaskContext()?.safeRootName || path.basename(getBaseDir()) || '复核任务'
  );
  const fileName = `缺陷报告_${taskLabel}_${timestamp}.xlsx`;
  const outputPath = path.join(reportRoot, fileName);
  const assetDir = path.join(reportRoot, 'assets', path.basename(fileName, '.xlsx'));

  fs.mkdirSync(reportRoot, { recursive: true });
  fs.rmSync(assetDir, { recursive: true, force: true });

  const scriptArgs = [
    DEFECT_REPORT_SCRIPT,
    '--data-dir', getBaseDir(),
    '--template', DEFECT_REPORT_TEMPLATE,
    '--output', outputPath,
    '--asset-dir', assetDir
  ];
  if (options.allowIncompleteReview) {
    scriptArgs.push('--allow-incomplete-review');
  }

  const scriptResult = await execFileJson('python3', scriptArgs, {
    cwd: __dirname,
    timeout: 10 * 60 * 1000,
    maxBuffer: 50 * 1024 * 1024
  });

  const taskId = getActiveTaskContext()?.taskId || '';
  const downloadUrl = `/api/report/download/${encodeURIComponent(fileName)}${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`;

  return {
    ok: true,
    fileName,
    downloadUrl,
    outputPath,
    reportRoot,
    taskId,
    ...scriptResult
  };
}

function getCurrentReportRoot() {
  if (getActiveTaskContext()?.taskDir) {
    return path.join(getActiveTaskContext().taskDir, 'reports');
  }
  return path.join(getBaseDir(), 'reports');
}

function getReportRootForTaskId(taskId) {
  if (!taskId) return getCurrentReportRoot();
  const task = getClientUploadTask(taskId);
  return path.join(task.taskDir, 'reports');
}

function execFileJson(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      const outputText = String(stdout || '').trim();
      const errorText = String(stderr || '').trim();
      const jsonLine = outputText
        .split(/\r?\n/)
        .reverse()
        .find(line => line.trim().startsWith('{') && line.trim().endsWith('}'));
      let parsed = null;

      if (jsonLine) {
        try {
          parsed = JSON.parse(jsonLine);
        } catch (_err) {
          parsed = null;
        }
      }

      if (error) {
        reject(new Error(parsed?.error || errorText || error.message));
        return;
      }
      if (!parsed) {
        reject(new Error(errorText || outputText || '报告生成脚本没有返回结果'));
        return;
      }
      if (parsed.ok === false) {
        reject(new Error(parsed.error || '报告生成失败'));
        return;
      }
      resolve(parsed);
    });
  });
}

function formatReportTimestamp(date) {
  const pad = value => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('');
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return `"${text.replace(/"/g, '""')}"`;
}

app.post('/api/upload-vis', async (_req, res) => {
  try {
    const visR2Uploader = createR2Uploader({
      rootDir: __dirname,
      baseDir: getVisBaseDir()
    });
    const result = await visR2Uploader.uploadImagesFromDir(getVisDir(), {
      imagePrefix: getTaskScopedCdnPrefix(VIS_CDN_PREFIX),
      thumbPrefix: getTaskScopedCdnPrefix(VIS_THUMB_CDN_PREFIX)
    });
    res.json({
      ok: true,
      files: result.files,
      objects: result.objects
    });
  } catch (err) {
    console.warn('Failed to upload vis images, using local vis files:', err.message);
    res.json({
      ok: true,
      uploadSkipped: true,
      uploadError: err.message
    });
  }
});

// Serve vis image files
app.get(/^\/api\/vis-image\/(.+)$/, (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getVisDir(), filepath);

  // Security check - ensure path is within getVisDir()
  if (!isPathInside(getVisDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    sendImageFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/result-vis-image\/(.+)$/, (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getResultVisDir(), filepath);

  if (!isPathInside(getResultVisDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    sendImageFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/display-image\/(.+)$/, async (req, res) => {
  try {
    const filepath = decodeURIComponent(req.params[0]);
    const includeNormal = req.query?.includeNormal !== '0';
    const fullPath = await ensureDisplayImage(filepath, includeNormal);
    sendImageFile(res, fullPath);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// Serve image files - match /api/image/* using regex
app.get(/^\/api\/image\/(.+)$/, (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getBaseDir(), filepath);

  // Security check - ensure path is within getBaseDir()
  if (!isPathInside(getBaseDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    sendImageFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/review-image\/(.+)$/, (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getVisBaseDir(), filepath);

  if (!isPathInside(getVisBaseDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    sendImageFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/heatmap\/(.+)$/, (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getBaseDir(), filepath);

  if (!isPathInside(getBaseDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  try {
    const compressed = getHeatmapBmp(fullPath);
    res.set({
      'Cache-Control': 'public, max-age=86400, immutable',
      'Content-Type': 'image/bmp',
      'Content-Encoding': 'gzip'
    });
    res.send(compressed);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get(/^\/api\/vis-thumb\/(.+)$/, async (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getVisDir(), filepath);

  if (!isPathInside(getVisDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    await sendThumbFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/result-vis-thumb\/(.+)$/, async (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getResultVisDir(), filepath);

  if (!isPathInside(getResultVisDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    await sendThumbFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/thumb\/(.+)$/, async (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getBaseDir(), filepath);

  if (!isPathInside(getBaseDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    await sendThumbFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get(/^\/api\/review-thumb\/(.+)$/, async (req, res) => {
  const filepath = decodeURIComponent(req.params[0]);
  const fullPath = path.join(getVisBaseDir(), filepath);

  if (!isPathInside(getVisBaseDir(), fullPath)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(fullPath)) {
    await sendThumbFile(res, fullPath);
  } else {
    res.status(404).json({ error: 'File not found' });
  }
});

async function executeOverheatQueueJob({ job, slot, updateProgress }) {
  const task = getClientUploadTask(job.taskId);
  return runWithTaskContext(task, async () => {
    if (isClientUploadReviewReady(task)) {
      markClientUploadReady(task, { source: 'queue-existing-output' });
      return buildCompletedTaskPayload(task, { reusedExistingOutput: true });
    }

    taskStore.updateTask(task.taskId, { state: 'PROCESSING', lastError: null });
    writeClientUploadStatus(task, {
      state: 'recognizing',
      overheatJobId: job.jobId,
      updatedAt: new Date().toISOString()
    });
    updateProgress(1, `正在等待 GPU ${slot.deviceIndex} 过热识别服务`);
    await waitForWorkerReady(`${slot.overheatBaseUrl}/health`, updateProgress, slot.deviceIndex, '过热识别');
    updateProgress(2, `正在 GPU ${slot.deviceIndex} 启动过热识别`);

    try {
      const recognition = await runOverheatRecognition(task.uploadDir, {
        outputDir: task.outputDir,
        overheatInputDir: task.overheatInputDir,
        apiOutputDir: task.apiOutputDir,
        taskId: task.taskId,
        rootName: task.rootName,
        safeRootName: task.safeRootName,
        apiBaseUrl: slot.overheatBaseUrl,
        resumeApiTaskId: job.progressData?.externalTaskId || '',
        onExternalTask: externalTaskId => {
          updateProgress(20, '过热识别服务已接收任务', { externalTaskId });
        },
        onProgress: (progress, message) => updateProgress(progress, message)
      });

      linkClientUploadAdapterArchive(task, recognition.outputDir || task.outputDir);
      prepareTaskVisDirectory(task.outputDir, task.visDir);
      writeClientUploadStatus(task, {
        state: 'ready',
        outputDir: recognition.outputDir || task.outputDir,
        adapterArchiveDir: task.adapterArchiveDir,
        overheatInputDir: recognition.overheatInputDir || task.overheatInputDir,
        apiOutputDir: recognition.apiOutputDir || task.apiOutputDir,
        visDir: task.visDir,
        updatedAt: new Date().toISOString(),
        overheatRecognition: recognition
      });
      taskStore.updateTask(task.taskId, {
        state: 'REVIEW_READY',
        lastError: null,
        metadata: { overheatJobId: job.jobId }
      });
      return buildCompletedTaskPayload(task, {
        overheatRecognition: recognition,
        deviceIndex: slot.deviceIndex
      });
    } catch (err) {
      writeClientUploadStatus(task, {
        state: 'failed',
        error: err.message,
        updatedAt: new Date().toISOString()
      });
      taskStore.updateTask(task.taskId, { state: 'FAILED', lastError: err.message });
      throw err;
    }
  });
}

async function executeDedupQueueJob({ job, slot, updateProgress }) {
  const task = getClientUploadTask(job.taskId);
  return runWithTaskContext(task, async () => {
    if (!isClientUploadReviewReady(task)) {
      throw new Error('过热识别尚未完成，不能启动图像去重');
    }

    prepareTaskVisDirectory(task.outputDir, task.visDir);
    updateProgress(1, `正在等待 GPU ${slot.deviceIndex} 去重识别服务`);
    await waitForWorkerReady(`${slot.dedupBaseUrl}/pipeline/status`, updateProgress, slot.deviceIndex, '去重识别');
    updateProgress(4, `正在检查 GPU ${slot.deviceIndex} 去重服务状态`);
    let status = await fetchDedupPipelineStatus(slot.dedupBaseUrl);
    const resumedPipeline = Boolean(job.progressData?.pipelineStarted);

    if (status.running) {
      updateProgress(6, resumedPipeline ? '正在恢复去重识别任务' : '等待已有去重任务结束');
      status = await waitForDedupPipelineDone(slot.dedupBaseUrl, updateProgress);
    }

    if (!resumedPipeline) {
      const started = await fetchJsonWithTimeout(`${slot.dedupBaseUrl}/pipeline/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          root_folder: task.outputDir,
          use_loftr: false
        })
      }, 30000);
      updateProgress(8, '图像去重任务已启动', {
        pipelineStarted: true,
        pipelineResponse: started
      });
      status = await waitForDedupPipelineDone(slot.dedupBaseUrl, updateProgress);
    } else {
      throwIfDedupStatusFailed(status);
    }

    updateProgress(94, '去重计算完成，正在确认可视化结果');
    const visStatus = await waitForTaskVisStable(updateProgress);
    updateProgress(98, '正在加载去重可视化结果');

    let uploadResult = null;
    try {
      if (!shouldUseImageCdn()) {
        uploadResult = { uploadSkipped: true, reason: 'task-local-images' };
      } else {
      const uploader = createR2Uploader({ rootDir: __dirname, baseDir: task.outputDir });
      uploadResult = await uploader.uploadImagesFromDir(task.visDir, {
        imagePrefix: getTaskScopedCdnPrefix(VIS_CDN_PREFIX),
        thumbPrefix: getTaskScopedCdnPrefix(VIS_THUMB_CDN_PREFIX)
      });
      }
    } catch (err) {
      uploadResult = { uploadSkipped: true, uploadError: err.message };
    }

    const result = {
      taskId: task.taskId,
      deviceIndex: slot.deviceIndex,
      visDir: task.visDir,
      pipelineStatus: status,
      visStatus,
      uploadResult
    };
    writeJsonFile(path.join(task.taskDir, CLIENT_DEDUP_STATUS_FILE), {
      state: 'completed',
      taskId: task.taskId,
      jobId: job.jobId,
      deviceIndex: slot.deviceIndex,
      visDir: task.visDir,
      visStatus,
      completedAt: new Date().toISOString()
    });
    taskStore.updateTask(task.taskId, {
      metadata: { dedupJobId: job.jobId, dedupCompleted: true }
    });
    return result;
  });
}

async function fetchDedupPipelineStatus(apiBaseUrl) {
  return fetchJsonWithTimeout(`${apiBaseUrl}/pipeline/status`, {
    method: 'GET'
  }, 30000);
}

async function waitForDedupPipelineDone(apiBaseUrl, updateProgress) {
  const startedAt = Date.now();
  let lastStatus = null;
  while (Date.now() - startedAt <= DEDUP_API_TIMEOUT_MS) {
    const status = await fetchDedupPipelineStatus(apiBaseUrl);
    lastStatus = status;
    throwIfDedupStatusFailed(status);
    const progress = getDedupPipelineProgress(status);
    updateProgress(progress.percent, progress.message);
    if (!status.running) return status;
    await sleep(DEDUP_API_POLL_INTERVAL_MS);
  }
  throw new Error(`图像去重任务超时，最后状态: ${JSON.stringify(lastStatus)}`);
}

function throwIfDedupStatusFailed(status) {
  const progress = Array.isArray(status?.progress) ? status.progress : [];
  const last = progress[progress.length - 1];
  if (last?.step === '错误') {
    throw new Error(last.message || '图像去重失败');
  }
}

function getDedupPipelineProgress(status) {
  const progress = Array.isArray(status?.progress) ? status.progress : [];
  const last = progress[progress.length - 1];
  let percent = progress.length ? 12 : 8;
  let message = last?.message || '图像去重处理中';
  const stepPercent = {
    标签格式转换: 18,
    编号: 36,
    去重匹配: 36,
    去重统计: 78,
    生成可视化: 90
  };

  for (const item of progress) {
    const text = `${item?.step || ''} ${item?.message || ''}`;
    for (const [name, value] of Object.entries(stepPercent)) {
      if (text.includes(name)) percent = Math.max(percent, value);
    }
  }

  const matching = status?.matchingProgress || [...progress].reverse()
    .find(item => item?.unit === 'pair' && Number.isFinite(Number(item?.total)));
  if (matching) {
    const current = Number(matching.current);
    const total = Number(matching.total);
    if (Number.isFinite(current) && Number.isFinite(total) && total > 0) {
      const safeCurrent = Math.max(0, Math.min(current, total));
      percent = Math.max(percent, 36 + (safeCurrent / total) * 42);
      message = `去重匹配 ${Math.round(safeCurrent)}/${Math.round(total)} 对`;
    }
  }

  if (!status?.running && progress.length) percent = Math.max(percent, 92);
  return { percent, message };
}

async function waitForTaskVisStable(updateProgress) {
  const startedAt = Date.now();
  let lastSignature = '';
  let stableCount = 0;
  while (Date.now() - startedAt <= 10 * 60 * 1000) {
    const status = getVisStatus();
    const signature = `${status.count}:${status.latestMtimeMs}`;
    stableCount = signature === lastSignature ? stableCount + 1 : 1;
    lastSignature = signature;
    updateProgress(
      status.count > 0 ? 96 : 94,
      status.count > 0 ? '正在确认可视化图片已生成' : '正在完成去重收尾'
    );
    if (stableCount >= 3) return status;
    await sleep(2000);
  }
  throw new Error('等待去重可视化结果生成超时');
}

function buildCompletedTaskPayload(task, extra = {}) {
  return {
    ...getActiveDataDirPayload(),
    taskId: task.taskId,
    taskDir: task.taskDir,
    uploadDir: task.uploadDir,
    overheatInputDir: task.overheatInputDir,
    outputDir: task.outputDir,
    defectSummary: getCurrentDefectSummary(),
    ...extra
  };
}

async function waitForWorkerReady(url, updateProgress, deviceIndex, workerName) {
  const startedAt = Date.now();
  const timeoutMs = 10 * 60 * 1000;
  let lastError = null;
  while (Date.now() - startedAt <= timeoutMs) {
    try {
      await fetchJsonWithTimeout(url, { method: 'GET' }, 5000);
      return;
    } catch (err) {
      lastError = err;
      updateProgress(
        1,
        `GPU ${deviceIndex} ${workerName}服务启动中`
      );
      await sleep(3000);
    }
  }
  throw new Error(`GPU ${deviceIndex} ${workerName}服务不可用: ${lastError?.message || '启动超时'}`);
}

function parseGpuDeviceList(value) {
  const devices = String(value || '')
    .split(',')
    .map(item => Number.parseInt(item.trim(), 10))
    .filter(item => Number.isInteger(item) && item >= 0);
  const unique = [...new Set(devices)];
  if (!unique.length) {
    throw new Error('GPU_QUEUE_DEVICES 至少需要配置一张 GPU');
  }
  return unique;
}

function normalizeIdempotencyKey(value) {
  const key = String(value || '').trim();
  if (!key) return '';
  if (key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new Error('无效的幂等键');
  }
  return key;
}

function normalizeClientId(value) {
  const clientId = String(value || '').trim();
  if (!clientId) return '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)) {
    throw new Error('无效的浏览器标识');
  }
  return clientId.toLowerCase();
}

function attachClientTaskOwner(taskId, ownerKey) {
  const updatedTask = taskStore.attachTaskOwner(taskId, ownerKey, PIPELINE_CACHE_VERSION);
  if (!updatedTask || updatedTask.ownerKey !== ownerKey) return updatedTask;

  const manifestPath = path.join(updatedTask.taskDir, CLIENT_UPLOAD_MANIFEST_FILE);
  const manifest = readJsonFile(manifestPath, null);
  if (manifest && (!manifest.ownerKey || manifest.ownerKey === ownerKey)) {
    writeJsonFile(manifestPath, {
      ...manifest,
      schemaVersion: Math.max(3, Number(manifest.schemaVersion || 1)),
      ownerKey: updatedTask.ownerKey,
      pipelineVersion: updatedTask.pipelineVersion,
      updatedAt: new Date().toISOString()
    });
  }
  return updatedTask;
}

function createUuidV7(timestamp = Date.now()) {
  const bytes = crypto.randomBytes(16);
  let time = BigInt(timestamp);
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(time & 0xffn);
    time >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mapLegacyTaskState(state) {
  const normalized = String(state || '').toLowerCase();
  if (normalized === 'ready') return 'REVIEW_READY';
  if (normalized === 'recognizing') return 'PROCESSING';
  if (normalized === 'queued') return 'QUEUED';
  if (normalized === 'failed') return 'FAILED';
  if (normalized === 'uploaded') return 'UPLOADED';
  return 'UPLOADING';
}

function registerExistingClientTasks() {
  if (!fs.existsSync(CLIENT_UPLOAD_ROOT)) return 0;
  let registered = 0;
  for (const entry of fs.readdirSync(CLIENT_UPLOAD_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const taskDir = path.join(CLIENT_UPLOAD_ROOT, entry.name);
    const manifest = readJsonFile(path.join(taskDir, CLIENT_UPLOAD_MANIFEST_FILE), null);
    if (!manifest?.taskId || !Array.isArray(manifest.files)) continue;
    const safeRootName = manifest.safeRootName || sanitizeClientUploadName(manifest.rootName || 'client-folder');
    const status = readJsonFile(path.join(taskDir, CLIENT_UPLOAD_STATUS_FILE), {});
    try {
      taskStore.registerTask({
        taskId: String(manifest.taskId),
        uploadId: String(manifest.uploadId || manifest.taskId),
        contentFingerprint: manifest.contentFingerprint || manifest.manifestHash || String(manifest.taskId),
        ownerKey: manifest.ownerKey || '',
        pipelineVersion: manifest.pipelineVersion || '',
        rootName: manifest.rootName || '',
        safeRootName,
        taskDir,
        state: mapLegacyTaskState(status.state),
        createdAt: manifest.createdAt,
        updatedAt: status.updatedAt || manifest.updatedAt,
        metadata: {
          migratedFromManifest: Number(manifest.schemaVersion || 1) < 2,
          fileCount: manifest.files.length
        }
      });
      registered += 1;
    } catch (err) {
      console.warn(`Failed to register existing task ${manifest.taskId}:`, err.message);
    }
  }
  return registered;
}

const registeredTaskCount = registerExistingClientTasks();
console.log(`Registered client tasks: ${registeredTaskCount}`);
gpuJobQueue.registerHandler('overheat', executeOverheatQueueJob);
gpuJobQueue.registerHandler('dedup', executeDedupQueueJob);
gpuJobQueue.start();

app.listen(PORT, () => {
  console.log(`File server running at http://localhost:${PORT}`);
});
