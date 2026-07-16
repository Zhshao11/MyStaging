<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import LeftPanel from './components/LeftPanel.vue'
import MiddlePanel from './components/MiddlePanel.vue'
import RightPanel from './components/RightPanel.vue'
import config from './config.js'
import { clearActiveTaskId, getActiveTaskId, setActiveTaskId, withActiveTaskId } from './task-context.js'

const selectedImage = ref(null)
const leftPanelRef = ref(null)
const middlePanelRef = ref(null)
const currentPage = ref('results')
const isReviewPage = computed(() => currentPage.value !== 'results')
const reviewDetail = ref(null)
const activeShapeId = ref(-1)
const activeDedupRow = ref(null)
const dedupChoicePatch = ref(null)
const dedupNavigationCommand = ref(null)
const currentReviewImage = ref(null)
const currentReviewEndpoint = ref('review-detail')
const missedCaptureActive = ref(false)
const reviewRequestId = ref(0)
const pendingShapeHighlight = ref(null)
const pendingDedupReviewTarget = ref(null)
const imageFilterMode = ref('defect')
const rightPanelHidden = ref(false)
const systemEntered = ref(false)
const entryDataDir = ref('')
const defaultDataDir = ref('')
const entryError = ref('')
const entryLoading = ref(false)
const entryPicking = ref(false)
const folderInputRef = ref(null)
const entryUploadRoot = ref('')
const entryUploadTotal = ref(0)
const entryUploadDone = ref(0)
const entryUploadCurrent = ref('')
const entryUploadStage = ref('idle')
const entryQueueJob = ref(null)
const noOverheatNoticeVisible = ref(false)
const API_BASE = config.apiBase
const ALLOW_LEGACY_SHARED_DATA = import.meta.env.VITE_ALLOW_LEGACY_SHARED_DATA === 'true'
const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024
const UPLOAD_CONCURRENCY = 8
const UPLOAD_RETRY_LIMIT = 3
const UPLOAD_SESSION_TIMEOUT_MS = 15 * 1000
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1000
const IGNORED_UPLOAD_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const VALID_HISTORY_PAGES = new Set(['results', 'overheat', 'dedup'])
let restoringHistoryState = false
let entryQueuePolling = true
const entryBusyText = computed(() => {
  if (!entryLoading.value) return '选择文件夹进入系统'
  if (entryUploadStage.value === 'checking') {
    return '检查上传状态...'
  }
  if (entryUploadStage.value === 'ready') {
    return '已存在，正在进入系统...'
  }
  if (entryUploadStage.value === 'recognizing') {
    return '过热识别处理中...'
  }
  if (entryUploadStage.value === 'queued') {
    return '过热识别排队中...'
  }
  if (entryUploadTotal.value > 0) {
    return `上传中 ${entryUploadDone.value}/${entryUploadTotal.value}`
  }
  return '处理中...'
})
const entryQueueTitle = computed(() => {
  const job = entryQueueJob.value
  if (!job) return ''
  if (job.state === 'running') return job.progressMessage || '过热识别处理中'
  if (job.gpuBlocked) return '过热识别排队中，等待 GPU 空闲'
  return '过热识别排队中'
})
const entryQueueDetails = computed(() => {
  const job = entryQueueJob.value
  if (!job) return []
  const details = []
  if (job.state === 'queued' && Number.isFinite(Number(job.queuePosition))) {
    details.push(`当前第 ${job.queuePosition} 位`)
  }
  if (job.state === 'running' && job.assignedDevice !== null && job.assignedDevice !== undefined) {
    details.push(`使用 GPU ${job.assignedDevice}`)
    details.push(`已处理 ${formatDuration(job.elapsedRunSeconds)}`)
  }
  if (Number(job.configuredGpuCount) > 1) {
    details.push(`GPU 槽 ${job.runningGpuCount || 0}/${job.configuredGpuCount} 使用中`)
  }
  if (job.gpuBlocked) {
    details.push('等待 GPU 空闲，暂时无法估算')
  } else if (job.state === 'queued' && Number(job.estimatedWaitSeconds) > 0) {
    details.push(`预计等待 ${formatDuration(job.estimatedWaitSeconds)}`)
  } else if (job.state === 'queued' && Number(job.estimatedWaitSeconds) === 0) {
    details.push('即将分配 GPU')
  } else if (job.state === 'running' && Number(job.estimatedRemainingSeconds) > 0) {
    details.push(`预计处理还需 ${formatDuration(job.estimatedRemainingSeconds)}`)
  }
  return details
})

function onSelectImage(img) {
  selectedImage.value = img
  if (middlePanelRef.value) {
    middlePanelRef.value.setImage(img)
  }

  loadReviewDetail(img, 'review-detail')
  pushHistoryState({
    page: currentPage.value,
    imagePath: img.path,
    imageKind: 'tree'
  })
}

function onSelectVisImage(img) {
  if (middlePanelRef.value) {
    middlePanelRef.value.setImage(img)
  }

  if (currentPage.value === 'dedup') {
    loadReviewDetail(img, 'vis-review-detail')
  } else {
    reviewDetail.value = null
    activeShapeId.value = -1
    missedCaptureActive.value = false
  }

  pushHistoryState({
    page: currentPage.value,
    imagePath: img.path,
    imageKind: 'vis'
  })
}

function normalizeHistoryPage(page) {
  return VALID_HISTORY_PAGES.has(page) ? page : 'results'
}

function createHistorySnapshot(overrides = {}) {
  const page = normalizeHistoryPage(overrides.page || currentPage.value)
  const fallbackImagePath = currentReviewImage.value?.path || selectedImage.value?.path || ''
  const imageKind = overrides.imageKind || (currentReviewEndpoint.value === 'vis-review-detail' ? 'vis' : 'tree')

  return {
    systemEntered: overrides.systemEntered ?? systemEntered.value,
    page,
    imagePath: overrides.imagePath ?? fallbackImagePath,
    imageKind: imageKind === 'vis' ? 'vis' : 'tree'
  }
}

function buildHistoryUrl(snapshot) {
  const url = new URL(window.location.href)
  if (!snapshot.systemEntered) {
    url.hash = ''
    return `${url.pathname}${url.search}${url.hash}`
  }

  const params = new URLSearchParams()
  params.set('page', normalizeHistoryPage(snapshot.page))
  if (snapshot.imagePath) params.set('image', snapshot.imagePath)
  if (snapshot.imageKind === 'vis') params.set('kind', 'vis')
  url.hash = params.toString()
  return `${url.pathname}${url.search}${url.hash}`
}

function parseHistoryLocation() {
  const rawHash = window.location.hash.replace(/^#/, '')
  const params = new URLSearchParams(rawHash)
  const page = params.get('page')

  if (!page || page === 'entry') {
    return {
      systemEntered: false,
      page: 'results',
      imagePath: '',
      imageKind: 'tree'
    }
  }

  const normalizedPage = normalizeHistoryPage(page)
  const imageKind = params.get('kind') === 'vis' || normalizedPage === 'dedup' ? 'vis' : 'tree'

  return {
    systemEntered: true,
    page: normalizedPage,
    imagePath: params.get('image') || '',
    imageKind
  }
}

function historyStateKey(snapshot) {
  return [
    snapshot.systemEntered ? 'system' : 'entry',
    normalizeHistoryPage(snapshot.page),
    snapshot.imageKind,
    snapshot.imagePath || ''
  ].join('|')
}

function writeHistoryState(snapshot, mode = 'push') {
  if (restoringHistoryState || typeof window === 'undefined') return

  const nextState = createHistorySnapshot(snapshot)
  const url = buildHistoryUrl(nextState)
  const currentState = window.history.state?.reviewNav
  const isSameState = currentState && historyStateKey(currentState) === historyStateKey(nextState)

  if (mode === 'replace' || isSameState) {
    window.history.replaceState({ reviewNav: nextState }, '', url)
    return
  }

  window.history.pushState({ reviewNav: nextState }, '', url)
}

function replaceHistoryState(snapshot = {}) {
  writeHistoryState(snapshot, 'replace')
}

function pushHistoryState(snapshot = {}) {
  writeHistoryState({
    systemEntered: true,
    ...snapshot
  }, 'push')
}

function pushEnteredSystemHistory() {
  pushHistoryState({
    page: currentPage.value,
    imagePath: '',
    imageKind: currentPage.value === 'dedup' ? 'vis' : 'tree'
  })
}

async function restoreImageFromHistory(snapshot) {
  if (!snapshot.imagePath) return

  await nextTick()
  if (snapshot.imageKind === 'vis') {
    await leftPanelRef.value?.selectVisImageByPath?.(snapshot.imagePath)
    return
  }

  await leftPanelRef.value?.selectImageByPathAsync?.(snapshot.imagePath)
}

async function applyHistorySnapshot(snapshot) {
  restoringHistoryState = true

  try {
    if (!snapshot.systemEntered) {
      systemEntered.value = false
      resetReviewState('review-detail')
      return
    }

    systemEntered.value = true
    const page = normalizeHistoryPage(snapshot.page)
    currentPage.value = page
    resetReviewState(page === 'dedup' ? 'vis-review-detail' : 'review-detail')
    await restoreImageFromHistory({
      ...snapshot,
      page
    })
  } finally {
    window.setTimeout(() => {
      restoringHistoryState = false
    }, 0)
  }
}

function handleHistoryPop(event) {
  const snapshot = event.state?.reviewNav || parseHistoryLocation()
  applyHistorySnapshot(snapshot)
}

function initializeHistory() {
  const snapshot = parseHistoryLocation()
  replaceHistoryState(snapshot)
  if (snapshot.systemEntered) {
    applyHistorySnapshot(snapshot)
  }
  window.addEventListener('popstate', handleHistoryPop)
}

async function loadReviewDetail(img, endpoint) {
  if (!img?.path) {
    reviewDetail.value = null
    return
  }

  const requestId = reviewRequestId.value + 1
  reviewRequestId.value = requestId
  currentReviewImage.value = img
  currentReviewEndpoint.value = endpoint
  activeShapeId.value = -1
  activeDedupRow.value = null
  missedCaptureActive.value = false
  reviewDetail.value = null

  try {
    const res = await fetch(`${API_BASE}/api/${endpoint}/${encodeURIComponent(img.path)}`, {
      cache: 'no-store'
    })
    if (requestId !== reviewRequestId.value) return
    if (!res.ok) {
      reviewDetail.value = null
      return
    }
    const data = await res.json()
    if (requestId !== reviewRequestId.value) return
    reviewDetail.value = data
    preloadAdjacentReviewImages(img.path)
    if (data?.reviewType === 'dedup' && Array.isArray(data.dedupRows)) {
      const pendingTarget = pendingDedupReviewTarget.value
      const pendingRow = pendingTarget?.visPath === data.visPath
        ? data.dedupRows.find(row => row.id === pendingTarget.rowId)
        : null
      activeDedupRow.value = pendingRow || data.dedupRows[0] || null
      if (pendingTarget?.visPath === data.visPath) {
        pendingDedupReviewTarget.value = null
      }
    }
    if (
      pendingShapeHighlight.value &&
      pendingShapeHighlight.value.path === data?.sourcePath
    ) {
      activeShapeId.value = pendingShapeHighlight.value.shapeId
      pendingShapeHighlight.value = null
    }
  } catch (err) {
    if (requestId !== reviewRequestId.value) return
    reviewDetail.value = null
  }
}

async function preloadAdjacentReviewImages(imagePath) {
  if (!imagePath || currentReviewEndpoint.value !== 'review-detail') return

  try {
    const res = await fetch(
      `${API_BASE}/api/preload-review-images/${encodeURIComponent(imagePath)}?mode=${encodeURIComponent(imageFilterMode.value)}`,
      { cache: 'no-store' }
    )
    if (!res.ok) return
    const data = await res.json()
    const urls = Array.isArray(data.images)
      ? data.images.map(item => item.imageUrl).filter(Boolean)
      : []
    scheduleImagePreload(urls)
  } catch (_err) {
    // Preloading is best effort only.
  }
}

function scheduleImagePreload(urls) {
  if (!urls.length) return
  const run = () => {
    urls.forEach(url => {
      const image = new Image()
      image.decoding = 'async'
      image.src = getAssetUrl(url)
    })
  }

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(run, { timeout: 1200 })
  } else {
    window.setTimeout(run, 300)
  }
}

function getAssetUrl(url) {
  if (!url) return ''
  if (/^https?:\/\//.test(url)) return url
  return `${API_BASE}${withActiveTaskId(url)}`
}

function resetReviewState(endpoint) {
  reviewRequestId.value += 1
  selectedImage.value = null
  reviewDetail.value = null
  activeShapeId.value = -1
  activeDedupRow.value = null
  currentReviewImage.value = null
  currentReviewEndpoint.value = endpoint
  missedCaptureActive.value = false
  leftPanelRef.value?.clearSelection?.()
  if (middlePanelRef.value) {
    middlePanelRef.value.setImage(null)
  }
}

function startOverheatReview() {
  currentPage.value = 'overheat'
  resetReviewState('review-detail')
  pushHistoryState({ page: 'overheat', imagePath: '', imageKind: 'tree' })
}

function startDedupReview() {
  currentPage.value = 'dedup'
  resetReviewState('vis-review-detail')
  pushHistoryState({ page: 'dedup', imagePath: '', imageKind: 'vis' })
}

function showResults() {
  reviewRequestId.value += 1
  currentPage.value = 'results'
  reviewDetail.value = null
  activeShapeId.value = -1
  activeDedupRow.value = null
  currentReviewImage.value = null
  currentReviewEndpoint.value = 'review-detail'
  missedCaptureActive.value = false
  if (middlePanelRef.value) {
    middlePanelRef.value.setImage(selectedImage.value)
  }
  if (selectedImage.value) {
    loadReviewDetail(selectedImage.value, 'review-detail')
  }
  pushHistoryState({
    page: 'results',
    imagePath: selectedImage.value?.path || '',
    imageKind: 'tree'
  })
}

function highlightShape(shapeId) {
  activeShapeId.value = shapeId
}

function setActiveDedupRow(row) {
  activeDedupRow.value = row || null
}

function setDedupChoice(choice) {
  if (!activeDedupRow.value) return
  dedupChoicePatch.value = {
    id: activeDedupRow.value.id,
    choice,
    seq: Date.now()
  }
}

function moveDedup(direction) {
  dedupNavigationCommand.value = {
    direction,
    seq: Date.now()
  }
}

function selectDefectImage(defect) {
  if (!defect?.imagePath) return
  pendingShapeHighlight.value = {
    path: defect.imagePath,
    shapeId: typeof defect.shapeId === 'number' ? defect.shapeId : -1
  }
  const img = leftPanelRef.value?.selectImageByPath(defect.imagePath)
  if (img) {
    activeShapeId.value = pendingShapeHighlight.value.shapeId
    currentReviewEndpoint.value = 'review-detail'
  } else {
    pendingShapeHighlight.value = null
  }
}

function locateReviewItem(item) {
  if (!item?.imagePath) return
  pendingShapeHighlight.value = {
    path: item.imagePath,
    shapeId: typeof item.shapeId === 'number' ? item.shapeId : Number(item.shapeId)
  }
  const img = leftPanelRef.value?.selectImageByPath(item.imagePath)
  if (img) {
    activeShapeId.value = Number.isFinite(pendingShapeHighlight.value.shapeId)
      ? pendingShapeHighlight.value.shapeId
      : -1
    currentReviewEndpoint.value = 'review-detail'
  } else {
    pendingShapeHighlight.value = null
  }
}

function refreshReviewProgress() {
  leftPanelRef.value?.refreshReviewProgress?.()
}

function refreshDedupReviewProgress() {
  leftPanelRef.value?.refreshDedupReviewProgress?.()
}

async function locateDedupReviewItem(item) {
  if (!item?.visPath) return false
  pendingDedupReviewTarget.value = {
    visPath: item.visPath,
    rowId: item.rowId || ''
  }
  const selected = await leftPanelRef.value?.selectVisImageByPath?.(item.visPath)
  if (!selected) {
    pendingDedupReviewTarget.value = null
    return false
  }
  return true
}

async function refreshCurrentResultVisualization() {
  const image = currentReviewImage.value
  if (!image?.path || currentReviewEndpoint.value !== 'review-detail') return

  const imagePath = image.path
  const preservedShapeId = activeShapeId.value
  await loadReviewDetail(image, 'review-detail')

  if (
    preservedShapeId >= 0 &&
    currentReviewImage.value?.path === imagePath &&
    reviewDetail.value?.shapes?.some(shape => shape.id === preservedShapeId)
  ) {
    activeShapeId.value = preservedShapeId
  }
}

function startMissedCapture() {
  if (!reviewDetail.value) return
  missedCaptureActive.value = true
}

function stopMissedCapture() {
  missedCaptureActive.value = false
}

function hideRightPanel() {
  rightPanelHidden.value = true
}

function showRightPanel() {
  rightPanelHidden.value = false
}

async function loadEntryDataDir() {
  try {
    const res = await fetch(`${API_BASE}/api/data-dir`)
    if (!res.ok) return
    const data = await res.json()
    defaultDataDir.value = data.dataDir || ''
    if (!entryDataDir.value) entryDataDir.value = defaultDataDir.value
  } catch (_err) {
    defaultDataDir.value = ''
  }
}

async function pickDataDir() {
  if (entryLoading.value) return
  entryError.value = ''

  if (!folderInputRef.value) {
    entryError.value = '当前浏览器不支持选择本机文件夹'
    return
  }

  folderInputRef.value.value = ''
  folderInputRef.value.click()
}

function reselectDataDir() {
  noOverheatNoticeVisible.value = false
  pickDataDir()
}

async function fetchCurrentDefectSummary() {
  const res = await fetch(`${API_BASE}/api/defect-summary`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || '读取缺陷统计失败')
  }
  return data
}

async function maybeShowNoOverheatNotice(summary = null) {
  let currentSummary = summary
  if (!currentSummary || typeof currentSummary !== 'object') {
    currentSummary = await fetchCurrentDefectSummary().catch(() => null)
  }
  const defectCount = Number(currentSummary?.defectCount ?? currentSummary?.overheatCount)
  noOverheatNoticeVisible.value = Number.isFinite(defectCount) && defectCount <= 0
}

function closeNoOverheatNotice() {
  noOverheatNoticeVisible.value = false
}

function switchReviewFolderFromNotice() {
  noOverheatNoticeVisible.value = false
  reselectDataDir()
}

function getSelectedFolderRoot(files) {
  const firstPath = files[0]?.webkitRelativePath || files[0]?.name || 'client-folder'
  return firstPath.split(/[\\/]+/).filter(Boolean)[0] || 'client-folder'
}

function getUploadRelativePath(file, rootName) {
  const originalPath = file.webkitRelativePath || file.name
  const parts = String(originalPath).split(/[\\/]+/).filter(Boolean)
  if (parts[0] === rootName) parts.shift()
  return parts.join('/') || file.name
}

function buildUploadEntries(files, rootName) {
  return files.filter(file => !IGNORED_UPLOAD_FILES.has(file.name)).map(file => {
    const relativePath = getUploadRelativePath(file, rootName)
    return {
      file,
      relativePath,
      manifest: {
        relativePath,
        size: file.size,
        lastModified: file.lastModified || 0
      }
    }
  })
}

function createResumeMap(resume) {
  const map = new Map()
  const files = Array.isArray(resume?.files) ? resume.files : []
  files.forEach(file => {
    if (file?.relativePath) map.set(file.relativePath, file)
  })
  return map
}

async function uploadClientFile(entry, uploadId, resumeFile) {
  const { file, relativePath } = entry
  if (resumeFile?.completed) return

  const ticket = await runWithRetry(() => postUploadApi(
    '/api/client-folder-upload/upyun/sign',
    {
      uploadId,
      relativePath,
      contentType: file.type || 'application/octet-stream'
    },
    60 * 1000
  ), `${relativePath} 获取上传凭证`)

  if (!ticket.alreadyUploaded) {
    await runWithRetry(
      () => uploadFileToUpyun(file, relativePath, ticket),
      `${relativePath} 上传又拍云`
    )
  }

  entryUploadCurrent.value = `${relativePath} 正在导入服务器`
  await runWithRetry(() => postUploadApi(
    '/api/client-folder-upload/upyun/import',
    { uploadId, relativePath },
    UPLOAD_REQUEST_TIMEOUT_MS
  ), `${relativePath} 导入服务器`)
}

async function postUploadApi(endpoint, body, timeoutMs, fallbackMessage = '') {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || data.ok === false) {
      throw new Error(data.error || fallbackMessage || `请求失败：${endpoint}`)
    }
    return data
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('请求超时，请稍后重试')
    }
    throw err
  } finally {
    window.clearTimeout(timeoutId)
  }
}

function uploadFileToUpyun(file, relativePath, ticket) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', ticket.uploadUrl, true)
    request.timeout = UPLOAD_REQUEST_TIMEOUT_MS

    request.upload.onprogress = event => {
      if (!event.lengthComputable) {
        entryUploadCurrent.value = relativePath
        return
      }
      const percent = Math.min(100, Math.round((event.loaded / event.total) * 100))
      entryUploadCurrent.value = `${relativePath} ${percent}%`
    }
    request.onerror = () => reject(new Error(`网络上传失败：${relativePath}`))
    request.ontimeout = () => reject(new Error(`上传超时：${relativePath}`))
    request.onabort = () => reject(new Error(`上传已取消：${relativePath}`))
    request.onload = () => {
      if (request.status !== 200) {
        reject(new Error(`又拍云上传失败：${relativePath} (HTTP ${request.status})`))
        return
      }

      const responseText = String(request.responseText || '')
      let resultCode = 200
      let message = ''
      try {
        const result = JSON.parse(responseText)
        resultCode = Number(result.code || 200)
        message = result.message || ''
      } catch (_err) {
        const result = new URLSearchParams(responseText)
        resultCode = Number(result.get('code') || 200)
        message = result.get('message') || ''
      }
      if (resultCode !== 200) {
        reject(new Error(message || `又拍云上传失败：${relativePath}`))
        return
      }
      resolve()
    }

    const form = new FormData()
    form.append('authorization', ticket.authorization)
    form.append('policy', ticket.policy)
    form.append('file', file, file.name)
    request.send(form)
  })
}

async function uploadFilesWithConcurrency(entries, uploadId, resumeMap) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, entries.length) }, async () => {
    while (cursor < entries.length) {
      const currentIndex = cursor
      cursor += 1
      const entry = entries[currentIndex]
      await uploadClientFile(entry, uploadId, resumeMap.get(entry.relativePath))
      entryUploadDone.value += 1
    }
  })
  await Promise.all(workers)
}

async function runWithRetry(action, label) {
  let lastError = null
  for (let attempt = 1; attempt <= UPLOAD_RETRY_LIMIT; attempt += 1) {
    try {
      return await action()
    } catch (err) {
      lastError = err
      if (attempt >= UPLOAD_RETRY_LIMIT) break
      entryUploadCurrent.value = `${label} 重试 ${attempt}/${UPLOAD_RETRY_LIMIT - 1}`
      await wait(700 * attempt * attempt)
    }
  }
  throw lastError
}

function wait(ms) {
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

function formatDuration(value) {
  const totalSeconds = Math.max(0, Math.floor(Number(value) || 0))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}小时${String(minutes).padStart(2, '0')}分`
  if (minutes > 0) return `${minutes}分${String(seconds).padStart(2, '0')}秒`
  return `${seconds}秒`
}

async function waitForGpuJob(jobId) {
  entryQueuePolling = true
  while (entryQueuePolling) {
    const res = await fetch(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}`)
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false || !data.job) {
      throw new Error(data.error || '读取识别排队状态失败')
    }

    entryQueueJob.value = data.job
    entryUploadStage.value = data.job.state === 'running' ? 'recognizing' : 'queued'
    if (data.job.state === 'succeeded') return data.job.result || {}
    if (data.job.state === 'failed') {
      throw new Error(data.job.error || '过热识别失败')
    }
    if (data.job.state === 'cancelled') {
      throw new Error('过热识别任务已取消')
    }
    await wait(2000)
  }
  throw new Error('识别状态轮询已停止')
}

async function completeEntryAfterRecognition(result = {}) {
  entryUploadStage.value = 'ready'
  entryDataDir.value = result.dataDir || result.outputDir || entryDataDir.value
  defaultDataDir.value = result.dataDir || result.outputDir || defaultDataDir.value
  systemEntered.value = true
  pushEnteredSystemHistory()
  await maybeShowNoOverheatNotice(result.defectSummary)
}

async function requestFolderUploadSession(rootName, entries, idempotencyKey, previousTaskId) {
  return runWithRetry(async () => {
    const data = await postUploadApi(
      '/api/client-folder-upload/start',
      {
        rootName,
        previousTaskId,
        idempotencyKey,
        chunkSize: UPLOAD_CHUNK_SIZE,
        files: entries.map(entry => entry.manifest)
      },
      UPLOAD_SESSION_TIMEOUT_MS,
      '创建上传会话失败'
    )
    if (!data.uploadId) throw new Error('创建上传会话失败')
    return data
  }, '创建上传会话')
}

async function processFolderUploadSession(startData, entries) {
  setActiveTaskId(startData.taskId)
  if (startData.alreadyReady) return startData

  const resumeMap = createResumeMap(startData.resume)
  const pendingEntries = entries.filter(entry => !resumeMap.get(entry.relativePath)?.completed)
  entryUploadDone.value = entries.length - pendingEntries.length
  entryUploadStage.value = pendingEntries.length ? 'uploading' : 'recognizing'

  if (pendingEntries.length) {
    await uploadFilesWithConcurrency(pendingEntries, startData.uploadId, resumeMap)
  }

  entryUploadStage.value = 'recognizing'
  entryUploadCurrent.value = ''

  const finishRes = await fetch(`${API_BASE}/api/client-folder-upload/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: startData.uploadId })
  })
  const finishData = await finishRes.json().catch(() => ({}))
  if (!finishRes.ok || finishData.ok === false) {
    throw new Error(finishData.error || '完成上传失败')
  }
  return finishData
}

async function runWithFolderTaskLock(taskId, action) {
  if (!navigator.locks?.request) return action()

  entryUploadStage.value = 'checking'
  entryUploadCurrent.value = '正在同步同一文件夹的上传任务'
  return navigator.locks.request(
    `peidian-folder-task:${taskId}`,
    { mode: 'exclusive' },
    async () => {
      entryUploadCurrent.value = ''
      return action()
    }
  )
}

async function resumeActiveTask() {
  if (!getActiveTaskId()) return false
  try {
    const res = await fetch(`${API_BASE}/api/tasks/current`)
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) {
      clearActiveTaskId()
      return false
    }

    entryUploadRoot.value = data.task?.rootName || data.task?.safeRootName || '当前任务'
    entryDataDir.value = `任务：${entryUploadRoot.value}`
    if (data.ready || data.task?.state === 'REVIEW_READY') {
      const dirRes = await fetch(`${API_BASE}/api/data-dir`)
      const dirData = await dirRes.json().catch(() => ({}))
      await completeEntryAfterRecognition(dirData)
      return true
    }

    if (data.job && ['queued', 'running'].includes(data.job.state)) {
      entryLoading.value = true
      entryQueueJob.value = data.job
      entryUploadStage.value = data.job.state === 'running' ? 'recognizing' : 'queued'
      const result = await waitForGpuJob(data.job.jobId)
      await completeEntryAfterRecognition(result)
      return true
    }

    if (data.job?.state === 'failed' || data.task?.state === 'FAILED') {
      entryError.value = data.job?.error || data.task?.lastError || '任务处理失败'
      return true
    }
    return true
  } catch (err) {
    entryError.value = err.message || '恢复任务失败'
    return true
  } finally {
    entryLoading.value = false
  }
}

async function handleFolderSelected(event) {
  const files = Array.from(event.target?.files || [])
  if (!files.length) return

  const rootName = getSelectedFolderRoot(files)
  const entries = buildUploadEntries(files, rootName)
  const wasInSystem = systemEntered.value
  if (wasInSystem) {
    currentPage.value = 'results'
    resetReviewState('review-detail')
    rightPanelHidden.value = false
    systemEntered.value = false
    replaceHistoryState({ systemEntered: false })
  }
  entryLoading.value = true
  entryPicking.value = true
  entryError.value = ''
  entryUploadRoot.value = rootName
  entryUploadTotal.value = entries.length
  entryUploadDone.value = 0
  entryUploadCurrent.value = ''
  entryUploadStage.value = 'checking'
  entryQueueJob.value = null
  entryDataDir.value = `本机文件夹：${rootName}`
  const previousTaskId = getActiveTaskId()
  clearActiveTaskId()
  const idempotencyKey = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`

  try {
    const startData = await requestFolderUploadSession(
      rootName,
      entries,
      idempotencyKey,
      previousTaskId
    )
    setActiveTaskId(startData.taskId)

    if (startData.alreadyReady) {
      entryUploadDone.value = entryUploadTotal.value
      await completeEntryAfterRecognition(startData)
      return
    }

    const finishData = await runWithFolderTaskLock(startData.taskId, async () => {
      const latestSession = await requestFolderUploadSession(
        rootName,
        entries,
        idempotencyKey,
        startData.taskId
      )
      return processFolderUploadSession(latestSession, entries)
    })

    if (finishData.job?.jobId) {
      entryQueueJob.value = finishData.job
      const result = await waitForGpuJob(finishData.job.jobId)
      await completeEntryAfterRecognition(result)
    } else {
      await completeEntryAfterRecognition(finishData)
    }
  } catch (err) {
    entryError.value = err.message || '本机文件夹上传失败'
  } finally {
    entryLoading.value = false
    entryPicking.value = false
    entryUploadCurrent.value = ''
    entryQueueJob.value = null
    if (event.target) event.target.value = ''
    if (!systemEntered.value) entryUploadStage.value = 'idle'
  }
}

async function enterSystemWithPath(pathValue) {
  const nextPath = String(pathValue || '').trim()
  if (!nextPath) {
    entryError.value = '请选择或填写复核文件路径'
    return
  }

  entryLoading.value = true
  entryError.value = ''

  try {
    const res = await fetch(`${API_BASE}/api/data-dir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: nextPath })
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || '复核文件路径不可用')
    }
    entryDataDir.value = data.dataDir || nextPath
    defaultDataDir.value = data.dataDir || nextPath
    systemEntered.value = true
    pushEnteredSystemHistory()
  } catch (err) {
    entryError.value = err.message || '复核文件路径不可用'
  } finally {
    entryLoading.value = false
  }
}

async function enterDefaultSystem() {
  noOverheatNoticeVisible.value = false
  entryError.value = ''
  entryLoading.value = false
  entryPicking.value = false
  entryUploadRoot.value = ''
  entryUploadTotal.value = 0
  entryUploadDone.value = 0
  entryUploadCurrent.value = ''
  entryUploadStage.value = 'idle'
  entryQueueJob.value = null
  clearActiveTaskId()

  try {
    const res = await fetch(`${API_BASE}/api/data-dir/default`, { method: 'POST' })
    const data = await res.json().catch(() => ({}))
    if (res.ok && data?.ok !== false) {
      entryDataDir.value = data.dataDir || entryDataDir.value
      defaultDataDir.value = data.dataDir || defaultDataDir.value
    }
  } catch (err) {
    console.warn('默认复核路径重置失败:', err.message)
  }

  systemEntered.value = true
  pushEnteredSystemHistory()
}

onMounted(async () => {
  initializeHistory()
  const resumed = await resumeActiveTask()
  if (!resumed) await loadEntryDataDir()
})

onBeforeUnmount(() => {
  entryQueuePolling = false
  window.removeEventListener('popstate', handleHistoryPop)
})

async function handleMissedSaved() {
  missedCaptureActive.value = false
  if (currentReviewImage.value) {
    await loadReviewDetail(currentReviewImage.value, currentReviewEndpoint.value)
  }
  refreshReviewProgress()
}

async function advanceOverheatReview(payload) {
  if (currentReviewEndpoint.value !== 'review-detail') {
    payload?.done?.(false)
    return
  }

  refreshReviewProgress()

  try {
    const query = new URLSearchParams()
    if (currentReviewImage.value?.path) query.set('afterImagePath', currentReviewImage.value.path)
    const res = await fetch(`${API_BASE}/api/review-progress?${query.toString()}`)
    if (!res.ok) throw new Error('读取下一张未复核图片失败')
    const data = await res.json()
    if (data.nextUnreviewed) {
      locateReviewItem(data.nextUnreviewed)
      payload?.done?.(true)
      return
    }
  } catch (_err) {
    const nextImage = leftPanelRef.value?.selectNextReviewImage(currentReviewImage.value?.path)
    payload?.done?.(Boolean(nextImage))
    return
  }

  payload?.done?.(false)
}

async function advanceDedupReview(payload) {
  if (currentReviewEndpoint.value !== 'vis-review-detail') {
    payload?.done?.(false)
    return
  }
  refreshDedupReviewProgress()

  try {
    const query = new URLSearchParams()
    if (currentReviewImage.value?.path) query.set('afterVisPath', currentReviewImage.value.path)
    if (activeDedupRow.value?.id) query.set('afterRowId', activeDedupRow.value.id)
    const res = await fetch(`${API_BASE}/api/dedup-review-progress?${query.toString()}`)
    if (!res.ok) throw new Error('读取下一组未复核关系失败')
    const data = await res.json()
    const target = data.nextUnreviewed || data.firstUnreviewed
    const moved = target ? await locateDedupReviewItem(target) : false
    payload?.done?.(Boolean(moved))
  } catch (err) {
    console.warn('定位下一组未复核关系失败:', err.message)
    payload?.done?.(false)
  }
}
</script>

<template>
  <input
    ref="folderInputRef"
    type="file"
    class="entryFileInput"
    webkitdirectory
    directory
    multiple
    @change="handleFolderSelected"
  >
  <div v-if="!systemEntered" class="entryPage">
    <div class="entryCard">
      <div class="entryTitle">请选择复核文件路径进入系统</div>
      <div class="entryControls">
        <button
          type="button"
          class="entryPrimaryBtn"
          :disabled="entryPicking || entryLoading"
          @click="pickDataDir"
        >
          {{ entryBusyText }}
        </button>
        <button
          v-if="ALLOW_LEGACY_SHARED_DATA"
          type="button"
          class="entryDefaultBtn"
          @click="enterDefaultSystem"
        >
          默认路径进入系统
        </button>
      </div>
      <div v-if="entryUploadTotal || entryQueueJob" class="entryProgress">
        <div class="entryProgressHeader">
          <span>
            {{ entryQueueJob ? entryQueueTitle : (entryUploadStage === 'recognizing' ? '正在调用过热识别服务' : (entryUploadRoot ? `已选择：${entryUploadRoot}` : '正在处理本机文件夹')) }}
          </span>
          <span v-if="entryUploadTotal">{{ entryUploadDone }}/{{ entryUploadTotal }}</span>
        </div>
        <div v-if="entryUploadTotal" class="entryProgressBar">
          <div
            class="entryProgressFill"
            :style="{ width: `${Math.round((entryUploadDone / Math.max(entryUploadTotal, 1)) * 100)}%` }"
          />
        </div>
        <div v-if="entryUploadCurrent" class="entryProgressFile" :title="entryUploadCurrent">
          {{ entryUploadCurrent }}
        </div>
        <div v-if="entryQueueJob" class="entryQueuePanel">
          <div class="entryQueueState">
            <span>{{ entryQueueJob.state === 'running' ? `GPU ${entryQueueJob.assignedDevice} 执行中` : '等待空闲 GPU 调度' }}</span>
            <span v-if="entryQueueJob.state === 'running'">{{ Math.round(entryQueueJob.progress || 0) }}%</span>
          </div>
          <div class="entryQueueDetails">
            <span v-for="detail in entryQueueDetails" :key="detail">{{ detail }}</span>
          </div>
        </div>
      </div>
      <div v-if="entryError" class="entryError">{{ entryError }}</div>
    </div>
  </div>
  <div v-else class="task-layout">
    <LeftPanel
      ref="leftPanelRef"
      :review-mode="isReviewPage"
      :review-page="currentPage"
      :review-detail="reviewDetail"
      :review-endpoint="currentReviewEndpoint"
      :active-shape-id="activeShapeId"
      :active-dedup-row="activeDedupRow"
      @select-image="onSelectImage"
      @select-vis-image="onSelectVisImage"
      @start-overheat-review="startOverheatReview"
      @start-dedup-review="startDedupReview"
      @show-results="showResults"
      @reselect-folder="reselectDataDir"
      @result-visualizations-ready="refreshCurrentResultVisualization"
      @highlight-shape="highlightShape"
      @dedup-row-change="setActiveDedupRow"
      @select-defect-image="selectDefectImage"
      @locate-review-item="locateReviewItem"
      @locate-dedup-review-item="locateDedupReviewItem"
    />
    <MiddlePanel
      ref="middlePanelRef"
      :review-mode="isReviewPage"
      :review-detail="reviewDetail"
      :review-endpoint="currentReviewEndpoint"
      :active-shape-id="activeShapeId"
      :active-dedup-row="activeDedupRow"
      :missed-capture-active="missedCaptureActive"
      @start-missed-capture="startMissedCapture"
      @dedup-choice="setDedupChoice"
      @dedup-prev="moveDedup('prev')"
      @dedup-next="moveDedup('next')"
      @missed-cancel="stopMissedCapture"
      @missed-saved="handleMissedSaved"
    />
    <button
      v-if="rightPanelHidden"
      type="button"
      class="rightPanelToggle collapsed"
      title="展开右侧面板"
      @click="showRightPanel"
    >
      ‹
    </button>
    <div v-else class="rightPanelShell">
      <button
        type="button"
        class="rightPanelToggle"
        title="隐藏右侧面板"
        @click="hideRightPanel"
      >
        ›
      </button>
      <RightPanel
        :review-mode="isReviewPage"
        :review-detail="reviewDetail"
        :review-endpoint="currentReviewEndpoint"
        :active-shape-id="activeShapeId"
        :active-dedup-row="activeDedupRow"
        :dedup-choice-patch="dedupChoicePatch"
        :dedup-navigation-command="dedupNavigationCommand"
        :missed-capture-active="missedCaptureActive"
        @highlight-shape="highlightShape"
        @dedup-row-change="setActiveDedupRow"
        @select-defect-image="selectDefectImage"
        @start-missed-capture="startMissedCapture"
        @review-progress-updated="refreshReviewProgress"
        @dedup-review-progress-updated="refreshDedupReviewProgress"
        @advance-overheat-review="advanceOverheatReview"
        @advance-dedup-review="advanceDedupReview"
      />
    </div>
  </div>
  <div v-if="noOverheatNoticeVisible" class="noticeOverlay">
    <div class="noticeDialog">
      <div class="noticeTitle">此文件夹暂无过热部件</div>
      <div class="noticeActions">
        <button
          type="button"
          class="noticeSecondaryBtn"
          @click="switchReviewFolderFromNotice"
        >
          切换复核文件夹
        </button>
        <button
          type="button"
          class="noticePrimaryBtn"
          @click="closeNoOverheatNotice"
        >
          确认
        </button>
      </div>
    </div>
  </div>
</template>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

html, body {
  height: 100%;
  overflow: hidden;
}

#app {
  height: 100%;
}

.task-layout {
  display: flex;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  background: #fff;
}

.entryPage {
  min-height: 100vh;
  width: 100vw;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f4f7fb;
  padding: 24px;
}

.entryCard {
  width: min(680px, 100%);
  border: 1px solid #d8e1ec;
  background: #fff;
  border-radius: 6px;
  padding: 24px;
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.08);
}

.entryTitle {
  font-size: 18px;
  font-weight: 600;
  color: #111827;
  margin-bottom: 16px;
}

.entryControls {
  display: grid;
  grid-template-columns: auto auto;
  align-items: center;
  justify-content: center;
  gap: 10px;
}

.entryFileInput {
  display: none;
}

.entryPrimaryBtn,
.entryDefaultBtn {
  height: 36px;
  border-radius: 4px;
  padding: 0 16px;
  font-size: 14px;
  cursor: pointer;
  white-space: nowrap;
}

.entryPrimaryBtn {
  border: 1px solid #1890ff;
  background: #1890ff;
  color: #fff;
}

.entryDefaultBtn {
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #333;
}

.entryPrimaryBtn:disabled,
.entryDefaultBtn:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.entryError {
  margin-top: 10px;
  color: #cf1322;
  font-size: 13px;
}

.entryProgress {
  margin-top: 14px;
  color: #4b5563;
  font-size: 13px;
}

.entryProgressHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.entryProgressBar {
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: #e8eef6;
}

.entryProgressFill {
  height: 100%;
  border-radius: inherit;
  background: #1890ff;
  transition: width 0.18s ease;
}

.entryProgressFile {
  margin-top: 7px;
  overflow: hidden;
  color: #667085;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.entryQueuePanel {
  margin-top: 10px;
  border: 1px solid #d8e1ec;
  border-radius: 4px;
  background: #f8fafc;
  padding: 10px 12px;
}

.entryQueueState {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: #1f2937;
  font-weight: 600;
}

.entryQueueDetails {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin-top: 6px;
  color: #667085;
}

.noticeOverlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.38);
}

.noticeDialog {
  width: min(360px, 100%);
  border: 1px solid #d8e1ec;
  border-radius: 6px;
  background: #fff;
  padding: 20px;
  box-shadow: 0 18px 42px rgba(15, 23, 42, 0.2);
}

.noticeTitle {
  color: #111827;
  font-size: 17px;
  font-weight: 600;
  line-height: 1.5;
  text-align: center;
}

.noticeActions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
  margin-top: 18px;
}

.noticePrimaryBtn,
.noticeSecondaryBtn {
  height: 34px;
  border-radius: 4px;
  padding: 0 12px;
  font-size: 14px;
  cursor: pointer;
}

.noticePrimaryBtn {
  border: 1px solid #1890ff;
  background: #1890ff;
  color: #fff;
}

.noticeSecondaryBtn {
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #344054;
}

@media (max-width: 760px) {
  .entryControls {
    grid-template-columns: minmax(0, 1fr);
  }

  .entryPrimaryBtn,
  .entryDefaultBtn {
    width: 100%;
  }
}

.rightPanelShell {
  width: 340px;
  height: 100%;
  flex: 0 0 340px;
  display: flex;
  min-width: 0;
}

.rightPanelShell .rightBox {
  width: auto;
  flex: 1;
  min-width: 0;
  border-left: 0;
}

.rightPanelToggle {
  position: relative;
  z-index: 2;
  width: 20px;
  height: 100%;
  flex: 0 0 20px;
  border: 0;
  border-left: 1px solid #d8e1ec;
  border-right: 1px solid #d8e1ec;
  border-radius: 0;
  background: #f7f9fc;
  color: #6c7a8f;
  cursor: pointer;
  box-shadow: none;
  font-size: 22px;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.rightPanelToggle:hover {
  background: #eef4fb;
  color: #2f6fb6;
}

.rightPanelToggle.collapsed {
  width: 20px;
  flex: 0 0 20px;
  align-self: stretch;
  border-right: 0;
}
</style>
