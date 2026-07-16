const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

class TaskStore {
  constructor(databasePath) {
    this.databasePath = path.resolve(databasePath);
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    this.db = new DatabaseSync(this.databasePath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        upload_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT UNIQUE,
        content_fingerprint TEXT NOT NULL,
        owner_key TEXT NOT NULL DEFAULT '',
        pipeline_version TEXT NOT NULL DEFAULT '',
        root_name TEXT NOT NULL,
        safe_root_name TEXT NOT NULL,
        task_dir TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        last_error TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_fingerprint
        ON tasks(content_fingerprint, created_at DESC);

      CREATE TABLE IF NOT EXISTS gpu_jobs (
        job_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        state TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        work_units INTEGER NOT NULL DEFAULT 1,
        progress REAL NOT NULL DEFAULT 0,
        progress_message TEXT NOT NULL DEFAULT '',
        progress_data_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        error TEXT,
        gpu_blocked INTEGER NOT NULL DEFAULT 0,
        gpu_snapshot_json TEXT,
        assigned_device INTEGER,
        worker_json TEXT,
        created_at TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_gpu_jobs_queue
        ON gpu_jobs(state, priority DESC, queued_at ASC, job_id ASC);

      CREATE INDEX IF NOT EXISTS idx_gpu_jobs_task
        ON gpu_jobs(task_id, created_at DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_gpu_jobs_active_type
        ON gpu_jobs(task_id, type)
        WHERE state IN ('queued', 'running');
    `);

    this.ensureColumn('gpu_jobs', 'assigned_device', 'INTEGER');
    this.ensureColumn('gpu_jobs', 'worker_json', 'TEXT');
    this.ensureColumn('tasks', 'owner_key', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('tasks', 'pipeline_version', "TEXT NOT NULL DEFAULT ''");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_owner_fingerprint
        ON tasks(owner_key, content_fingerprint, pipeline_version, root_name, created_at DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_gpu_jobs_running_device
        ON gpu_jobs(assigned_device)
        WHERE state = 'running' AND assigned_device IS NOT NULL;
    `);
  }

  ensureColumn(tableName, columnName, definition) {
    const columns = new Set(
      this.db.prepare(`PRAGMA table_info(${tableName})`).all().map(row => row.name)
    );
    if (!columns.has(columnName)) {
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
    }
  }

  createTask(task) {
    const now = task.createdAt || new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tasks (
        task_id, upload_id, idempotency_key, content_fingerprint,
        owner_key, pipeline_version, root_name, safe_root_name, task_dir, state, last_error,
        metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.taskId,
      task.uploadId,
      task.idempotencyKey || null,
      task.contentFingerprint,
      task.ownerKey || '',
      task.pipelineVersion || '',
      task.rootName || '',
      task.safeRootName,
      path.resolve(task.taskDir),
      task.state || 'UPLOADING',
      task.lastError || null,
      stringifyJson(task.metadata || {}),
      now,
      task.updatedAt || now
    );
    return this.getTask(task.taskId);
  }

  registerTask(task) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO tasks (
        task_id, upload_id, idempotency_key, content_fingerprint,
        owner_key, pipeline_version, root_name, safe_root_name, task_dir, state, last_error,
        metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        upload_id = excluded.upload_id,
        content_fingerprint = excluded.content_fingerprint,
        owner_key = CASE WHEN tasks.owner_key = '' THEN excluded.owner_key ELSE tasks.owner_key END,
        pipeline_version = CASE WHEN tasks.pipeline_version = '' THEN excluded.pipeline_version ELSE tasks.pipeline_version END,
        root_name = excluded.root_name,
        safe_root_name = excluded.safe_root_name,
        task_dir = excluded.task_dir,
        state = CASE
          WHEN tasks.state IN ('QUEUED', 'PROCESSING') THEN tasks.state
          ELSE excluded.state
        END,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      task.taskId,
      task.uploadId || task.taskId,
      task.idempotencyKey || null,
      task.contentFingerprint || task.taskId,
      task.ownerKey || '',
      task.pipelineVersion || '',
      task.rootName || '',
      task.safeRootName,
      path.resolve(task.taskDir),
      task.state || 'UPLOADING',
      task.lastError || null,
      stringifyJson(task.metadata || {}),
      task.createdAt || now,
      task.updatedAt || now
    );
    return this.getTask(task.taskId);
  }

  getTask(identifier) {
    const row = this.db.prepare(`
      SELECT * FROM tasks WHERE task_id = ? OR upload_id = ? LIMIT 1
    `).get(identifier, identifier);
    return mapTask(row);
  }

  getTaskByIdempotencyKey(key) {
    if (!key) return null;
    return mapTask(this.db.prepare(
      'SELECT * FROM tasks WHERE idempotency_key = ? LIMIT 1'
    ).get(key));
  }

  getTaskByOwnerFingerprint(ownerKey, contentFingerprint, pipelineVersion, rootName) {
    if (!ownerKey || !contentFingerprint || !pipelineVersion) return null;
    return mapTask(this.db.prepare(`
      SELECT * FROM tasks
      WHERE owner_key = ? AND content_fingerprint = ?
        AND pipeline_version = ? AND root_name = ?
      ORDER BY updated_at DESC, created_at DESC
      LIMIT 1
    `).get(ownerKey, contentFingerprint, pipelineVersion, rootName || ''));
  }

  attachTaskOwner(taskId, ownerKey, pipelineVersion) {
    if (!taskId || !ownerKey || !pipelineVersion) return this.getTask(taskId);
    this.db.prepare(`
      UPDATE tasks SET
        owner_key = CASE WHEN owner_key = '' OR owner_key = ? THEN ? ELSE owner_key END,
        pipeline_version = CASE WHEN pipeline_version = '' THEN ? ELSE pipeline_version END,
        updated_at = ?
      WHERE task_id = ?
    `).run(ownerKey, ownerKey, pipelineVersion, new Date().toISOString(), taskId);
    return this.getTask(taskId);
  }

  updateTask(taskId, patch = {}) {
    const current = this.getTask(taskId);
    if (!current) throw new Error(`Task not found: ${taskId}`);

    const metadata = patch.metadata
      ? { ...current.metadata, ...patch.metadata }
      : current.metadata;
    this.db.prepare(`
      UPDATE tasks SET
        state = ?,
        last_error = ?,
        metadata_json = ?,
        updated_at = ?
      WHERE task_id = ?
    `).run(
      patch.state || current.state,
      Object.prototype.hasOwnProperty.call(patch, 'lastError') ? patch.lastError : current.lastError,
      stringifyJson(metadata),
      patch.updatedAt || new Date().toISOString(),
      taskId
    );
    return this.getTask(taskId);
  }

  enqueueJob(job) {
    const active = this.getActiveJob(job.taskId, job.type);
    if (active) return { job: active, reused: true };

    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO gpu_jobs (
        job_id, task_id, type, state, priority, work_units,
        progress, progress_message, progress_data_json,
        created_at, queued_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(
      job.jobId,
      job.taskId,
      job.type,
      Number(job.priority || 0),
      Math.max(1, Number(job.workUnits || 1)),
      job.progressMessage || '等待 GPU 调度',
      stringifyJson(job.progressData || {}),
      now,
      now,
      now
    );
    return { job: this.getJob(job.jobId), reused: false };
  }

  getJob(jobId) {
    return mapJob(this.db.prepare('SELECT * FROM gpu_jobs WHERE job_id = ?').get(jobId));
  }

  getActiveJob(taskId, type) {
    return mapJob(this.db.prepare(`
      SELECT * FROM gpu_jobs
      WHERE task_id = ? AND type = ? AND state IN ('queued', 'running')
      ORDER BY created_at DESC LIMIT 1
    `).get(taskId, type));
  }

  getLatestJob(taskId, type = '') {
    const row = type
      ? this.db.prepare(`
          SELECT * FROM gpu_jobs WHERE task_id = ? AND type = ?
          ORDER BY created_at DESC LIMIT 1
        `).get(taskId, type)
      : this.db.prepare(`
          SELECT * FROM gpu_jobs WHERE task_id = ?
          ORDER BY created_at DESC LIMIT 1
        `).get(taskId);
    return mapJob(row);
  }

  getLatestSuccessfulJob(taskId, type) {
    return mapJob(this.db.prepare(`
      SELECT * FROM gpu_jobs
      WHERE task_id = ? AND type = ? AND state = 'succeeded'
      ORDER BY finished_at DESC, created_at DESC LIMIT 1
    `).get(taskId, type));
  }

  getRunningJob() {
    return mapJob(this.db.prepare(`
      SELECT * FROM gpu_jobs WHERE state = 'running'
      ORDER BY started_at ASC LIMIT 1
    `).get());
  }

  getRunningJobs() {
    return this.db.prepare(`
      SELECT * FROM gpu_jobs WHERE state = 'running'
      ORDER BY started_at ASC, job_id ASC
    `).all().map(mapJob);
  }

  getRunningJobForDevice(deviceIndex) {
    return mapJob(this.db.prepare(`
      SELECT * FROM gpu_jobs
      WHERE state = 'running' AND assigned_device = ?
      ORDER BY started_at ASC LIMIT 1
    `).get(Number(deviceIndex)));
  }

  getNextQueuedJob() {
    return mapJob(this.db.prepare(`
      SELECT * FROM gpu_jobs WHERE state = 'queued'
      ORDER BY priority DESC, queued_at ASC, job_id ASC LIMIT 1
    `).get());
  }

  getQueuedJobsThrough(job) {
    if (!job || job.state !== 'queued') return [];
    return this.db.prepare(`
      SELECT * FROM gpu_jobs
      WHERE state = 'queued' AND (
        priority > ? OR
        (priority = ? AND queued_at < ?) OR
        (priority = ? AND queued_at = ? AND job_id <= ?)
      )
      ORDER BY priority DESC, queued_at ASC, job_id ASC
    `).all(
      job.priority,
      job.priority,
      job.queuedAt,
      job.priority,
      job.queuedAt,
      job.jobId
    ).map(mapJob);
  }

  getRecentSuccessfulJobs(type, limit = 30) {
    return this.db.prepare(`
      SELECT * FROM gpu_jobs
      WHERE type = ? AND state = 'succeeded' AND started_at IS NOT NULL AND finished_at IS NOT NULL
      ORDER BY finished_at DESC LIMIT ?
    `).all(type, Math.max(1, Number(limit))).map(mapJob);
  }

  claimJob(jobId, gpuSnapshot, worker) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE gpu_jobs SET
        state = 'running', started_at = COALESCE(started_at, ?),
        updated_at = ?, gpu_blocked = 0, gpu_snapshot_json = ?,
        assigned_device = ?, worker_json = ?
      WHERE job_id = ? AND state = 'queued'
    `).run(
      now,
      now,
      stringifyJson(gpuSnapshot || {}),
      Number(worker.deviceIndex),
      stringifyJson(worker || {}),
      jobId
    );
    return Number(result.changes || 0) === 1 ? this.getJob(jobId) : null;
  }

  updateJob(jobId, patch = {}) {
    const current = this.getJob(jobId);
    if (!current) throw new Error(`Job not found: ${jobId}`);
    const progressData = patch.progressData
      ? { ...current.progressData, ...patch.progressData }
      : current.progressData;
    const gpuSnapshot = Object.prototype.hasOwnProperty.call(patch, 'gpuSnapshot')
      ? patch.gpuSnapshot
      : current.gpuSnapshot;

    this.db.prepare(`
      UPDATE gpu_jobs SET
        progress = ?, progress_message = ?, progress_data_json = ?,
        gpu_blocked = ?, gpu_snapshot_json = ?, updated_at = ?
      WHERE job_id = ?
    `).run(
      Object.prototype.hasOwnProperty.call(patch, 'progress') ? Number(patch.progress) : current.progress,
      Object.prototype.hasOwnProperty.call(patch, 'progressMessage') ? String(patch.progressMessage || '') : current.progressMessage,
      stringifyJson(progressData),
      Object.prototype.hasOwnProperty.call(patch, 'gpuBlocked') ? (patch.gpuBlocked ? 1 : 0) : (current.gpuBlocked ? 1 : 0),
      gpuSnapshot ? stringifyJson(gpuSnapshot) : null,
      new Date().toISOString(),
      jobId
    );
    return this.getJob(jobId);
  }

  completeJob(jobId, result) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE gpu_jobs SET
        state = 'succeeded', progress = 100, progress_message = '已完成',
        result_json = ?, error = NULL, gpu_blocked = 0,
        finished_at = ?, updated_at = ?
      WHERE job_id = ?
    `).run(stringifyJson(result || {}), now, now, jobId);
    return this.getJob(jobId);
  }

  failJob(jobId, error) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE gpu_jobs SET
        state = 'failed', progress_message = '处理失败', error = ?,
        gpu_blocked = 0, finished_at = ?, updated_at = ?
      WHERE job_id = ?
    `).run(String(error || 'Unknown job error'), now, now, jobId);
    return this.getJob(jobId);
  }

  recoverRunningJobs() {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE gpu_jobs SET
        state = 'queued', queued_at = ?, progress_message = '服务重启，正在恢复任务',
        progress_data_json = '{}', assigned_device = NULL, worker_json = NULL,
        started_at = NULL, updated_at = ?
      WHERE state = 'running'
    `).run(now, now);
    return Number(result.changes || 0);
  }
}

function mapTask(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    uploadId: row.upload_id,
    idempotencyKey: row.idempotency_key || '',
    contentFingerprint: row.content_fingerprint,
    ownerKey: row.owner_key || '',
    pipelineVersion: row.pipeline_version || '',
    rootName: row.root_name,
    safeRootName: row.safe_root_name,
    taskDir: row.task_dir,
    state: row.state,
    lastError: row.last_error || '',
    metadata: parseJson(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapJob(row) {
  if (!row) return null;
  return {
    jobId: row.job_id,
    taskId: row.task_id,
    type: row.type,
    state: row.state,
    priority: Number(row.priority || 0),
    workUnits: Number(row.work_units || 1),
    progress: Number(row.progress || 0),
    progressMessage: row.progress_message || '',
    progressData: parseJson(row.progress_data_json, {}),
    result: parseJson(row.result_json, null),
    error: row.error || '',
    gpuBlocked: Boolean(row.gpu_blocked),
    gpuSnapshot: parseJson(row.gpu_snapshot_json, null),
    assignedDevice: row.assigned_device === null || row.assigned_device === undefined
      ? null
      : Number(row.assigned_device),
    worker: parseJson(row.worker_json, null),
    createdAt: row.created_at,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at
  };
}

function stringifyJson(value) {
  return JSON.stringify(value ?? null);
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch (_err) {
    return fallback;
  }
}

module.exports = {
  TaskStore
};
