<template>
  <div class="middleBox">
    <span class="leftArrow">
      <i class="icon c5-icon-angle-double-right"></i>
    </span>
    <div class="middleBottom">
      <div class="flowBox">
        <div class="imageContainer">
          <div v-if="reviewMode && reviewDetail && isDedupReview" class="visReviewOnly">
            <template v-if="activeDedupRow">
              <div class="dedupReviewGrid">
                <div
                  v-for="side in dedupReviewSides"
                  :key="side.key"
                  class="reviewImagePane dedupImagePane"
                >
                  <div class="reviewImageTitle">
                    <span :title="side.title">{{ side.title }}</span>
                    <strong>{{ side.componentId || '-' }}</strong>
                  </div>
                  <div class="reviewImageStage">
                    <div
                      class="sourceImageWrap dedupSourceWrap"
                      :style="[imageWrapStyle(side.size), zoomWrapStyle]"
                      :class="panClass"
                      @mousedown="handlePanMouseDown"
                      @wheel="handleWheel"
                    >
                      <img
                        :key="`${reviewImageKey}-${side.key}-${side.imageUrl}`"
                        :src="side.imageUrl"
                        :alt="side.imageName"
                        class="reviewImage"
                        @load="event => handleDedupSideLoad(side.key, event)"
                      >
                      <svg
                        v-if="side.ready && side.points"
                        class="shapeOverlay dedupShapeOverlay"
                        :viewBox="`0 0 ${side.size.width} ${side.size.height}`"
                        preserveAspectRatio="none"
                      >
                        <polygon :points="side.points" class="active abnormal" />
                      </svg>
                    </div>
                  </div>
                </div>
              </div>
              <div class="floatingActionBar dedupFloatingActions">
                <button type="button" class="quickActionBtn" title="上一组" @click="emit('dedup-prev')">‹</button>
                <button type="button" class="quickActionBtn good" title="重复" @click="emit('dedup-choice', '是')">✓</button>
                <button type="button" class="quickActionBtn bad" title="不重复" @click="emit('dedup-choice', '否')">✕</button>
                <button type="button" class="quickActionBtn" title="下一组" @click="emit('dedup-next')">›</button>
              </div>
            </template>
            <div v-else class="placeholder">
              <span>暂无异常重复信息</span>
            </div>
          </div>
          <div v-else-if="reviewMode && isDedupReview" class="placeholder">
            <span>正在加载去重复核图片...</span>
          </div>
          <div
            v-else-if="reviewMode && reviewDetail"
            class="reviewImageGrid"
            :class="{ singlePane: !showHeatmapPane }"
          >
            <div class="reviewImagePane">
              <div class="reviewImageTitle">
                <span>算法识别可视化结果</span>
              </div>
              <div class="reviewToolBar">
                <button
                  type="button"
                  class="pseudoToggleBtn"
                  :class="{ active: showHeatmapPane }"
                  @click="showHeatmapPane = !showHeatmapPane"
                >
                  伪彩图
                </button>
                <div class="measureTabs">
                  <button
                    type="button"
                    class="iconMeasureBtn"
                    :class="{ active: measureMode === 'pan' }"
                    title="抓手"
                    @click="setMeasureMode('pan')"
                  >
                    <svg class="handIcon" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M7.5 11.2V7.1a1.35 1.35 0 0 1 2.7 0v4.1" />
                      <path d="M10.2 11.1V5.8a1.35 1.35 0 0 1 2.7 0v5.3" />
                      <path d="M12.9 11.2V6.7a1.35 1.35 0 0 1 2.7 0v5.6" />
                      <path d="M15.6 12.3V9.2a1.35 1.35 0 0 1 2.7 0v4.5c0 4.1-2.35 6.3-6.1 6.3h-1.1c-2.5 0-3.95-1.35-5.05-3.1l-1.55-2.5a1.38 1.38 0 0 1 2.25-1.6l1.15 1.35" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    :class="{ active: measureMode === 'point' }"
                    @click="setMeasureMode('point')"
                  >
                    点击测温
                  </button>
                  <button
                    type="button"
                    :class="{ active: measureMode === 'box' }"
                    @click="setMeasureMode('box')"
                  >
                    画框测温
                  </button>
                </div>
              </div>
              <div class="reviewImageStage">
                <div
                  ref="measureWrapEl"
                  class="sourceImageWrap measureWrap"
                  :class="[
                    panClass,
                    {
                      boxMode: measureMode === 'box' || missedCaptureActive,
                      missedMode: missedCaptureActive
                    }
                  ]"
                  :style="[imageWrapStyle(reviewImageSize), zoomWrapStyle]"
                  @mousedown="handleMeasureStageMouseDown"
                  @mousemove="handleMeasureMouseMove"
                  @mouseup="handleMeasureMouseUp"
                  @mouseleave="handleMeasureMouseLeave"
                  @click="handleMeasureClick"
                  @wheel="handleWheel"
                >
                  <img
                    :key="reviewImageKey"
                    :src="reviewAlgoUrl"
                    :alt="currentImage?.name"
                    class="reviewImage"
                    @load="handleReviewSourceLoad"
                    ref="reviewImageEl"
                  >
                  <svg
                    v-if="reviewImageReady && allShapePolygons.length"
                    :key="reviewOverlayKey"
                    class="shapeOverlay"
                    :viewBox="reviewAlgoViewBox"
                    preserveAspectRatio="none"
                  >
                    <polygon
                      v-for="shape in allShapePolygons"
                      :key="shape.id"
	                      :points="shape.points"
	                      :class="{
	                        active: shape.id === activeShapeId,
	                        abnormal: shape.isDefect
	                      }"
	                    />
                  </svg>
                  <div
                    v-if="measureDragBox"
                    class="measureDragBox"
                    :style="measureDragBoxStyle"
                  ></div>
                  <div v-if="measureResultText" class="measureInfo">
                    {{ measureResultText }}
                  </div>
                </div>
              </div>
            </div>
            <div v-if="showHeatmapPane" class="reviewImagePane">
              <div class="reviewImageTitle">
                <span>原生温度伪彩图</span>
              </div>
              <div class="reviewToolBar reviewToolBarSpacer" aria-hidden="true"></div>
              <div class="reviewImageStage">
                <div
                  class="sourceImageWrap temperatureImageWrap"
                  :style="[imageWrapStyle(reviewSourceImageSize), zoomWrapStyle]"
                  :class="panClass"
                  @mousedown="handlePanMouseDown"
                  @wheel="handleWheel"
                >
                  <img
                    :key="`${reviewImageKey}-heatmap`"
                    :src="reviewHeatmapUrl || reviewSourceUrl"
                    :alt="reviewDetail.sourceImageName"
                    class="reviewImage"
                    @load="handleReviewNativeLoad"
                  >
                  <svg
                    v-if="reviewSourceImageReady && activeShapePoints"
                    class="shapeOverlay"
                    :viewBox="reviewSourceViewBox"
                    preserveAspectRatio="none"
                  >
                    <polygon :points="activeShapeSourcePoints" />
                  </svg>
                </div>
              </div>
            </div>
            <div class="floatingActionBar reviewFloatingActions">
              <button
                type="button"
                class="quickActionBtn addDefectBtn"
                :class="{ active: missedCaptureActive }"
                title="添加缺陷"
                @click="emit('start-missed-capture')"
              >
                新增
              </button>
            </div>
          </div>
          <div v-else-if="!currentImage" class="placeholder">
            <span>请选择左侧图片</span>
          </div>
          <div v-else-if="isDeferredImagePending" class="placeholder">
            <span>正在加载高清图...</span>
          </div>
          <div v-else-if="!reviewMode && reviewDetail" class="resultImageView">
            <div
              class="sourceImageWrap temperatureImageWrap resultImageWrap"
              :style="[imageWrapStyle(reviewImageSize), zoomWrapStyle]"
              :class="panClass"
              @mousedown="handlePanMouseDown"
              @wheel="handleWheel"
            >
              <img
                :key="reviewImageKey"
                :src="reviewAlgoUrl"
                :alt="currentImage?.name"
                class="mainImage"
                @load="handleReviewSourceLoad"
              >
            </div>
          </div>
          <template v-else>
            <div
              class="plainImageWrap"
              :style="zoomWrapStyle"
              :class="panClass"
              @mousedown="handlePanMouseDown"
              @wheel="handleWheel"
            >
              <img
                :src="currentImageUrl"
                :alt="currentImage?.name"
                class="mainImage"
                @load="fullImageLoaded = true"
              >
            </div>
          </template>
        </div>
      </div>
    </div>

    <div v-if="missedDialogOpen" class="missedDialogMask" @mousedown.self="cancelMissedDialog">
      <div class="missedDialog" role="dialog" aria-modal="true" aria-labelledby="missedDialogTitle">
        <div class="missedDialogHead">
          <span id="missedDialogTitle">补录信息</span>
          <button type="button" class="missedDialogClose" @click="cancelMissedDialog">×</button>
        </div>
        <div class="missedDialogBody">
          <label class="missedFormRow">
            <span>部件类型</span>
            <select v-model="missedComponentType">
              <option v-for="option in componentTypeOptions" :key="option" :value="option">{{ option }}</option>
            </select>
          </label>
          <label class="missedFormRow">
            <span>缺陷类型</span>
            <select v-model="missedDefectType">
              <option v-for="option in defectTypeOptions" :key="option" :value="option">{{ option }}</option>
            </select>
          </label>
          <div v-if="missedSaveError" class="missedSaveError">{{ missedSaveError }}</div>
        </div>
        <div class="missedDialogFooter">
          <button type="button" class="c5-btn c5-btn-default" @click="cancelMissedDialog">取消</button>
          <button type="button" class="c5-btn c5-btn-primary" :disabled="missedSaving" @click="confirmMissedDialog">
            {{ missedSaving ? '保存中' : '确认保存' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import config from '../config.js'
import { withActiveTaskId } from '../task-context.js'

const props = defineProps({
  image: {
    type: Object,
    default: null
  },
  reviewMode: {
    type: Boolean,
    default: false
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
  },
  missedCaptureActive: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits([
  'missed-cancel',
  'missed-saved',
  'start-missed-capture',
  'dedup-choice',
  'dedup-prev',
  'dedup-next'
])

const API_BASE = config.apiBase
const componentTypeOptions = ['绝缘子', '断路器', '刀闸', '套管', '避雷器', '跌落式熔断器', '其他']
const defectTypeOptions = ['一般缺陷', '严重缺陷', '危机缺陷']
const normalResultValues = new Set(['', '正常', '正常设备', 'nan', 'none', 'null', '无字段', '未找到设备'])

const currentImage = ref(null)
const scale = ref(1)
const panX = ref(0)
const panY = ref(0)
const isPanning = ref(false)
const panMoved = ref(false)
const suppressNextClick = ref(false)
const panStart = ref({ x: 0, y: 0, panX: 0, panY: 0 })
const fullImageLoaded = ref(false)
const reviewImageSize = ref({ width: 640, height: 512 })
const reviewSourceImageSize = ref({ width: 640, height: 512 })
const reviewImageEl = ref(null)
const measureWrapEl = ref(null)
const reviewImageReady = ref(false)
const reviewSourceImageReady = ref(false)
const showHeatmapPane = ref(true)
const dedupImageSizes = ref({
  image1: { width: 640, height: 512 },
  image2: { width: 640, height: 512 }
})
const dedupImageReady = ref({
  image1: false,
  image2: false
})
const measureMode = ref('pan')
const measureResult = ref(null)
const dragStart = ref(null)
const dragCurrent = ref(null)
const isDragging = ref(false)
const missedDialogOpen = ref(false)
const missedBox = ref(null)
const missedComponentType = ref(componentTypeOptions[0])
const missedDefectType = ref(defectTypeOptions[0])
const missedSaving = ref(false)
const missedSaveError = ref('')

const currentImageUrl = computed(() => {
  if (!currentImage.value) return ''
  if (currentImage.value.imageUrl) return getAssetUrl(currentImage.value.imageUrl)
  return getAssetUrl(currentImage.value.isVis
    ? `/api/vis-image/${encodeURIComponent(currentImage.value.path)}`
    : `/api/image/${encodeURIComponent(currentImage.value.path)}`)
})

const reviewMode = computed(() => props.reviewMode)
const reviewDetail = computed(() => props.reviewDetail)
const missedCaptureActive = computed(() => props.missedCaptureActive)
const isDeferredImagePending = computed(() => {
  return Boolean(currentImage.value?.deferImageLoad && !reviewDetail.value)
})
const reviewSourceUrl = computed(() => {
  if (!reviewDetail.value?.imageUrl) return ''
  return getAssetUrl(reviewDetail.value.imageUrl)
})
const reviewVisUrl = computed(() => {
  if (reviewDetail.value?.visImageUrl) return getAssetUrl(reviewDetail.value.visImageUrl)
  return currentImage.value?.isVis ? currentImageUrl.value : ''
})
const isDedupReview = computed(() => props.reviewEndpoint === 'vis-review-detail' || reviewDetail.value?.reviewType === 'dedup')
const activeDedupRow = computed(() => props.activeDedupRow)
const reviewAlgoUrl = computed(() => reviewVisUrl.value || reviewSourceUrl.value || currentImageUrl.value)
const zoomWrapStyle = computed(() => ({
  transform: `translate(${panX.value}px, ${panY.value}px) scale(${scale.value})`
}))
const panClass = computed(() => ({
  pannable: canPanImage.value,
  panning: isPanning.value
}))
const isRecognitionResultView = computed(() => !reviewMode.value && Boolean(reviewDetail.value))
const isReviewPanMode = computed(() => reviewMode.value && measureMode.value === 'pan' && !missedCaptureActive.value)
const canPanImage = computed(() => {
  if (isRecognitionResultView.value) return true
  if (isReviewPanMode.value) return true
  return !reviewMode.value && scale.value > 1
})
const reviewImageKey = computed(() => {
  if (!reviewDetail.value) return 'no-review'
  return [
    reviewDetail.value.visPath,
    reviewDetail.value.sourcePath,
    reviewDetail.value.jsonPath,
    reviewAlgoUrl.value,
    reviewSourceUrl.value
  ].filter(Boolean).join('|')
})
const reviewOverlayKey = computed(() => {
  if (!reviewDetail.value) return 'no-overlay'
  return `${reviewImageKey.value}|${reviewDetail.value.shapes?.length || 0}`
})
const reviewHeatmapUrl = computed(() => {
  if (!reviewDetail.value?.heatmapUrl) return ''
  return getAssetUrl(reviewDetail.value.heatmapUrl)
})
const activeShape = computed(() => {
  const shapes = reviewDetail.value?.shapes || []
  return shapes.find(shape => shape.id === props.activeShapeId)
})
const allShapePolygons = computed(() => {
  const scale = sourceToDisplayScale.value
  return (reviewDetail.value?.shapes || [])
    .filter(shape => shape.points?.length && isAbnormalShape(shape))
    .map(shape => ({
      id: shape.id,
      points: shape.points
        .map(point => [point[0] * scale.x, point[1] * scale.y].map(value => Number(value).toFixed(2)).join(','))
        .join(' '),
      isDefect: true
    }))
})
const activeShapePoints = computed(() => {
  if (!activeShape.value?.points?.length) return ''
  const scale = sourceToDisplayScale.value
  return activeShape.value.points
    .map(point => [point[0] * scale.x, point[1] * scale.y].map(value => Number(value).toFixed(2)).join(','))
    .join(' ')
})
const activeShapeSourcePoints = computed(() => {
  if (!activeShape.value?.points?.length) return ''
  const scale = sourceToHeatmapScale.value
  return activeShape.value.points
    .map(point => [point[0] * scale.x, point[1] * scale.y].map(value => Number(value).toFixed(2)).join(','))
    .join(' ')
})
const reviewAlgoViewBox = computed(() => `0 0 ${reviewImageSize.value.width} ${reviewImageSize.value.height}`)
const reviewSourceViewBox = computed(() => `0 0 ${reviewSourceImageSize.value.width} ${reviewSourceImageSize.value.height}`)
const dedupReviewSides = computed(() => {
  const row = activeDedupRow.value
  if (!row) return []

  return [
    buildDedupReviewSide(
      'image1',
      getDedupImageTitle(row.image1Component, row.image1Name, '图片1'),
      row.image1Component,
      row.image1Name,
      row.image1
    ),
    buildDedupReviewSide(
      'image2',
      getDedupImageTitle(row.image2Component, row.image2Name, '图片2'),
      row.image2Component,
      row.image2Name,
      row.image2
    )
  ]
})
const reviewCoordinateSize = computed(() => ({
  width: reviewDetail.value?.temperatureStats?.width
    || reviewDetail.value?.sourceImageDimensions?.width
    || reviewSourceImageSize.value.width
    || 640,
  height: reviewDetail.value?.temperatureStats?.height
    || reviewDetail.value?.sourceImageDimensions?.height
    || reviewSourceImageSize.value.height
    || 512
}))
const sourceToDisplayScale = computed(() => {
  const coordinate = reviewCoordinateSize.value
  const displayWidth = reviewImageSize.value.width || coordinate.width || 640
  const displayHeight = reviewImageSize.value.height || coordinate.height || 512
  return {
    x: coordinate.width ? displayWidth / coordinate.width : 1,
    y: coordinate.height ? displayHeight / coordinate.height : 1
  }
})
const sourceToHeatmapScale = computed(() => {
  const coordinate = reviewCoordinateSize.value
  const displayWidth = reviewSourceImageSize.value.width || coordinate.width || 640
  const displayHeight = reviewSourceImageSize.value.height || coordinate.height || 512
  return {
    x: coordinate.width ? displayWidth / coordinate.width : 1,
    y: coordinate.height ? displayHeight / coordinate.height : 1
  }
})
const measureDragBox = computed(() => {
  if (!dragStart.value || !dragCurrent.value) return null
  const left = Math.min(dragStart.value.clientX, dragCurrent.value.clientX)
  const top = Math.min(dragStart.value.clientY, dragCurrent.value.clientY)
  const width = Math.abs(dragCurrent.value.clientX - dragStart.value.clientX)
  const height = Math.abs(dragCurrent.value.clientY - dragStart.value.clientY)
  return { left, top, width, height }
})
const measureDragBoxStyle = computed(() => {
  if (!measureDragBox.value) return {}
  return {
    left: `${measureDragBox.value.left}px`,
    top: `${measureDragBox.value.top}px`,
    width: `${measureDragBox.value.width}px`,
    height: `${measureDragBox.value.height}px`
  }
})
const measureResultText = computed(() => {
  if (!measureResult.value) return ''
  if (measureResult.value.mode === 'point') {
    return `坐标 X:${measureResult.value.x}, Y:${measureResult.value.y} | 实测温度 ${formatTemp(measureResult.value.temp)}`
  }

  return `区域 X(${measureResult.value.x0}->${measureResult.value.x1}), Y(${measureResult.value.y0}->${measureResult.value.y1}) | 最高温 ${formatTemp(measureResult.value.maxTemp)} | 平均温 ${formatTemp(measureResult.value.avgTemp)}`
})

function isAbnormalResult(value) {
  const text = String(value ?? '').trim()
  return !normalResultValues.has(text) && !normalResultValues.has(text.toLowerCase())
}

function isAbnormalShape(shape) {
  if (shape?.isDefect === true) return true
  if (shape?.isDefect === false) return false
  return isAbnormalResult(shape?.overheating_result ?? shape?.defect_level ?? shape?.delta_level ?? shape?.result)
}

watch(() => [
  props.reviewDetail?.sourcePath,
  props.reviewDetail?.visPath,
  props.reviewDetail?.imageUrl,
  props.reviewDetail?.visImageUrl
], () => {
  reviewImageReady.value = false
  reviewSourceImageReady.value = false
  dedupImageReady.value = {
    image1: false,
    image2: false
  }
  measureResult.value = null
  measureMode.value = 'pan'
  scale.value = 1
  resetPanState()
  resetDragState()
  closeMissedDialog()
})

watch(() => props.missedCaptureActive, (active) => {
  measureResult.value = null
  missedSaveError.value = ''
  if (active) {
    setMeasureMode('missed', { keepMissedCapture: true })
    return
  }

  if (measureMode.value === 'missed') {
    setMeasureMode('pan', { keepMissedCapture: true })
    return
  }

  if (!missedDialogOpen.value) {
    resetDragState()
  }
})

function setImage(img) {
  currentImage.value = img
  scale.value = 1
  measureMode.value = 'pan'
  resetPanState()
  fullImageLoaded.value = false
  reviewImageReady.value = false
  reviewSourceImageReady.value = false
  measureResult.value = null
  resetDragState()
  closeMissedDialog()
}

function handleWheel(e) {
  e.preventDefault()
  const delta = e.deltaY > 0 ? -0.1 : 0.1
  scale.value = Math.max(0.5, Math.min(3, Number((scale.value + delta).toFixed(2))))
  if (scale.value <= 1) {
    resetPanState()
  }
}

defineExpose({ setImage })

function handleReviewSourceLoad(e) {
  reviewImageSize.value = {
    width: e.target.naturalWidth || 640,
    height: e.target.naturalHeight || 512
  }
  reviewImageReady.value = true
}

function handleReviewNativeLoad(e) {
  reviewSourceImageSize.value = {
    width: e.target.naturalWidth || 640,
    height: e.target.naturalHeight || 512
  }
  reviewSourceImageReady.value = true
}

function handleDedupSideLoad(key, e) {
  dedupImageSizes.value = {
    ...dedupImageSizes.value,
    [key]: {
      width: e.target.naturalWidth || 640,
      height: e.target.naturalHeight || 512
    }
  }
  dedupImageReady.value = {
    ...dedupImageReady.value,
    [key]: true
  }
}

function buildDedupReviewSide(key, title, component, fallbackImageName, fallbackComponentId) {
  const points = component?.shape?.points?.length
    ? component.shape.points.map(point => point.join(',')).join(' ')
    : ''

  return {
    key,
    title,
    componentId: component?.componentId || fallbackComponentId || '',
    imageName: component?.imageName || fallbackImageName || '',
    imageUrl: component?.imageUrl ? getAssetUrl(component.imageUrl) : '',
    points,
    size: dedupImageSizes.value[key] || { width: 640, height: 512 },
    ready: dedupImageReady.value[key]
  }
}

function getDedupImageTitle(component, fallbackImageName, fallbackTitle) {
  return component?.imageName || fallbackImageName || fallbackTitle
}

function setMeasureMode(mode, options = {}) {
  measureMode.value = mode
  measureResult.value = null
  resetDragState()
  stopPan()
  if (missedCaptureActive.value && !options.keepMissedCapture) {
    emit('missed-cancel')
  }
}

function handlePanMouseDown(e) {
  if (!canPanImage.value || e.button !== 0) return
  if (e.target?.closest?.('button, select, input, textarea')) return

  e.preventDefault()
  isPanning.value = true
  panMoved.value = false
  panStart.value = {
    x: e.clientX,
    y: e.clientY,
    panX: panX.value,
    panY: panY.value
  }
  window.addEventListener('mousemove', handlePanMouseMove)
  window.addEventListener('mouseup', handlePanMouseUp)
}

function handleMeasureStageMouseDown(e) {
  if (isBoxDrawingMode.value) {
    handleMeasureMouseDown(e)
    return
  }

  handlePanMouseDown(e)
}

function handlePanMouseMove(e) {
  if (!isPanning.value) return
  const dx = e.clientX - panStart.value.x
  const dy = e.clientY - panStart.value.y
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    panMoved.value = true
  }
  panX.value = panStart.value.panX + dx
  panY.value = panStart.value.panY + dy
}

function handlePanMouseUp() {
  stopPan()
}

function stopPan() {
  if (!isPanning.value) return
  if (panMoved.value) {
    suppressNextClick.value = true
  }
  isPanning.value = false
  window.removeEventListener('mousemove', handlePanMouseMove)
  window.removeEventListener('mouseup', handlePanMouseUp)
}

async function handleMeasureClick(e) {
  if (suppressNextClick.value) {
    suppressNextClick.value = false
    return
  }
  if (!reviewMode.value || !reviewDetail.value || missedCaptureActive.value || measureMode.value !== 'point') return
  const point = clientPointToImagePoint(e.clientX, e.clientY)
  if (!point) return

  measureResult.value = await requestMeasurement({
    mode: 'point',
    x: point.x,
    y: point.y
  })
}

function handleMeasureMouseDown(e) {
  if (!reviewMode.value || !reviewDetail.value || !isBoxDrawingMode.value) return
  const point = clientPointToImagePoint(e.clientX, e.clientY)
  if (!point) return

  e.preventDefault()
  isDragging.value = true
  dragStart.value = point
  dragCurrent.value = point
}

function handleMeasureMouseMove(e) {
  if (!isDragging.value || !isBoxDrawingMode.value) return
  const point = clientPointToImagePoint(e.clientX, e.clientY)
  if (!point) return

  dragCurrent.value = point
}

async function handleMeasureMouseUp(e) {
  if (!isDragging.value || !isBoxDrawingMode.value) return
  const point = clientPointToImagePoint(e.clientX, e.clientY)
  isDragging.value = false
  if (!point || !dragStart.value) return

  dragCurrent.value = point
  const width = Math.abs(point.x - dragStart.value.x)
  const height = Math.abs(point.y - dragStart.value.y)
  if (width < 2 || height < 2) {
    dragStart.value = null
    dragCurrent.value = null
    return
  }

  const box = normalizeImageBox(dragStart.value, point)
  if (missedCaptureActive.value) {
    missedBox.value = box
    missedComponentType.value = componentTypeOptions[0]
    missedDefectType.value = defectTypeOptions[0]
    missedSaveError.value = ''
    missedDialogOpen.value = true
    return
  }

  measureResult.value = await requestMeasurement({
    mode: 'box',
    ...box
  })
}

function handleMeasureMouseLeave() {
  if (!isDragging.value) return
  isDragging.value = false
}

function clientPointToImagePoint(clientX, clientY) {
  const img = reviewImageEl.value
  const wrap = measureWrapEl.value
  if (!img || !reviewDetail.value?.sourcePath) return null

  const rect = img.getBoundingClientRect()
  if (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null
  }

  const wrapRect = wrap?.getBoundingClientRect?.() || rect
  const wrapScaleX = wrap?.offsetWidth ? wrapRect.width / wrap.offsetWidth : scale.value
  const wrapScaleY = wrap?.offsetHeight ? wrapRect.height / wrap.offsetHeight : scale.value
  const ratioX = (clientX - rect.left) / rect.width
  const ratioY = (clientY - rect.top) / rect.height
  const coordinateSize = reviewCoordinateSize.value
  const imageXFloat = ratioX * coordinateSize.width
  const imageYFloat = ratioY * coordinateSize.height
  const imageX = Math.round(imageXFloat)
  const imageY = Math.round(imageYFloat)
  if (isDedupReview.value && imageX >= coordinateSize.width) return null

  return {
    x: Math.max(0, Math.min(coordinateSize.width - 1, imageX)),
    y: Math.max(0, Math.min(coordinateSize.height - 1, imageY)),
    clientX: (clientX - wrapRect.left) / (wrapScaleX || 1),
    clientY: (clientY - wrapRect.top) / (wrapScaleY || 1)
  }
}

const isBoxDrawingMode = computed(() => measureMode.value === 'box' || missedCaptureActive.value)

function normalizeImageBox(start, end) {
  return {
    x0: Math.min(start.x, end.x),
    y0: Math.min(start.y, end.y),
    x1: Math.max(start.x, end.x),
    y1: Math.max(start.y, end.y)
  }
}

function resetDragState() {
  dragStart.value = null
  dragCurrent.value = null
  isDragging.value = false
}

function resetPanState() {
  stopPan()
  panX.value = 0
  panY.value = 0
}

function closeMissedDialog() {
  missedDialogOpen.value = false
  missedBox.value = null
  missedSaving.value = false
  missedSaveError.value = ''
}

function cancelMissedDialog() {
  closeMissedDialog()
  resetDragState()
  emit('missed-cancel')
}

async function confirmMissedDialog() {
  if (!reviewDetail.value || !missedBox.value || missedSaving.value) return

  try {
    missedSaving.value = true
    missedSaveError.value = ''
    const res = await fetch(`${API_BASE}/api/review-missed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonPath: reviewDetail.value.jsonPath,
        jsonScope: reviewDetail.value.jsonScope,
        sourcePath: reviewDetail.value.sourcePath,
        visPath: reviewDetail.value.visPath,
        componentType: missedComponentType.value,
        defectType: missedDefectType.value,
        box: missedBox.value,
        imageWidth: reviewCoordinateSize.value.width,
        imageHeight: reviewCoordinateSize.value.height
      })
    })

    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error || '保存失败')
    }

    closeMissedDialog()
    resetDragState()
    emit('missed-saved')
  } catch (err) {
    missedSaveError.value = err.message || '保存失败'
  } finally {
    missedSaving.value = false
  }
}

async function requestMeasurement(payload) {
  const res = await fetch(`${API_BASE}/api/temperature/measure`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imagePath: reviewDetail.value.sourcePath,
      ...payload
    })
  })

  if (!res.ok) return null
  return res.json()
}

function imageWrapStyle(sizeRef) {
  const size = sizeRef?.value || sizeRef
  if (!size?.width || !size?.height) return {}
  return {
    aspectRatio: `${size.width} / ${size.height}`
  }
}

function formatTemp(value) {
  return value === null || value === undefined || Number.isNaN(Number(value))
    ? '-'
    : `${Number(value).toFixed(2)} ℃`
}

function getAssetUrl(url) {
  if (!url) return ''
  if (/^https?:\/\//.test(url)) return url
  return `${API_BASE}${withActiveTaskId(url)}`
}

onBeforeUnmount(() => {
  stopPan()
})
</script>

<style scoped>
.middleBox {
  flex: 1;
  display: flex;
  flex-direction: column;
  position: relative;
  background: #f0f0f0;
  min-width: 400px;
}

.leftArrow {
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  z-index: 10;
  background: #fff;
  padding: 8px 4px;
  cursor: pointer;
  border-radius: 0 4px 4px 0;
  box-shadow: 0 1px 4px rgba(0,0,0,0.1);
}

.leftArrow .icon {
  font-style: normal;
}

.middleBottom {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 12px;
}

.flowBox {
  flex: 1;
  background: #fff;
  border-radius: 4px;
  overflow: hidden;
  position: relative;
}

.imageContainer {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #808080;
  position: relative;
}

.reviewImageGrid {
  width: 100%;
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  padding: 12px;
  position: relative;
}

.reviewImageGrid.singlePane {
  grid-template-columns: minmax(0, 1fr);
}

.visReviewOnly {
  width: 100%;
  height: 100%;
  padding: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #707070;
  overflow: hidden;
  position: relative;
}

.dedupReviewGrid {
  width: 100%;
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}

.dedupImagePane .reviewImageTitle strong {
  min-width: 0;
  color: #cf1322;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.resultImageView {
  width: 100%;
  height: 100%;
  padding: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.resultImageWrap {
  transform-origin: center center;
}

.resultImageWrap .mainImage {
  width: 100%;
  height: auto;
}

.reviewImagePane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
  border: 1px solid #d9d9d9;
  overflow: hidden;
}

.reviewImageTitle {
  padding: 8px 10px;
  font-size: 14px;
  font-weight: 600;
  border-bottom: 1px solid #eee;
  background: #fafafa;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: 0 0 43px;
  min-height: 43px;
}

.reviewImageTitle > span {
  min-width: 0;
  max-width: 100%;
  line-height: 26px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.reviewToolBar {
  flex: 0 0 42px;
  min-height: 42px;
  padding: 7px 10px;
  border-bottom: 1px solid #eee;
  background: #fff;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}

.reviewToolBarSpacer {
  background: #fff;
}

.pseudoToggleBtn {
  min-height: 26px;
  flex: 0 0 auto;
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #333;
  border-radius: 3px;
  padding: 3px 10px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}

.pseudoToggleBtn.active {
  color: #fff;
  border-color: #1890ff;
  background: #1890ff;
}

.measureTabs {
  flex: 0 0 auto;
  margin-left: auto;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: nowrap;
  gap: 4px;
}

.measureTabs button {
  min-height: 26px;
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #333;
  border-radius: 3px;
  padding: 3px 8px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
}

.measureTabs .iconMeasureBtn {
  width: 30px;
  min-width: 30px;
  height: 26px;
  padding: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.measureTabs button:not(.iconMeasureBtn) {
  min-width: 64px;
}

.handIcon {
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.measureTabs button.active {
  color: #fff;
  border-color: #1890ff;
  background: #1890ff;
}

.reviewImageStage {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #707070;
  overflow: hidden;
}

.reviewImage {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.sourceImageWrap {
  position: relative;
  max-width: 100%;
  max-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  transform-origin: center center;
  transition: transform 0.16s ease-out;
}

.plainImageWrap {
  max-width: 100%;
  max-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  transform-origin: center center;
  transition: transform 0.16s ease-out;
}

.sourceImageWrap.pannable,
.plainImageWrap.pannable {
  cursor: grab !important;
}

.sourceImageWrap.panning,
.plainImageWrap.panning {
  cursor: grabbing !important;
  transition: none;
}

.temperatureImageWrap {
  width: 100%;
}

.measureWrap {
  cursor: crosshair;
  user-select: none;
}

.measureWrap.pannable {
  cursor: grab !important;
}

.measureWrap.panning {
  cursor: grabbing !important;
}

.measureWrap.boxMode {
  cursor: cell;
}

.measureWrap.missedMode {
  cursor: crosshair;
}

.sourceImageWrap .reviewImage {
  width: 100%;
  height: auto;
}

.dedupSourceWrap {
  width: 100%;
}

.shapeOverlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.shapeOverlay polygon {
  fill: rgba(255, 0, 0, 0.08);
  stroke: #ff1f1f;
  stroke-width: 3;
  stroke-linejoin: round;
  vector-effect: non-scaling-stroke;
  filter: drop-shadow(0 0 2px rgba(0, 0, 0, 0.95));
}

.shapeOverlay polygon.abnormal {
  fill: rgba(255, 0, 0, 0.12);
  stroke: #ff1f1f;
  stroke-width: 3;
}

.shapeOverlay polygon.active {
  fill: rgba(0, 255, 64, 0.22);
  stroke: #00ff40;
  stroke-width: 6;
  filter:
    drop-shadow(0 0 2px rgba(0, 0, 0, 1))
    drop-shadow(0 0 5px rgba(0, 255, 64, 0.95));
}

.dedupShapeOverlay polygon.active {
  fill: rgba(0, 255, 64, 0.3);
  stroke: #00ff40;
  stroke-width: 6;
}

.paneToolBtn {
  border: 1px solid #d9d9d9;
  background: #fff;
  color: #333;
  border-radius: 3px;
  padding: 3px 8px;
  font-size: 12px;
  cursor: pointer;
}

.paneToolBtn:hover {
  border-color: #1890ff;
  color: #1890ff;
}

.floatingActionBar {
  position: absolute;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(17, 24, 39, 0.55);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
}

.reviewFloatingActions {
  left: 24px;
  top: auto;
  bottom: 24px;
  flex-direction: column;
}

.dedupFloatingActions {
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
}

.quickActionBtn {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(255, 255, 255, 0.55);
  border-radius: 4px;
  background: rgba(24, 144, 255, 0.92);
  color: #fff;
  font-size: 20px;
  line-height: 1;
  font-weight: 700;
  cursor: pointer;
}

.quickActionBtn:hover,
.quickActionBtn.active {
  background: #096dd9;
  border-color: #fff;
}

.quickActionBtn.good {
  background: rgba(82, 196, 26, 0.94);
}

.quickActionBtn.bad {
  background: rgba(255, 77, 79, 0.94);
}

.addDefectBtn {
  width: 48px;
  font-size: 14px;
  letter-spacing: 0;
}

.measureInfo {
  position: absolute;
  top: 10px;
  right: 10px;
  max-width: min(420px, calc(100% - 20px));
  padding: 8px 10px;
  border-radius: 4px;
  background: rgba(17, 24, 39, 0.86);
  color: #fff;
  font-size: 13px;
  line-height: 1.5;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
  z-index: 4;
}

.measureDragBox {
  position: absolute;
  border: 2px solid #00ff66;
  background: rgba(0, 255, 102, 0.12);
  pointer-events: none;
  z-index: 3;
}

.missedDialogMask {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
  z-index: 1000;
}

.missedDialog {
  width: min(360px, calc(100vw - 32px));
  background: #fff;
  border-radius: 6px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
  overflow: hidden;
}

.missedDialogHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid #eee;
  font-size: 16px;
  font-weight: 600;
}

.missedDialogClose {
  width: 28px;
  height: 28px;
  border: 0;
  background: transparent;
  color: #666;
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
}

.missedDialogClose:hover {
  color: #1890ff;
}

.missedDialogBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
}

.missedFormRow {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
}

.missedFormRow span {
  width: 72px;
  flex-shrink: 0;
  color: #333;
}

.missedFormRow select {
  flex: 1;
  min-width: 0;
  height: 34px;
  border: 1px solid #d9d9d9;
  border-radius: 4px;
  padding: 0 8px;
  background: #fff;
  color: #333;
}

.missedSaveError {
  padding: 8px 10px;
  border: 1px solid #ffccc7;
  border-radius: 4px;
  background: #fff2f0;
  color: #cf1322;
  font-size: 13px;
}

.missedDialogFooter {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 14px 14px;
}

.c5-btn {
  border: 1px solid #d9d9d9;
  border-radius: 4px;
  padding: 6px 12px;
  cursor: pointer;
}

.c5-btn:disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

.c5-btn-default {
  background: #fff;
  color: #333;
}

.c5-btn-primary {
  border-color: #1890ff;
  background: #1890ff;
  color: #fff;
}

.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ccc;
  font-size: 18px;
  font-weight: 500;
  text-shadow: 0 1px 3px rgba(0,0,0,0.3);
}

.mainImage {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  transform-origin: center center;
  cursor: inherit;
}

</style>
