<template>
  <div
    class="leftBox"
    :style="{ width: `${leftPanelWidth}px` }"
  >
    <!-- Left Top - Filter Controls -->
    <div class="leftTop">
      <div class="systemActionRow">
        <button
          type="button"
          class="systemFolderBtn"
          :disabled="pipelineRunning"
          @click="reselectFolder"
        >
          重新选择复核文件夹
        </button>
        <button
          type="button"
          class="systemFolderBtn reportExportBtn"
          :disabled="pipelineRunning || reportExporting"
          @click="exportReport"
        >
          {{ reportExporting ? '导出中' : '导出报告' }}
        </button>
      </div>
      <div class="topButtonRow">
        <button
          type="button"
          class="c5-btn"
          :class="isCurrentResultsPage ? 'c5-btn-disabled' : 'c5-btn-primary'"
          :disabled="isCurrentResultsPage"
          @click="showResultsPage"
        >
          识别结果
        </button>
        <button
          type="button"
          class="c5-btn"
          :class="isOverheatReviewPage ? 'c5-btn-disabled' : 'c5-btn-primary'"
          :disabled="isOverheatReviewPage"
          @click="startOverheatReviewPage"
        >
          过热复核
        </button>
        <button
          type="button"
          class="c5-btn"
          :class="isDedupReviewPage ? 'c5-btn-disabled' : 'c5-btn-primary'"
          :disabled="isDedupReviewPage"
          @click="startDedupReviewPage"
        >
          去重复核
        </button>
        <button
          v-if="isDedupReviewPage"
          type="button"
          class="c5-btn c5-btn-warning"
          :disabled="pipelineRunning"
          @click="startDedup"
        >
          {{ dedupActionText }}
        </button>
        <div
          v-if="dedupProgressVisible"
          class="dedupProgress"
          :title="dedupProgressMessage"
        >
          <div class="dedupProgressTrack">
            <div
              class="dedupProgressFill"
              :style="{ width: `${dedupProgressPercent}%` }"
            />
          </div>
          <span class="dedupProgressText">{{ dedupProgressPercent }}%</span>
        </div>
      </div>
      <div v-if="dedupQueueJob" class="dedupQueuePanel">
        <div class="dedupQueueHeader">
          <span>{{ dedupQueueTitle }}</span>
          <span v-if="dedupQueueJob.state === 'running'">{{ Math.round(dedupQueueJob.progress || 0) }}%</span>
        </div>
        <div class="dedupQueueMeta">
          <span v-for="detail in dedupQueueDetails" :key="detail">{{ detail }}</span>
        </div>
      </div>
    </div>

    <!-- Left Bottom - Tree and Table -->
    <div class="leftBottom" ref="leftBottomRef">
      <div v-if="showTreePanel" class="treeOperate">
        <div class="treeOperateMain">
          <span>{{ isOverheatReviewPage ? '过热复核' : '识别结果' }}</span>
          <button type="button" class="treeOperateLink" @click="collapseAll">收起</button>
          <button type="button" class="treeOperateLink" @click="expandAll">展开</button>
        </div>
        <div v-if="isOverheatReviewPage" class="reviewProgressControls">
          <span class="reviewProgressText" :title="`已复核 ${reviewProgress.reviewed} / ${reviewProgress.total}`">
            {{ reviewProgress.reviewed }} / {{ reviewProgress.total }}
          </span>
          <button
            type="button"
            class="reviewLocateBtn"
            :disabled="reviewProgressLoading || reviewProgress.unreviewed <= 0"
            @click="locateUnreviewed"
          >
            定位未复核
          </button>
        </div>
      </div>
      <div v-if="isCurrentResultsPage" class="treeFilterBar">
        <button
          type="button"
          class="filterBtn"
          :class="{ active: imageFilterMode === 'defect' }"
          @click="setImageFilterMode('defect')"
        >
          仅显示有缺陷图片
        </button>
        <button
          type="button"
          class="filterBtn"
          :class="{ active: imageFilterMode === 'all' }"
          @click="setImageFilterMode('all')"
        >
          显示所有图片
        </button>
      </div>
      <div v-if="showTreePanel" class="treeScrollContainer" v-loading="treeLoading">
        <div v-if="treeLoading" class="loading">加载中...</div>
        <div v-else-if="treeError" class="error">{{ treeError }}</div>
        <template v-else>
          <div v-for="folder in treeFolders" :key="folder.name" class="tree-node-wrapper">
            <div
              class="tree-node level1-folder"
              :class="{ expanded: isTreeExpanded(folder) }"
              @click="toggleTreeNode(folder)"
            >
              <span class="tree-expander">{{ isTreeExpanded(folder) ? '▼' : '▶' }}</span>
              <span class="tree-icon">📁</span>
              <span class="tree-title">{{ folder.name }}</span>
            </div>
            <div class="tree-children" v-show="isTreeExpanded(folder)">
              <div
                v-for="lineFolder in folder.children"
                :key="lineFolder.path || lineFolder.name"
                class="tree-node-wrapper"
              >
                <div
                  class="tree-node level2-folder"
                  :class="{ expanded: isTreeExpanded(lineFolder) }"
                  @click="toggleTreeNode(lineFolder)"
                >
                  <span class="tree-expander">{{ isTreeExpanded(lineFolder) ? '▼' : '▶' }}</span>
                  <span class="tree-icon">📁</span>
                  <span class="tree-title">{{ lineFolder.name }}</span>
                </div>
                <div class="tree-children" v-show="isTreeExpanded(lineFolder)">
                  <div
                    v-for="towerFolder in lineFolder.children"
                    :key="towerFolder.path || towerFolder.name"
                    class="tree-node-wrapper"
                  >
                    <div
                      class="tree-node level3-folder"
                      :class="{ expanded: isTreeExpanded(towerFolder) }"
                      @click="toggleTreeNode(towerFolder)"
                    >
                      <span class="tree-expander">{{ isTreeExpanded(towerFolder) ? '▼' : '▶' }}</span>
                      <span class="tree-icon">📁</span>
                      <span class="tree-title">{{ towerFolder.name }}</span>
                    </div>
                    <div class="tree-children" v-show="isTreeExpanded(towerFolder)">
                      <div class="image-list-container">
                        <div
                          v-for="img in towerFolder.children"
                          :key="img.path"
                          class="tree-node image-node"
                          :class="{ active: selectedTreeImage === img.path }"
                          @click="selectTreeImage(img)"
                        >
                          <span class="tree-title">{{ img.name }}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- 去重可视化 -->
      <div
        v-if="showVisResizeHandle"
        class="visResizeHandle"
        :class="{ active: isResizingVis }"
        @mousedown="startVisResize"
      ></div>
      <div v-if="showVisPanel" class="visOperate">
        <div class="visOperateMain">
          <span>去重复核</span>
          <button type="button" class="treeOperateLink" @click="collapseVisAll">收起</button>
          <button type="button" class="treeOperateLink" @click="expandVisAll">展开</button>
        </div>
        <div class="reviewProgressControls">
          <span
            class="reviewProgressText"
            :title="`已复核 ${dedupReviewProgress.reviewed} / ${dedupReviewProgress.total}`"
          >
            {{ dedupReviewProgress.reviewed }} / {{ dedupReviewProgress.total }}
          </span>
          <button
            type="button"
            class="reviewLocateBtn"
            :disabled="dedupReviewProgressLoading || dedupReviewProgress.unreviewed <= 0"
            @click="locateDedupUnreviewed"
          >
            定位未复核
          </button>
        </div>
      </div>
      <div
        v-if="showVisPanel"
        class="visScrollContainer"
        :class="{ fullHeight: isDedupReviewPage }"
        :style="visScrollStyle"
        v-loading="visLoading"
      >
        <div v-if="visLoading" class="loading">加载中...</div>
        <div v-else-if="visError" class="error">
          {{ visError }}
          <div v-if="dedupBlocked" class="loading visEmptyHint">{{ dedupEmptyMessage }}</div>
        </div>
        <template v-else-if="hasVisImages">
          <div v-for="folder in visFolders" :key="getTreeNodeKey(folder)" class="tree-node-wrapper">
            <div
              class="tree-node level1-folder"
              :class="{ expanded: isVisTreeExpanded(folder) }"
              @click="toggleVisTreeNode(folder)"
            >
              <span class="tree-expander">{{ isVisTreeExpanded(folder) ? '▼' : '▶' }}</span>
              <span class="tree-icon">📁</span>
              <span class="tree-title">{{ folder.name }}</span>
            </div>
            <div class="tree-children" v-show="isVisTreeExpanded(folder)">
              <div
                v-for="lineFolder in folder.children"
                :key="getTreeNodeKey(lineFolder)"
                class="tree-node-wrapper"
              >
                <div
                  class="tree-node level2-folder"
                  :class="{ expanded: isVisTreeExpanded(lineFolder) }"
                  @click="toggleVisTreeNode(lineFolder)"
                >
                  <span class="tree-expander">{{ isVisTreeExpanded(lineFolder) ? '▼' : '▶' }}</span>
                  <span class="tree-icon">📁</span>
                  <span class="tree-title">{{ lineFolder.name }}</span>
                </div>
                <div class="tree-children" v-show="isVisTreeExpanded(lineFolder)">
                  <div
                    v-for="towerFolder in lineFolder.children"
                    :key="getTreeNodeKey(towerFolder)"
                    class="tree-node-wrapper"
                  >
                    <div
                      class="tree-node level3-folder"
                      :class="{ expanded: isVisTreeExpanded(towerFolder) }"
                      @click="toggleVisTreeNode(towerFolder)"
                    >
                      <span class="tree-expander">{{ isVisTreeExpanded(towerFolder) ? '▼' : '▶' }}</span>
                      <span class="tree-icon">📁</span>
                      <span class="tree-title">{{ towerFolder.name }}</span>
                    </div>
                    <div class="tree-children" v-show="isVisTreeExpanded(towerFolder)">
                      <div class="image-list-container">
                        <div
                          v-for="img in towerFolder.children"
                          :key="img.path"
                          class="tree-node image-node"
                          :class="{ active: selectedVisImage === img.path }"
                          @click="selectVisImage(img)"
                        >
                          <span class="tree-title">{{ img.name }}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>
        <div v-else class="loading">{{ dedupEmptyMessage }}</div>
      </div>

      <!-- 去重复核的信息展示区暂时隐藏，下面的重复信息列表逻辑保留，后续需要时可恢复。 -->
      <div v-if="reviewMode && !isDedupReviewPage" class="infoOperate">
        <span>信息展示</span>
        <button
          type="button"
          class="infoCollapseBtn"
          :title="infoPanelCollapsed ? '展开信息展示' : '向下收起信息展示'"
          @click="toggleInfoPanel"
        >
          <span>{{ infoPanelCollapsed ? '▲' : '▼' }}</span>
          {{ infoPanelCollapsed ? '展开' : '收起' }}
        </button>
      </div>
      <div
        v-if="reviewMode && !isDedupReviewPage && !infoPanelCollapsed"
        class="infoDisplaySection"
      >
        <div v-if="!reviewDetail" class="leftInfoEmpty infoPlaceholder">
          {{ isDedupReviewPage ? '请选择过去重复核图片' : '请选择过热复核图片' }}
        </div>

        <template v-else-if="isDedupReview">
          <div class="leftInfoPanel dedupInfoPanel">
            <div class="leftInfoTitle">重复信息列表</div>
            <div class="leftInfoMeta">重复组数：{{ dedupRows.length }}</div>
            <div class="leftInfoScroll">
              <button
                v-for="(row, index) in dedupRows"
                :key="row.id || index"
                type="button"
                class="leftInfoItem compact"
                :class="{ active: activeDedupRow?.id === row.id }"
                @click="selectDedupRow(row)"
              >
                <span>{{ index + 1 }}. {{ row.image1 }}</span>
                <strong>{{ row.overheatingResult || '-' }}</strong>
                <em>{{ row.image1Name }}_to_{{ row.image2Name }}</em>
              </button>
              <div v-if="!dedupRows.length" class="leftInfoEmpty">暂无重复信息</div>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="leftInfoPanel defectInfoPanel">
            <div class="leftInfoTitle">缺陷详情列表</div>
            <div v-if="!currentDefects.length" class="leftInfoEmpty">当前图片暂无缺陷信息</div>
            <template v-else>
              <button
                v-for="defect in currentDefects"
                :key="defect.id"
                type="button"
                class="leftInfoItem"
                :class="{ active: defect.shapeId === activeShapeId }"
                @click="selectDefect(defect)"
              >
                <span>{{ defect.label || '缺陷部件' }}</span>
                <strong>{{ defect.result || defect.defectLevel || defect.defectType || defect.deltaLevel || '-' }}</strong>
                <em>{{ defect.imageName }}</em>
              </button>
            </template>
          </div>

          <div class="leftInfoPanel allDefectInfoPanel">
            <div class="leftInfoTitle">所有缺陷列表</div>
            <div class="leftInfoMeta">缺陷数：{{ allDefects.length }}</div>
            <div class="leftInfoScroll">
              <button
                v-for="defect in allDefects"
                :key="`${defect.imagePath}-${defect.id}`"
                type="button"
                class="leftInfoItem compact"
                @click="selectDefect(defect)"
              >
                <span>{{ defect.index }}. {{ defect.label || '-' }}</span>
                <strong>{{ defect.result || defect.defectLevel || defect.defectType || defect.deltaLevel || '-' }}</strong>
                <em>{{ defect.imageName }}</em>
              </button>
              <div v-if="!allDefects.length" class="leftInfoEmpty">暂无缺陷数据</div>
            </div>
          </div>
        </template>
      </div>
    </div>

    <div
      class="leftResizeHandle"
      :class="{ active: isResizingLeft }"
      title="拖动调整左边栏宽度"
      @mousedown="startLeftResize"
    ></div>

    <div v-if="forceExportPromptVisible" class="reportPromptOverlay" @click.self="closeForceExportPrompt">
      <div class="reportPromptDialog" role="dialog" aria-modal="true" aria-labelledby="report-force-title">
        <div id="report-force-title" class="reportPromptTitle">复核尚未完成</div>
        <div class="reportPromptMessage">{{ forceExportPromptMessage }}</div>
        <div class="reportPromptActions">
          <button type="button" class="c5-btn c5-btn-default" @click="closeForceExportPrompt">取消</button>
          <button
            type="button"
            class="c5-btn c5-btn-primary"
            :disabled="reportExporting"
            @click="forceExportReport"
          >
            {{ reportExporting ? '导出中' : '仍要导出' }}
          </button>
        </div>
      </div>
    </div>

  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import config from '../config.js'
import { withActiveTaskId } from '../task-context.js'

const props = defineProps({
  reviewMode: {
    type: Boolean,
    default: false
  },
  reviewPage: {
    type: String,
    default: 'results'
  },
  reviewDetail: {
    type: Object,
    default: null
  },
  reviewEndpoint: {
    type: String,
    default: 'review-detail'
  },
  activeShapeId: {
    type: Number,
    default: -1
  },
  activeDedupRow: {
    type: Object,
    default: null
  }
})

const emit = defineEmits([
  'select-image',
  'select-vis-image',
  'start-overheat-review',
  'start-dedup-review',
  'show-results',
  'reselect-folder',
  'result-visualizations-ready',
  'select-defect-image',
  'dedup-row-change',
  'locate-review-item',
  'locate-dedup-review-item'
])

const LEFT_PANEL_MIN_WIDTH = 240
const LEFT_PANEL_DEFAULT_WIDTH = 280
const LEFT_PANEL_MAX_WIDTH = 560

const loading = ref(true)
const error = ref(null)
const folders = ref([])
const expandedFolders = reactive({})
const expandedFolders2 = reactive({})
const selectedImage = ref(null)
const imageFilterMode = ref('defect')

const visLoading = ref(true)
const visError = ref(null)
const visFolders = ref([])
const visExpandedNodes = reactive({})
const selectedVisImage = ref(null)
const pipelineRunning = ref(false)
const reportExporting = ref(false)
const forceExportPromptVisible = ref(false)
const forceExportPromptMessage = ref('')
const defectSummary = ref(null)
const dedupBlocked = ref(false)
const dedupProgressVisible = ref(false)
const dedupProgressPercent = ref(0)
const dedupProgressMessage = ref('')
const dedupQueueJob = ref(null)
const leftBottomRef = ref(null)
const leftPanelWidth = ref(getStoredLeftPanelWidth())
const isResizingLeft = ref(false)
const visScrollHeight = ref(250)
const isResizingVis = ref(false)
const reviewProgress = ref({
  total: 0,
  reviewed: 0,
  unreviewed: 0,
  firstUnreviewed: null
})
const reviewProgressLoading = ref(false)
const dedupReviewProgress = ref({
  total: 0,
  reviewed: 0,
  unreviewed: 0,
  firstUnreviewed: null
})
const dedupReviewProgressLoading = ref(false)
const infoPanelCollapsed = ref(false)

const API_BASE = config.apiBase
const PIPELINE_BASE = config.pipelineBase
const hasVisImages = computed(() => visFolders.value.some(folder =>
  folder.children?.some(subFolder => subFolder.children?.length)
))
const defectComponentCount = computed(() => {
  const value = Number(defectSummary.value?.defectCount ?? defectSummary.value?.overheatCount)
  return Number.isFinite(value) ? value : null
})
const dedupEmptyMessage = computed(() => {
  if (dedupBlocked.value) return '暂无需要去重的部件'
  if (defectComponentCount.value === null) return '暂无去重可视化图片'
  return defectComponentCount.value > 1 ? '请对缺陷部件进行去重' : '暂无需要去重的部件'
})
const dedupCompleted = computed(() => Boolean(defectSummary.value?.dedupCompleted))
const dedupActionText = computed(() => {
  if (dedupCompleted.value) return '已完成去重'
  if (!pipelineRunning.value) return '图像去重'
  return dedupQueueJob.value?.state === 'queued' ? '排队中' : '处理中'
})
const dedupQueueTitle = computed(() => {
  const job = dedupQueueJob.value
  if (!job) return ''
  if (job.state === 'running') return job.progressMessage || '去重识别处理中'
  if (job.gpuBlocked) return '去重识别排队中，等待 GPU 空闲'
  return '去重识别排队中'
})
const dedupQueueDetails = computed(() => {
  const job = dedupQueueJob.value
  if (!job) return []
  const details = []
  if (job.state === 'queued' && Number.isFinite(Number(job.queuePosition))) {
    details.push(`当前第 ${job.queuePosition} 位`)
  }
  if (job.state === 'running' && job.assignedDevice !== null && job.assignedDevice !== undefined) {
    details.push(`使用 GPU ${job.assignedDevice}`)
    details.push(`已处理 ${formatQueueDuration(job.elapsedRunSeconds)}`)
  }
  if (Number(job.configuredGpuCount) > 1) {
    details.push(`GPU 槽 ${job.runningGpuCount || 0}/${job.configuredGpuCount} 使用中`)
  }
  details.push(`已等待 ${formatQueueDuration(job.elapsedWaitSeconds)}`)
  if (job.gpuBlocked) {
    details.push('等待 GPU 空闲，暂时无法估算')
  } else if (job.state === 'queued' && Number(job.estimatedWaitSeconds) > 0) {
    details.push(`预计等待 ${formatQueueDuration(job.estimatedWaitSeconds)}`)
  } else if (job.state === 'queued' && Number(job.estimatedWaitSeconds) === 0) {
    details.push('即将分配 GPU')
  } else if (job.state === 'running' && Number(job.estimatedRemainingSeconds) > 0) {
    details.push(`预计处理还需 ${formatQueueDuration(job.estimatedRemainingSeconds)}`)
  }
  return details
})
const reviewMode = computed(() => props.reviewMode)
const reviewPage = computed(() => props.reviewPage)
const isCurrentResultsPage = computed(() => reviewPage.value === 'results')
const isOverheatReviewPage = computed(() => reviewPage.value === 'overheat')
const isDedupReviewPage = computed(() => reviewPage.value === 'dedup')
const showTreePanel = computed(() => !isDedupReviewPage.value)
const treeFolders = computed(() => folders.value)
const treeLoading = computed(() => loading.value)
const treeError = computed(() => error.value)
const selectedTreeImage = computed(() => selectedImage.value)
const showVisPanel = computed(() => isDedupReviewPage.value)
const showVisResizeHandle = computed(() => false)
const visScrollStyle = computed(() => isDedupReviewPage.value ? {} : { height: `${visScrollHeight.value}px` })
const isDedupReview = computed(() => {
  return props.reviewEndpoint === 'vis-review-detail' ||
    props.reviewDetail?.reviewType === 'dedup' ||
    Array.isArray(props.reviewDetail?.dedupRows)
})
const currentDefects = computed(() => props.reviewDetail?.currentDefects || [])
const allDefects = computed(() => props.reviewDetail?.allDefects || props.reviewDetail?.folderDefects || [])
const dedupRows = computed(() => props.reviewDetail?.dedupRows || [])
const VIS_WAIT_TIMEOUT_MS = 10 * 60 * 1000
const VIS_WAIT_INTERVAL_MS = 2000
const VIS_STABLE_CHECKS = 3
const PIPELINE_WAIT_TIMEOUT_MS = 60 * 60 * 1000
const PIPELINE_WAIT_INTERVAL_MS = 1000
const PIPELINE_MATCH_PROGRESS_START = 36
const PIPELINE_MATCH_PROGRESS_END = 78
const PIPELINE_STEP_PERCENT = {
  标签格式转换: 18,
  编号: PIPELINE_MATCH_PROGRESS_START,
  去重匹配: PIPELINE_MATCH_PROGRESS_START,
  去重统计: PIPELINE_MATCH_PROGRESS_END,
  生成可视化: 90
}
const REPORT_NO_OVERHEAT_MESSAGE = '该任务没有过热部件'

let absoluteDataDir = ''
let leftResizeStartX = 0
let leftResizeStartWidth = 0
let visResizeStartY = 0
let visResizeStartHeight = 0

watch(reviewMode, (isReviewMode) => {
  if (!isReviewMode || imageFilterMode.value === 'defect') return
  imageFilterMode.value = 'defect'
  loadFolders({ prepareResultVisualizations: false })
})

watch(reviewPage, (page) => {
  if (page === 'dedup') {
    selectedImage.value = null
    loadVisFolders()
    loadDedupReviewProgress()
  } else {
    selectedVisImage.value = null
  }
  if (page === 'overheat') {
    loadReviewProgress()
  }
})

async function fetchAbsolutePath() {
  const res = await fetch(`${API_BASE}/api/config`)
  const data = await res.json()
  absoluteDataDir = data.absoluteDataDir || data.dedupDir || data.dataDir || ''
  return absoluteDataDir
}

function showResultsPage() {
  if (isCurrentResultsPage.value) return
  emit('show-results')
}

function startOverheatReviewPage() {
  if (isOverheatReviewPage.value) return
  emit('start-overheat-review')
}

function startDedupReviewPage() {
  if (isDedupReviewPage.value) return
  emit('start-dedup-review')
}

function reselectFolder() {
  emit('reselect-folder')
}

function notifyUser(message) {
  if (!message) return
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(message)
  }
}

async function fetchDefectSummary() {
  const res = await fetch(`${API_BASE}/api/defect-summary`)
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || '读取缺陷统计失败')
  }
  defectSummary.value = data
  dedupBlocked.value = Number(data.defectCount ?? data.overheatCount ?? 0) <= 1
  return data
}

async function exportReport() {
  if (reportExporting.value) return

  try {
    reportExporting.value = true
    const summary = await fetchDefectSummary()
    if (!summary.canExportReport) {
      if (summary.dedupCompleted) {
        forceExportPromptMessage.value = summary.reportBlockedMessage || '复核尚未完成，是否仍要导出？'
        forceExportPromptVisible.value = true
      } else {
        notifyUser(summary.reportBlockedMessage || REPORT_NO_OVERHEAT_MESSAGE)
      }
      return
    }

    await generateAndDownloadReport(false)
  } catch (err) {
    notifyUser(err.message || '导出报告失败')
  } finally {
    reportExporting.value = false
  }
}

function closeForceExportPrompt() {
  if (reportExporting.value) return
  forceExportPromptVisible.value = false
  forceExportPromptMessage.value = ''
}

async function forceExportReport() {
  if (reportExporting.value) return

  try {
    reportExporting.value = true
    await generateAndDownloadReport(true)
    forceExportPromptVisible.value = false
    forceExportPromptMessage.value = ''
  } catch (err) {
    notifyUser(err.message || '导出报告失败')
  } finally {
    reportExporting.value = false
  }
}

async function generateAndDownloadReport(forceExport) {
  const res = await fetch(`${API_BASE}/api/report/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ forceExport })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || '导出报告失败')
  }

  const link = document.createElement('a')
  const downloadUrl = String(data.downloadUrl || '')
  link.href = /^https?:\/\//i.test(downloadUrl) ? downloadUrl : `${API_BASE}${downloadUrl}`
  link.download = data.fileName || '缺陷报告.xlsx'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function getStoredLeftPanelWidth() {
  if (typeof window === 'undefined') return LEFT_PANEL_DEFAULT_WIDTH
  const stored = Number(window.localStorage.getItem('review-left-panel-width') || 0)
  if (!Number.isFinite(stored) || stored <= 0) return LEFT_PANEL_DEFAULT_WIDTH
  return clampLeftPanelWidth(stored)
}

function clampLeftPanelWidth(width) {
  const viewportLimit = typeof window === 'undefined'
    ? LEFT_PANEL_MAX_WIDTH
    : Math.max(LEFT_PANEL_MIN_WIDTH, Math.min(LEFT_PANEL_MAX_WIDTH, window.innerWidth - 520))
  return Math.max(LEFT_PANEL_MIN_WIDTH, Math.min(viewportLimit, Math.round(width)))
}

function startLeftResize(event) {
  isResizingLeft.value = true
  leftResizeStartX = event.clientX
  leftResizeStartWidth = leftPanelWidth.value
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  event.preventDefault()
  window.addEventListener('mousemove', handleLeftResize)
  window.addEventListener('mouseup', stopLeftResize)
}

function handleLeftResize(event) {
  if (!isResizingLeft.value) return
  const delta = event.clientX - leftResizeStartX
  leftPanelWidth.value = clampLeftPanelWidth(leftResizeStartWidth + delta)
}

function stopLeftResize() {
  if (!isResizingLeft.value) return
  isResizingLeft.value = false
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  window.localStorage.setItem('review-left-panel-width', String(leftPanelWidth.value))
  window.removeEventListener('mousemove', handleLeftResize)
  window.removeEventListener('mouseup', stopLeftResize)
}

async function startDedup() {
  if (pipelineRunning.value) return
  if (dedupCompleted.value) {
    notifyUser('当前任务已经完成图像去重，无需重复执行')
    return
  }

  try {
    pipelineRunning.value = true
    visError.value = null
    const summary = await fetchDefectSummary()
    if (summary.dedupCompleted) {
      notifyUser('当前任务已经完成图像去重，无需重复执行')
      return
    }
    const defectCount = Number(summary.defectCount ?? summary.overheatCount ?? 0)
    if (defectCount <= 1) {
      const message = summary.dedupBlockedReason || (defectCount <= 0
        ? '这批文件夹没有缺陷部件，不支持去重'
        : '这批文件夹只有一个缺陷部件，不支持去重')
      dedupBlocked.value = true
      visFolders.value = []
      selectedVisImage.value = null
      visError.value = message
      notifyUser(message)
      return
    }

    dedupBlocked.value = false
    resetDedupProgress()
    const queueRes = await fetch(`${API_BASE}/api/dedup/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    })

    const queueData = await queueRes.json().catch(() => ({}))
    if (!queueRes.ok || queueData.ok === false || !queueData.job?.jobId) {
      const data = queueData || {}
      throw new Error(data.detail || data.message || data.error || '图像去重启动失败')
    }

    dedupQueueJob.value = queueData.job
    await waitForDedupQueueJob(queueData.job.jobId)

    await loadVisFolders()
    expandVisAll()
    defectSummary.value = {
      ...(defectSummary.value || {}),
      dedupCompleted: true,
      canDedup: false,
      dedupBlockedReason: '当前任务已经完成图像去重'
    }
    updateDedupProgress(100, '图像去重完成')
    window.setTimeout(() => {
      if (!pipelineRunning.value) hideDedupProgress()
    }, 500)
  } catch (err) {
    visError.value = err.message
    hideDedupProgress()
    notifyUser(err.message)
  } finally {
    pipelineRunning.value = false
    window.setTimeout(() => {
      if (!pipelineRunning.value) dedupQueueJob.value = null
    }, 600)
  }
}

async function waitForDedupQueueJob(jobId) {
  while (pipelineRunning.value) {
    const res = await fetch(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}`)
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false || !data.job) {
      throw new Error(data.error || '读取去重排队状态失败')
    }

    const job = data.job
    dedupQueueJob.value = job
    if (job.state === 'queued') {
      dedupProgressVisible.value = true
      dedupProgressPercent.value = Math.max(3, Math.round(job.progress || 0))
      dedupProgressMessage.value = job.gpuBlocked
        ? '等待 GPU 空闲'
        : `去重识别排队中${job.queuePosition ? `（第 ${job.queuePosition} 位）` : ''}`
    } else if (job.state === 'running') {
      updateDedupProgress(job.progress || 8, job.progressMessage || '图像去重处理中')
    } else if (job.state === 'succeeded') {
      updateDedupProgress(100, '图像去重完成')
      return job.result
    } else if (job.state === 'failed') {
      throw new Error(job.error || '图像去重失败')
    } else if (job.state === 'cancelled') {
      throw new Error('图像去重任务已取消')
    }

    await sleep(2000)
  }
  throw new Error('去重状态轮询已停止')
}

function formatQueueDuration(value) {
  const totalSeconds = Math.max(0, Math.floor(Number(value) || 0))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}小时${String(minutes).padStart(2, '0')}分`
  if (minutes > 0) return `${minutes}分${String(seconds).padStart(2, '0')}秒`
  return `${seconds}秒`
}

function resetDedupProgress() {
  dedupProgressVisible.value = true
  dedupProgressPercent.value = 3
  dedupProgressMessage.value = '正在准备图像去重'
}

function hideDedupProgress() {
  dedupProgressVisible.value = false
  dedupProgressPercent.value = 0
  dedupProgressMessage.value = ''
}

function updateDedupProgress(percent, message = '') {
  dedupProgressVisible.value = true
  dedupProgressPercent.value = Math.max(
    dedupProgressPercent.value,
    Math.min(100, Math.round(percent))
  )
  if (message) dedupProgressMessage.value = message
}

function syncDedupProgressFromPipeline(status) {
  const progress = Array.isArray(status?.progress) ? status.progress : []
  const lastProgress = progress[progress.length - 1]
  let nextPercent = progress.length ? 12 : 8
  let progressMessage = lastProgress?.message || '图像去重处理中'

  for (const item of progress) {
    const stepName = String(item?.step || '')
    const message = String(item?.message || '')

    for (const [name, percent] of Object.entries(PIPELINE_STEP_PERCENT)) {
      if (stepName.includes(name) || message.includes(name)) {
        nextPercent = Math.max(nextPercent, percent)
      }
    }
  }

  const matchingProgress = status?.matchingProgress || [...progress]
    .reverse()
    .find(item => item?.unit === 'pair' && Number.isFinite(Number(item?.total)))

  if (matchingProgress) {
    const current = Number(matchingProgress.current)
    const total = Number(matchingProgress.total)
    if (Number.isFinite(current) && Number.isFinite(total) && total > 0) {
      const safeCurrent = Math.max(0, Math.min(current, total))
      const ratio = safeCurrent / total
      const matchingPercent = PIPELINE_MATCH_PROGRESS_START +
        ratio * (PIPELINE_MATCH_PROGRESS_END - PIPELINE_MATCH_PROGRESS_START)
      nextPercent = Math.max(nextPercent, matchingPercent)
      progressMessage = `去重匹配 ${Math.round(safeCurrent)}/${Math.round(total)} 对`
    } else if (Number.isFinite(total) && total === 0) {
      nextPercent = Math.max(nextPercent, PIPELINE_MATCH_PROGRESS_END)
      progressMessage = '没有需要两两匹配的图片，正在进行去重统计'
    }
  }

  if (!status?.running && progress.length) {
    nextPercent = Math.max(nextPercent, 92)
  }

  updateDedupProgress(nextPercent, progressMessage)
}

async function waitForPipelineDone() {
  const startedAt = Date.now()

  while (Date.now() - startedAt < PIPELINE_WAIT_TIMEOUT_MS) {
    const status = await fetchPipelineStatus()
    const progress = Array.isArray(status.progress) ? status.progress : []
    const lastProgress = progress[progress.length - 1]
    syncDedupProgressFromPipeline(status)

    if (lastProgress?.step === '错误') {
      throw new Error(lastProgress.message || '图像去重失败')
    }

    if (!status.running) {
      return status
    }

    await sleep(PIPELINE_WAIT_INTERVAL_MS)
  }

  throw new Error('等待图像去重完成超时')
}

async function fetchPipelineStatus() {
  const res = await fetch(`${PIPELINE_BASE}/pipeline/status`)
  if (!res.ok) throw new Error('读取图像去重状态失败')
  return res.json()
}

async function waitForVisReady() {
  const startedAt = Date.now()
  let lastSignature = ''
  let stableCount = 0

  while (Date.now() - startedAt < VIS_WAIT_TIMEOUT_MS) {
    const status = await fetchVisStatus()
    const signature = `${status.count}:${status.latestMtimeMs}`
    updateDedupProgress(
      status.count > 0 ? 96 : 94,
      status.count > 0 ? '正在确认可视化图片已生成' : '没有新的可视化图片，正在完成收尾'
    )

    if (signature === lastSignature) {
      stableCount += 1
    } else {
      stableCount = 1
      lastSignature = signature
    }

    if (stableCount >= VIS_STABLE_CHECKS) return status

    await sleep(VIS_WAIT_INTERVAL_MS)
  }

  throw new Error('等待可视化结果生成超时')
}

async function fetchVisStatus() {
  const res = await fetch(`${API_BASE}/api/vis-status`)
  if (!res.ok) throw new Error('读取可视化结果状态失败')
  return res.json()
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function prepareResultVisualizations() {
  const res = await fetch(`${API_BASE}/api/result-visualizations/prepare`, {
    method: 'POST'
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.message || data.error || '识别结果可视化生成失败')
  }
  emit('result-visualizations-ready', data)
  return data
}

async function loadFolders(options = {}) {
  try {
    loading.value = true
    const res = await fetch(`${API_BASE}/api/folders?mode=${encodeURIComponent(imageFilterMode.value)}`)
    if (!res.ok) throw new Error('加载失败')
    const data = await res.json()
    folders.value = pruneEmptyFolders(data)
    error.value = null
    // 默认不展开任何文件夹

    if (options.prepareResultVisualizations) {
      prepareResultVisualizations().catch(err => {
        console.warn('识别结果可视化后台准备失败，将按点击单张生成:', err.message)
      })
    }
  } catch (err) {
    error.value = err.message
  } finally {
    loading.value = false
  }
}

function toggleFolder(name) {
  expandedFolders[name] = !expandedFolders[name]
}

function toggleSubFolder(name) {
  expandedFolders2[name] = !expandedFolders2[name]
}

function expandAll() {
  walkTreeFolders(treeFolders.value, node => {
    expandedFolders[getTreeNodeKey(node)] = true
  })
}

function collapseAll() {
  walkTreeFolders(treeFolders.value, node => {
    expandedFolders[getTreeNodeKey(node)] = false
  })
}

function selectImage(img) {
  selectedImage.value = img.path
  selectedVisImage.value = null
  emit('select-image', img)
}

function selectTreeImage(img) {
  selectImage(img)
}

function setImageFilterMode(mode) {
  if (imageFilterMode.value === mode) return
  imageFilterMode.value = mode
  loadFolders({ prepareResultVisualizations: false })
}

function selectDefect(defect) {
  emit('select-defect-image', defect)
}

function selectDedupRow(row) {
  emit('dedup-row-change', row)
}

function toggleInfoPanel() {
  infoPanelCollapsed.value = !infoPanelCollapsed.value
}

async function loadReviewProgress() {
  if (!isOverheatReviewPage.value) return reviewProgress.value
  try {
    reviewProgressLoading.value = true
    const res = await fetch(`${API_BASE}/api/review-progress`)
    if (!res.ok) throw new Error('读取复核进度失败')
    const data = await res.json()
    reviewProgress.value = {
      total: Number(data.total || 0),
      reviewed: Number(data.reviewed || 0),
      unreviewed: Number(data.unreviewed || 0),
      firstUnreviewed: data.firstUnreviewed || null
    }
    return reviewProgress.value
  } catch (err) {
    console.warn('读取复核进度失败:', err.message)
    return reviewProgress.value
  } finally {
    reviewProgressLoading.value = false
  }
}

async function locateUnreviewed() {
  const progress = await loadReviewProgress()
  if (!progress.firstUnreviewed) return
  emit('locate-review-item', progress.firstUnreviewed)
}

async function loadDedupReviewProgress() {
  if (!isDedupReviewPage.value) return dedupReviewProgress.value
  try {
    dedupReviewProgressLoading.value = true
    const res = await fetch(`${API_BASE}/api/dedup-review-progress`)
    if (!res.ok) throw new Error('读取去重复核进度失败')
    const data = await res.json()
    dedupReviewProgress.value = {
      total: Number(data.total || 0),
      reviewed: Number(data.reviewed || 0),
      unreviewed: Number(data.unreviewed || 0),
      firstUnreviewed: data.firstUnreviewed || null
    }
    return dedupReviewProgress.value
  } catch (err) {
    console.warn('读取去重复核进度失败:', err.message)
    return dedupReviewProgress.value
  } finally {
    dedupReviewProgressLoading.value = false
  }
}

async function locateDedupUnreviewed() {
  const progress = await loadDedupReviewProgress()
  if (!progress.firstUnreviewed) return
  emit('locate-dedup-review-item', progress.firstUnreviewed)
}

function findImageNodeByPath(nodes, imagePath, ancestors = []) {
  for (const node of nodes || []) {
    if (node.isImage && node.path === imagePath) {
      return { image: node, ancestors }
    }

    const found = findImageNodeByPath(node.children || [], imagePath, [...ancestors, node])
    if (found) return found
  }

  return null
}

function flattenImageNodes(nodes, ancestors = [], output = []) {
  for (const node of nodes || []) {
    if (node.isImage) {
      output.push({ image: node, ancestors })
      continue
    }

    flattenImageNodes(node.children || [], [...ancestors, node], output)
  }

  return output
}

function expandTreeAncestors(ancestors) {
  ancestors.forEach(folder => {
    expandedFolders[getTreeNodeKey(folder)] = true
  })
}

function selectImageByPath(imagePath) {
  const found = findImageNodeByPath(folders.value, imagePath)
  if (!found?.image) return null

  expandTreeAncestors(found.ancestors)
  selectImage(found.image)
  return found.image
}

function waitForPanelReady(check, timeout = 5000) {
  if (check()) return Promise.resolve(true)

  return new Promise(resolve => {
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      if (check()) {
        window.clearInterval(timer)
        resolve(true)
        return
      }

      if (Date.now() - startedAt >= timeout) {
        window.clearInterval(timer)
        resolve(false)
      }
    }, 80)
  })
}

async function selectImageByPathAsync(imagePath) {
  if (loading.value) {
    await waitForPanelReady(() => !loading.value)
  }

  let selected = selectImageByPath(imagePath)
  if (selected) return selected

  await loadFolders({ prepareResultVisualizations: false })
  selected = selectImageByPath(imagePath)
  return selected
}

function selectNextReviewImage(currentPath) {
  const images = flattenImageNodes(folders.value)
  if (!images.length) return null

  const currentIndex = images.findIndex(item => item.image.path === currentPath)
  const nextItem = currentIndex >= 0 ? images[currentIndex + 1] : images[0]
  if (!nextItem?.image) return null

  expandTreeAncestors(nextItem.ancestors)
  selectImage(nextItem.image)
  return nextItem.image
}

function clearSelection() {
  selectedImage.value = null
  selectedVisImage.value = null
}

function expandVisAncestors(ancestors) {
  ancestors.forEach(folder => {
    visExpandedNodes[getTreeNodeKey(folder)] = true
  })
}

async function selectVisImageByPath(imagePath) {
  if (visLoading.value) {
    await waitForPanelReady(() => !visLoading.value)
  }

  let found = findImageNodeByPath(visFolders.value, imagePath)
  if (!found?.image) {
    await loadVisFolders()
    found = findImageNodeByPath(visFolders.value, imagePath)
  }
  if (!found?.image) return null

  expandVisAncestors(found.ancestors)
  selectVisImage(found.image)
  return found.image
}

defineExpose({
  clearSelection,
  selectImageByPath,
  selectImageByPathAsync,
  selectVisImageByPath,
  selectNextReviewImage,
  refreshReviewProgress: loadReviewProgress,
  refreshDedupReviewProgress: loadDedupReviewProgress
})

function getAssetUrl(url) {
  if (!url) return ''
  if (/^https?:\/\//.test(url)) return url
  return `${API_BASE}${withActiveTaskId(url)}`
}

onMounted(() => {
  loadFolders({ prepareResultVisualizations: true })
  loadVisFolders()
  if (isOverheatReviewPage.value) {
    loadReviewProgress()
  }
  if (isDedupReviewPage.value) {
    loadDedupReviewProgress()
  }
})

onBeforeUnmount(() => {
  stopVisResize()
  stopLeftResize()
})

async function loadVisFolders() {
  try {
    visLoading.value = true
    const summary = await fetchDefectSummary().catch(err => {
      console.warn('读取缺陷统计失败:', err.message)
      return null
    })
    const defectCount = Number(summary?.defectCount ?? summary?.overheatCount ?? Number.NaN)
    if (Number.isFinite(defectCount) && defectCount <= 1) {
      dedupBlocked.value = true
      visFolders.value = []
      visError.value = null
      return
    }

    dedupBlocked.value = false
    const res = await fetch(`${API_BASE}/api/vis-folders`)
    if (!res.ok) throw new Error('加载失败')
    const data = await res.json()
    visFolders.value = pruneEmptyFolders(data)
    visError.value = null
  } catch (err) {
    visError.value = err.message
  } finally {
    visLoading.value = false
  }
}

function isVisTreeExpanded(node) {
  return Boolean(visExpandedNodes[getTreeNodeKey(node)])
}

function toggleVisTreeNode(node) {
  const key = getTreeNodeKey(node)
  visExpandedNodes[key] = !visExpandedNodes[key]
}

function expandVisAll() {
  walkTreeFolders(visFolders.value, node => {
    visExpandedNodes[getTreeNodeKey(node)] = true
  })
}

function collapseVisAll() {
  walkTreeFolders(visFolders.value, node => {
    visExpandedNodes[getTreeNodeKey(node)] = false
  })
}

function selectVisImage(img) {
  selectedVisImage.value = img.path
  selectedImage.value = null
  emit('select-vis-image', { ...img, isVis: true })
}

function pruneEmptyFolders(nodes) {
  if (!Array.isArray(nodes)) return []

  return nodes
    .map(node => {
      const children = Array.isArray(node.children)
        ? pruneEmptyFolders(node.children)
        : []

      if (node.isImage) return node
      return {
        ...node,
        children
      }
    })
    .filter(node => node.isImage || node.children.length)
}

function getTreeNodeKey(node) {
  return node?.path || node?.name || ''
}

function getTreeNodeLevel(node, depth) {
  if (node?.isImage) return 'image-node'
  return depth <= 0 ? 'level1-folder' : 'level2-folder'
}

function getTreeNodePadding(node, depth) {
  if (node?.isImage) {
    return { paddingLeft: `${28 + Math.max(depth - 2, 0) * 14}px` }
  }
  return { paddingLeft: depth <= 0 ? '8px' : `${20 + Math.max(depth - 1, 0) * 14}px` }
}

function isTreeFolder(node) {
  return !node?.isImage && Array.isArray(node?.children)
}

function isTreeExpanded(node) {
  return Boolean(expandedFolders[getTreeNodeKey(node)])
}

function toggleTreeNode(node) {
  const key = getTreeNodeKey(node)
  expandedFolders[key] = !expandedFolders[key]
}

function selectTreeNode(node) {
  if (node?.isImage) {
    selectTreeImage(node)
  } else if (isTreeFolder(node)) {
    toggleTreeNode(node)
  }
}

function walkTreeFolders(nodes, callback) {
  for (const node of nodes || []) {
    if (!isTreeFolder(node)) continue
    callback(node)
    walkTreeFolders(node.children, callback)
  }
}

function startVisResize(event) {
  isResizingVis.value = true
  visResizeStartY = event.clientY
  visResizeStartHeight = visScrollHeight.value
  event.preventDefault()
  window.addEventListener('mousemove', handleVisResize)
  window.addEventListener('mouseup', stopVisResize)
}

function handleVisResize(event) {
  if (!isResizingVis.value) return

  const delta = visResizeStartY - event.clientY
  const nextHeight = visResizeStartHeight + delta
  visScrollHeight.value = Math.max(120, Math.min(getMaxVisScrollHeight(), Math.round(nextHeight)))
}

function getMaxVisScrollHeight() {
  const totalHeight = leftBottomRef.value?.clientHeight || 520
  return Math.max(120, totalHeight - 180)
}

function stopVisResize() {
  if (!isResizingVis.value) return
  isResizingVis.value = false
  window.removeEventListener('mousemove', handleVisResize)
  window.removeEventListener('mouseup', stopVisResize)
}
</script>

<style scoped>
.leftBox {
  width: 280px;
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-right: 1px solid #ddd;
  height: 100%;
  position: relative;
}

.leftTop {
  padding: 10px 12px 12px;
  border-bottom: 1px solid #ddd;
  position: relative;
  z-index: 5;
  background: #fff;
}

.systemActionRow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  padding-bottom: 9px;
  margin-bottom: 9px;
  border-bottom: 1px solid #eef1f5;
}

.systemFolderBtn {
  width: 100%;
  min-width: 0;
  height: 28px;
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #344054;
  border-radius: 4px;
  padding: 0 9px;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.systemFolderBtn:hover:not(:disabled) {
  color: #1677ff;
  border-color: #91caff;
  background: #f7fbff;
}

.systemFolderBtn:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.reportExportBtn {
  border-color: #1677ff;
  background: #1677ff;
  color: #fff;
}

.reportExportBtn:hover:not(:disabled) {
  border-color: #4096ff;
  background: #4096ff;
  color: #fff;
}

.reportPromptOverlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.42);
}

.reportPromptDialog {
  width: min(420px, calc(100vw - 40px));
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.2);
  padding: 20px;
}

.reportPromptTitle {
  color: #1f2937;
  font-size: 17px;
  font-weight: 600;
}

.reportPromptMessage {
  margin-top: 12px;
  color: #4b5563;
  font-size: 14px;
  line-height: 1.7;
  white-space: pre-line;
}

.reportPromptActions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}

.topButtonRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.leftResizeHandle {
  position: absolute;
  top: 0;
  right: -4px;
  z-index: 20;
  width: 8px;
  height: 100%;
  cursor: col-resize;
}

.leftResizeHandle::after {
  content: '';
  position: absolute;
  top: 0;
  right: 3px;
  width: 2px;
  height: 100%;
  background: transparent;
  transition: background 0.15s ease;
}

.leftResizeHandle:hover::after,
.leftResizeHandle.active::after {
  background: #1890ff;
}

.selectGroup {
  display: flex;
  align-items: center;
  gap: 8px;
}

.selectTitle {
  font-size: 13px;
  white-space: nowrap;
}

.c5_pulldownBox {
  width: 140px;
  position: relative;
}

.c5_pulldownBox input {
  width: 100%;
  padding: 6px 24px 6px 8px;
  border: 1px solid #d9d9d9;
  border-radius: 4px;
}

.dropdown-icon {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
}

.c5-btn {
  padding: 4px 12px;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
  border: 1px solid #d9d9d9;
  background: #fff;
}

.c5-btn-primary {
  background: #1890ff;
  color: #fff;
  border-color: #1890ff;
}

.c5-btn-warning {
  background: #faad14;
  color: #fff;
  border-color: #faad14;
}

.c5-btn-secondary {
  background: #fff;
  color: #595959;
  border-color: #d9d9d9;
}

.c5-btn-secondary:hover:not(:disabled) {
  color: #1677ff;
  border-color: #91caff;
}

.c5-btn-disabled {
  background: #f5f5f5;
  color: #999;
  border-color: #d9d9d9;
  cursor: not-allowed;
}

.dedupProgress {
  flex: 1 1 112px;
  min-width: 108px;
  max-width: 160px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.dedupProgressTrack {
  flex: 1;
  min-width: 0;
  height: 7px;
  border-radius: 999px;
  overflow: hidden;
  background: #fff7e6;
  border: 1px solid #ffd591;
}

.dedupProgressFill {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #faad14, #52c41a);
  transition: width 0.25s ease;
}

.dedupProgressText {
  flex: 0 0 auto;
  width: 32px;
  color: #8c5a00;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}

.dedupQueuePanel {
  margin-top: 8px;
  border: 1px solid #d9e2ec;
  border-radius: 4px;
  background: #f8fafc;
  padding: 8px 10px;
  font-size: 12px;
}

.dedupQueueHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: #253247;
  font-weight: 600;
}

.dedupQueueMeta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-top: 5px;
  color: #667085;
}

.leftBottom {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.treeOperate {
  padding: 8px 12px;
  background: #f5f5f5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}

.treeOperateMain {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.treeOperateMain > span:first-child {
  font-weight: 600;
}

.treeOperateLink {
  border: 0;
  padding: 0;
  background: transparent;
  color: #1890ff;
  cursor: pointer;
  font-size: 13px;
  white-space: nowrap;
}

.reviewProgressControls {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
}

.reviewProgressText {
  color: #237804;
  font-weight: 600;
  white-space: nowrap;
}

.reviewLocateBtn {
  border: 1px solid #91caff;
  background: #fff;
  color: #1677ff;
  border-radius: 3px;
  padding: 2px 6px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.reviewLocateBtn:disabled {
  border-color: #d9d9d9;
  color: #bfbfbf;
  cursor: not-allowed;
}

.treeFilterBar {
  display: flex;
  gap: 6px;
  padding: 8px;
  border-bottom: 1px solid #eee;
  background: #fff;
}

.filterBtn {
  flex: 1;
  min-width: 0;
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #333;
  border-radius: 4px;
  padding: 5px 6px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.filterBtn.active {
  border-color: #1890ff;
  background: #1890ff;
  color: #fff;
}

.visOperate,
.infoOperate {
  padding: 8px 12px;
  background: #f5f5f5;
  display: flex;
  gap: 12px;
  font-size: 13px;
}

.visOperate {
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.visOperateMain {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.visOperateMain > span:first-child {
  font-weight: 600;
}

.visResizeHandle {
  flex: 0 0 8px;
  position: relative;
  cursor: row-resize;
  background: #f5f5f5;
  border-top: 1px solid #ddd;
}

.visResizeHandle::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 3px;
  width: 46px;
  height: 2px;
  border-radius: 1px;
  background: #bfbfbf;
  transform: translateX(-50%);
}

.visResizeHandle:hover::before,
.visResizeHandle.active::before {
  background: #1890ff;
}

.visOperate span:first-child,
.infoOperate span:first-child {
  font-weight: 600;
}

.infoCollapseBtn {
  margin-left: auto;
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #595959;
  border-radius: 3px;
  padding: 2px 7px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}

.infoCollapseBtn:hover {
  border-color: #1890ff;
  color: #1677ff;
}

.infoCollapseBtn span {
  font-size: 10px;
  line-height: 1;
}

.treeScrollContainer {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.visScrollContainer {
  flex: 0 0 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.visScrollContainer.fullHeight {
  flex: 1 1 auto;
}

.infoDisplaySection {
  flex: 0 0 34%;
  min-height: 160px;
  max-height: 42%;
  overflow: hidden;
  border-top: 1px solid #ddd;
  background: #fff;
  display: flex;
  flex-direction: column;
}

.leftInfoPanel {
  flex: 0 0 auto;
  border-top: 1px solid #eee;
  background: #fff;
  padding: 8px;
}

.defectInfoPanel {
  flex: 0 0 auto;
  max-height: 44%;
  overflow-y: auto;
}

.allDefectInfoPanel,
.dedupInfoPanel {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.infoPlaceholder {
  padding: 14px 10px;
}

.leftInfoTitle {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 6px;
}

.leftInfoMeta {
  padding: 6px 8px;
  border: 1px solid #e5e7eb;
  border-radius: 4px;
  color: #555;
  background: #f8fafc;
  font-size: 12px;
  margin-bottom: 6px;
}

.leftInfoScroll {
  min-height: 0;
  overflow-y: auto;
}

.leftInfoEmpty {
  color: #999;
  font-size: 12px;
  padding: 8px 2px;
}

.visEmptyHint {
  margin-top: 8px;
  padding: 4px 0 0;
}

.leftInfoItem {
  width: 100%;
  border: 1px solid #e5e7eb;
  background: #fff;
  padding: 7px 8px;
  margin-bottom: 6px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 3px 6px;
  text-align: left;
  cursor: pointer;
}

.leftInfoItem:hover,
.leftInfoItem.active {
  border-color: #1890ff;
  background: #f0f7ff;
}

.leftInfoItem span,
.leftInfoItem strong,
.leftInfoItem em {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.leftInfoItem span {
  color: #111827;
  font-weight: 600;
  font-size: 12px;
}

.leftInfoItem strong {
  color: #cf1322;
  font-size: 12px;
}

.leftInfoItem em {
  grid-column: 1 / -1;
  color: #666;
  font-size: 12px;
  font-style: normal;
}

.leftInfoItem.compact {
  padding: 6px 8px;
}

.loading, .error {
  padding: 20px;
  text-align: center;
  color: #666;
}

.error {
  color: red;
}

.tree-node-wrapper {
  margin-bottom: 2px;
}

.tree-node {
  padding: 6px 0 6px 8px;
  cursor: pointer;
  font-size: 13px;
  display: flex;
  align-items: center;
  user-select: none;
  border-bottom: 1px solid #f0f0f0;
}

.tree-node:hover {
  background: #f0f7ff;
}

.tree-node.level1-folder {
  font-weight: 600;
  background: #fafafa;
}

.tree-node.level2-folder {
  padding-left: 20px;
  background: #f5f5f5;
}

.tree-node.level3-folder {
  padding-left: 34px;
  background: #f7f7f7;
}

.tree-expander {
  width: 16px;
  font-size: 10px;
  color: #666;
  margin-right: 4px;
  flex-shrink: 0;
}

.tree-icon {
  margin-right: 4px;
  font-size: 12px;
  flex-shrink: 0;
}

.tree-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-children {
  background: #f9f9f9;
}

.image-list-container {
  overflow: visible;
}

.tree-node.image-node {
  padding: 4px 8px 4px 28px;
  color: #333;
  gap: 8px;
  min-height: 42px;
}

.tree-node.image-node:hover {
  color: #1890ff;
  background: #e6f7ff;
}

.tree-node.image-node.active {
  background: #d4edfc;
  color: #1890ff;
  font-weight: 500;
}

.tree-thumb {
  width: 48px;
  height: 34px;
  object-fit: cover;
  flex-shrink: 0;
  background: #ddd;
  border-radius: 3px;
}

.c5-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.c5-table th,
.c5-table td {
  padding: 8px;
  text-align: center;
  border-bottom: 1px solid #ddd;
}

.c5-table th {
  background: #f5f5f5;
  font-weight: 500;
}

.no-records-found td {
  color: #999;
}
</style>
