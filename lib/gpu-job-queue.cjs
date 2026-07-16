const { execFile } = require('child_process');

class GpuJobQueue {
  constructor(options) {
    this.store = options.store;
    const configuredSlots = Array.isArray(options.slots) && options.slots.length
      ? options.slots
      : [{ deviceIndex: Number(options.deviceIndex ?? 0) }];
    this.slots = configuredSlots.map(slot => ({
      ...slot,
      deviceIndex: Number(slot.deviceIndex)
    }));
    this.minFreeMb = Math.max(0, Number(options.minFreeMb ?? 4096));
    this.maxUtilization = Math.max(0, Math.min(100, Number(options.maxUtilization ?? 60)));
    this.pollIntervalMs = Math.max(500, Number(options.pollIntervalMs ?? 2000));
    this.inspectGpu = options.inspectGpu || inspectGpu;
    this.defaultDurationSeconds = {
      overheat: Math.max(1, Number(options.overheatDefaultSeconds ?? 600)),
      dedup: Math.max(1, Number(options.dedupDefaultSeconds ?? 300))
    };
    this.handlers = new Map();
    this.timer = null;
    this.ticking = false;
    this.runningPromises = new Map();
    this.lastGpuSnapshots = new Map();
  }

  registerHandler(type, handler) {
    this.handlers.set(type, handler);
  }

  start() {
    const recovered = this.store.recoverRunningJobs();
    if (recovered) {
      console.warn(`Recovered ${recovered} interrupted GPU job(s)`);
    }
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(err => {
      console.error('GPU queue tick failed:', err);
    }), this.pollIntervalMs);
    this.timer.unref?.();
    this.tick().catch(err => console.error('Initial GPU queue tick failed:', err));
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  enqueue(job) {
    return this.store.enqueueJob(job);
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (!this.store.getNextQueuedJob()) return;
      const runningDevices = new Set(
        this.store.getRunningJobs()
          .map(job => job.assignedDevice)
          .filter(device => device !== null)
      );
      const idleSlots = this.slots.filter(slot => (
        !runningDevices.has(slot.deviceIndex) &&
        !this.runningPromises.has(slot.deviceIndex)
      ));
      const inspected = await Promise.all(idleSlots.map(async slot => ({
        slot,
        gpu: await this.inspectGpu(slot.deviceIndex, this.minFreeMb, this.maxUtilization)
      })));

      for (const item of inspected) {
        this.lastGpuSnapshots.set(item.slot.deviceIndex, item.gpu);
      }

      for (const { slot, gpu } of inspected.filter(item => item.gpu.available)) {
        const next = this.store.getNextQueuedJob();
        if (!next) break;
        const claimed = this.store.claimJob(next.jobId, gpu, slot);
        if (!claimed) continue;
        this.launchClaimedJob(claimed, slot);
      }

      const stillQueued = this.store.getNextQueuedJob();
      const anyRunning = this.store.getRunningJobs().length > 0;
      const anyAvailable = inspected.some(item => item.gpu.available);
      if (stillQueued && !anyRunning && !anyAvailable && inspected.length) {
        const blockedSnapshots = inspected.map(item => item.gpu);
        this.store.updateJob(stillQueued.jobId, {
          gpuBlocked: true,
          gpuSnapshot: { devices: blockedSnapshots },
          progressMessage: buildGpuPoolBlockedMessage(blockedSnapshots)
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  launchClaimedJob(job, slot) {
    const promise = this.runClaimedJob(job, slot)
      .catch(err => console.error(`GPU job ${job.jobId} failed:`, err))
      .finally(() => {
        this.runningPromises.delete(slot.deviceIndex);
        setImmediate(() => this.tick().catch(err => console.error('GPU queue follow-up tick failed:', err)));
      });
    this.runningPromises.set(slot.deviceIndex, promise);
  }

  async runClaimedJob(job, slot) {
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.store.failJob(job.jobId, `No handler registered for job type: ${job.type}`);
      return;
    }

    const updateProgress = (progress, progressMessage, progressData = null) => {
      this.store.updateJob(job.jobId, {
        progress: Math.max(0, Math.min(99, Number(progress || 0))),
        progressMessage,
        ...(progressData ? { progressData } : {})
      });
    };

    try {
      const result = await handler({
        job: this.store.getJob(job.jobId),
        slot,
        updateProgress
      });
      this.store.completeJob(job.jobId, result);
    } catch (err) {
      this.store.failJob(job.jobId, err?.message || String(err));
    }
  }

  getStatus(jobId) {
    const job = this.store.getJob(jobId);
    if (!job) return null;

    const now = Date.now();
    const queuedAtMs = Date.parse(job.queuedAt || job.createdAt) || now;
    const startedAtMs = Date.parse(job.startedAt || '') || 0;
    const finishedAtMs = Date.parse(job.finishedAt || '') || 0;
    const elapsedWaitSeconds = Math.max(0, Math.floor(((startedAtMs || now) - queuedAtMs) / 1000));
    const elapsedRunSeconds = startedAtMs
      ? Math.max(0, Math.floor(((finishedAtMs || now) - startedAtMs) / 1000))
      : 0;
    const runningJobs = this.store.getRunningJobs();
    const runningDevices = new Set(runningJobs.map(item => item.assignedDevice));
    const pool = this.slots.map(slot => {
      const runningJob = runningJobs.find(item => item.assignedDevice === slot.deviceIndex);
      const snapshot = this.lastGpuSnapshots.get(slot.deviceIndex) || null;
      return {
        deviceIndex: slot.deviceIndex,
        runningJobId: runningJob?.jobId || null,
        available: runningJob ? false : (snapshot?.available ?? null),
        reason: runningJob ? 'internal-job' : (snapshot?.reason || 'not-checked'),
        snapshot
      };
    });
    const queuedThrough = this.store.getQueuedJobsThrough(job);
    const queuePosition = job.state === 'queued' ? queuedThrough.length : (job.state === 'running' ? 0 : null);
    const estimatedWaitSeconds = job.state === 'queued'
      ? this.estimateWaitSeconds(job, queuedThrough, runningJobs, pool)
      : null;
    const estimatedRemainingSeconds = job.state === 'running'
      ? this.estimateRemainingSeconds(job, elapsedRunSeconds)
      : null;
    const gpuBlocked = job.state === 'queued' && estimatedWaitSeconds === null;
    const assignedSnapshot = job.assignedDevice === null
      ? null
      : this.lastGpuSnapshots.get(job.assignedDevice) || job.gpuSnapshot;

    return {
      ...job,
      queuePosition,
      jobsAhead: queuePosition === null ? null : Math.max(0, queuePosition - 1),
      elapsedWaitSeconds,
      elapsedRunSeconds,
      estimatedWaitSeconds,
      estimatedRemainingSeconds,
      estimateIsHistorical: this.hasHistory(job.type),
      gpuBlocked,
      gpu: assignedSnapshot,
      gpuPool: pool,
      configuredGpuCount: this.slots.length,
      runningGpuCount: runningDevices.size,
      availableGpuCount: pool.filter(item => item.available === true).length
    };
  }

  estimateWaitSeconds(job, queuedThrough, runningJobs, pool) {
    if (job.state !== 'queued') return null;
    const availability = this.slots.map(slot => {
      const running = runningJobs.find(item => item.assignedDevice === slot.deviceIndex);
      if (running) {
        const expected = this.estimateDurationSeconds(running);
        const elapsed = Math.max(0, (Date.now() - (Date.parse(running.startedAt) || Date.now())) / 1000);
        return Math.max(0, expected - elapsed);
      }
      const slotState = pool.find(item => item.deviceIndex === slot.deviceIndex);
      if (!slotState || slotState.available === null) return 0;
      return slotState.available ? 0 : Number.POSITIVE_INFINITY;
    });

    if (!availability.some(Number.isFinite)) return null;
    for (const queued of queuedThrough) {
      let slotIndex = -1;
      let earliest = Number.POSITIVE_INFINITY;
      availability.forEach((seconds, index) => {
        if (seconds < earliest) {
          earliest = seconds;
          slotIndex = index;
        }
      });
      if (slotIndex < 0 || !Number.isFinite(earliest)) return null;
      if (queued.jobId === job.jobId) return Math.max(0, Math.round(earliest));
      availability[slotIndex] = earliest + this.estimateDurationSeconds(queued);
    }
    return null;
  }

  estimateRemainingSeconds(job, elapsedRunSeconds) {
    const expected = this.estimateDurationSeconds(job);
    const remaining = Math.round(expected - Math.max(0, Number(elapsedRunSeconds || 0)));
    return remaining > 0 ? remaining : null;
  }

  hasHistory(type) {
    return this.store.getRecentSuccessfulJobs(type, 1).length > 0;
  }

  estimateDurationSeconds(job) {
    const history = this.store.getRecentSuccessfulJobs(job.type, 30)
      .map(item => {
        const start = Date.parse(item.startedAt);
        const finish = Date.parse(item.finishedAt);
        const units = Math.max(1, Number(item.workUnits || 1));
        return start && finish > start ? ((finish - start) / 1000) / units : null;
      })
      .filter(value => Number.isFinite(value) && value > 0)
      .sort((a, b) => a - b);

    if (!history.length) {
      return this.defaultDurationSeconds[job.type] || 300;
    }
    const middle = Math.floor(history.length / 2);
    const secondsPerUnit = history.length % 2
      ? history[middle]
      : (history[middle - 1] + history[middle]) / 2;
    return secondsPerUnit * Math.max(1, Number(job.workUnits || 1));
  }
}

function buildGpuPoolBlockedMessage(snapshots) {
  const details = snapshots.map(snapshot => (
    `GPU ${snapshot.deviceIndex}: ${snapshot.reason || '不可用'}`
  )).join('，');
  return `等待可用 GPU（${details}）`;
}

function inspectGpu(deviceIndex, minFreeMb, maxUtilization) {
  return new Promise(resolve => {
    execFile('nvidia-smi', [
      '--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu',
      '--format=csv,noheader,nounits'
    ], { timeout: 10000 }, (error, stdout, stderr) => {
      const checkedAt = new Date().toISOString();
      if (error) {
        resolve({
          available: false,
          deviceIndex,
          checkedAt,
          reason: 'status-unavailable',
          message: `无法读取 GPU 状态，暂缓调度：${String(stderr || error.message).trim()}`
        });
        return;
      }

      const row = String(stdout || '').split(/\r?\n/)
        .map(line => line.split(',').map(value => value.trim()))
        .find(values => Number(values[0]) === deviceIndex);
      if (!row) {
        resolve({
          available: false,
          deviceIndex,
          checkedAt,
          reason: 'device-not-found',
          message: `未找到 GPU ${deviceIndex}，暂缓调度`
        });
        return;
      }

      const snapshot = {
        deviceIndex,
        name: row[1],
        totalMemoryMb: Number(row[2]),
        usedMemoryMb: Number(row[3]),
        freeMemoryMb: Number(row[4]),
        utilizationPercent: Number(row[5]),
        minFreeMb,
        maxUtilization,
        checkedAt
      };
      const enoughMemory = Number.isFinite(snapshot.freeMemoryMb) && snapshot.freeMemoryMb >= minFreeMb;
      const lowUtilization = Number.isFinite(snapshot.utilizationPercent) && snapshot.utilizationPercent <= maxUtilization;
      snapshot.available = enoughMemory && lowUtilization;
      snapshot.reason = snapshot.available
        ? 'available'
        : (!enoughMemory ? 'insufficient-memory' : 'high-utilization');
      snapshot.message = snapshot.available
        ? `GPU ${deviceIndex} 可用`
        : `等待 GPU ${deviceIndex} 空闲（空闲显存 ${snapshot.freeMemoryMb} MB，利用率 ${snapshot.utilizationPercent}%）`;
      resolve(snapshot);
    });
  });
}

module.exports = {
  GpuJobQueue,
  inspectGpu
};
