<template>
  <div class="rightBox">
    <div v-if="reviewMode" class="reviewPanel">
      <div class="reviewTitleBar">
        <div class="reviewTitle">{{ isDedupReview ? '去重复核面板' : '目标复核面板' }}</div>
        <button
          type="button"
          class="c5-btn c5-btn-primary oneClickReviewBtn"
          :disabled="!reviewDetail || savingReview || savingDedupReview"
          @click="isDedupReview ? confirmAllDedupAndNext() : confirmAllAndNext()"
        >
          {{ savingReview || savingDedupReview ? '保存中...' : '一键确认' }}
        </button>
      </div>
      <div v-if="!reviewDetail" class="reviewEmpty">
        {{ isDedupReview ? '请选择过去重复核图片' : '请选择过热复核图片' }}
      </div>
      <template v-else-if="isDedupReview">
        <div v-if="currentDedupRow" class="dedupCurrentCard">
          <div class="dedupProgressRow">
            <div class="dedupProgress">第 {{ activeDedupIndex + 1 }} / {{ dedupRows.length }} 组</div>
            <span
              class="reviewDoneBadge"
              :class="{ active: isDedupRowReviewed(currentDedupRow) }"
              :title="isDedupRowReviewed(currentDedupRow) ? '已复核' : '未复核'"
            >✓</span>
          </div>
          <div class="dedupPair">
            <div>
              <span>图片1</span>
              <strong :title="currentDedupRow.image1Name">{{ currentDedupRow.image1 }}</strong>
              <em>{{ currentDedupRow.image1Name }}</em>
            </div>
            <div>
              <span>图片2</span>
              <strong :title="currentDedupRow.image2Name">{{ currentDedupRow.image2 }}</strong>
              <em>{{ currentDedupRow.image2Name }}</em>
            </div>
          </div>
          <div class="dedupInfoRow">
            <span>过热结果：</span>
            <strong>{{ currentDedupRow.overheatingResult || '-' }}</strong>
          </div>
          <div class="dedupInfoRow">
            <span>是否为重复部件：</span>
            <div class="dedupChoiceGroup">
              <label>
                <input
                  type="radio"
                  :name="`dedup-current-${reviewDetail.visPath}-${currentDedupKey}`"
                  value="是"
                  v-model="dedupSelections[currentDedupKey]"
                >
                <span>是</span>
              </label>
              <label>
                <input
                  type="radio"
                  :name="`dedup-current-${reviewDetail.visPath}-${currentDedupKey}`"
                  value="否"
                  v-model="dedupSelections[currentDedupKey]"
                >
                <span>否</span>
              </label>
            </div>
          </div>
        </div>
        <div v-else class="reviewEmpty">暂无异常重复信息</div>

        <div v-if="dedupRows.length" class="dedupGroupList">
          <button
            v-for="(row, index) in dedupRows"
            :key="row.id || index"
            type="button"
            class="dedupGroupBtn"
            :class="{ active: index === activeDedupIndex, reviewed: isDedupRowReviewed(row) }"
            :title="isDedupRowReviewed(row) ? `第 ${index + 1} 组：已复核` : `第 ${index + 1} 组：未复核`"
            @click="setActiveDedupIndex(index)"
          >
            <span>{{ index + 1 }}</span>
            <span v-if="isDedupRowReviewed(row)" class="dedupGroupCheck">✓</span>
          </button>
        </div>

        <div class="reviewFooter dedupFooter">
          <button
            type="button"
            class="c5-btn c5-btn-default"
            :disabled="!dedupRows.length || activeDedupIndex <= 0 || savingDedupReview"
            @click="setActiveDedupIndex(activeDedupIndex - 1)"
          >
            上一组
          </button>
          <button
            type="button"
            class="c5-btn c5-btn-primary"
            :disabled="!dedupRows.length || savingDedupReview"
            @click="saveDedupReview"
          >
            {{ savingDedupReview ? '保存中...' : '保存并下一未复核' }}
          </button>
          <div v-if="saveMessage" class="saveMessage">{{ saveMessage }}</div>
        </div>
      </template>
      <template v-else>
        <div class="reviewMeta">
          <div>图片：{{ reviewDetail.sourceImageName }}</div>
          <div>缺陷数：{{ defectShapes.length }}</div>
        </div>

        <div
          v-for="shape in defectShapes"
          :key="shape.id"
          class="reviewCard"
          :class="{ active: shape.id === activeShapeId }"
        >
          <div class="reviewCardHead">
            <div class="reviewCardTitle">
              <span>部件 {{ shape.id }}：{{ shape.label }}</span>
              <span
                class="reviewDoneBadge"
                :class="{ active: isShapeReviewed(shape) }"
                :title="isShapeReviewed(shape) ? '已复核' : '未复核'"
              >
                ✓
              </span>
            </div>
            <button type="button" class="c5-btn c5-btn-default" @click="emit('highlight-shape', shape.id)">高亮</button>
          </div>
          <div class="reviewStats">
            <div>算法：{{ shape.overheating_result || '-' }}</div>
            <div>最高温：{{ formatTemp(shape.max_temp) }}</div>
            <div>平均温：{{ formatTemp(shape.avg_temp) }}</div>
            <div>温差：{{ formatTemp(shape.max_diff) }}</div>
          </div>
          <div class="reviewOptions">
            <button
              v-for="option in reviewOptions"
              :key="option.value"
              type="button"
              class="reviewIconBtn"
              :class="{ active: reviewSelections[shape.id] === option.value }"
              :title="option.label"
              :aria-label="option.label"
              @click="setShapeReview(shape, option.value)"
            >
              <span aria-hidden="true">{{ option.icon }}</span>
              <span>{{ option.label }}</span>
            </button>
          </div>
        </div>
        <div v-if="!defectShapes.length" class="reviewEmpty">当前图片暂无缺陷部件</div>

        <div class="reviewFooter">
          <button
            type="button"
            class="c5-btn c5-btn-primary"
            :disabled="savingReview"
            @click="saveReview"
          >
            {{ savingReview ? '保存中...' : '保存并下一张' }}
          </button>
          <div v-if="saveMessage" class="saveMessage">{{ saveMessage }}</div>
        </div>
      </template>
    </div>

    <template v-else>
    <!-- Tabs -->
    <div class="tabBox">
      <div
        class="tab"
        :class="{ active: activeTab === 0 }"
        @click="activeTab = 0"
      >
        缺陷详情列表
      </div>
      <div
        class="tab"
        :class="{ active: activeTab === 1 }"
        @click="activeTab = 1"
      >
        所有缺陷列表
      </div>
      <div
        class="tab"
        :class="{ active: activeTab === 2 }"
        @click="activeTab = 2"
      >
        红外照片详情
      </div>
    </div>

    <!-- Tab 0: Defect Detail -->
    <div class="rightBoxDiv defeteItemBox" v-show="activeTab === 0">
      <div v-if="!reviewDetail" class="emptyPanel">请选择识别结果图片</div>
      <div v-else-if="!currentDefects.length" class="emptyPanel">当前图片暂无缺陷信息</div>
      <div
        v-for="defect in currentDefects"
        v-else
        :key="defect.id"
        class="dataCard"
        :class="{ active: defect.shapeId === activeShapeId }"
      >
        <div class="dataCardHead">
          <span>{{ defect.label || '缺陷部件' }}</span>
                </div>
        <div v-for="field in defect.fields" :key="field.label" class="dataRow">
          <span>{{ field.label }}：</span>
          <strong>{{ field.value }}</strong>
        </div>
      </div>
    </div>

    <!-- Tab 1: All Defect List -->
    <div class="rightBoxDiv allDefectBox" v-show="activeTab === 1">
      <div class="summaryBar">
        当前文件夹缺陷数：{{ folderDefects.length }}
      </div>
      <div class="tableWrapper">
        <table class="c5-table allDefectTable">
          <thead>
            <tr>
              <th>序号</th>
              <th>缺陷部件</th>
              <th>缺陷等级</th>
              <th>缺陷描述</th>
              <th>图片名称</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="defect in folderDefects" :key="defect.id">
              <td>{{ defect.index }}</td>
              <td :title="defect.label">{{ defect.label || '-' }}</td>
              <td>{{ defect.defectLevel || '-' }}</td>
              <td :title="defect.description">{{ defect.description || '-' }}</td>
              <td :title="defect.imageName">{{ defect.imageName || '-' }}</td>
            </tr>
            <tr v-if="!folderDefects.length" class="no-records-found">
              <td colspan="5">暂无数据</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 2: Infrared Photo Detail -->
    <div class="rightBoxDiv defeteItemBox" v-show="activeTab === 2">
      <div v-if="!reviewDetail" class="emptyPanel">请选择识别结果图片</div>
      <div v-else-if="!photoDetailGroups.length" class="emptyPanel">暂无红外照片详情</div>
      <div v-for="group in photoDetailGroups" v-else :key="group.name" class="detailGroup">
        <div class="baseTitle"><span>|</span>{{ group.name }}</div>
        <div v-for="item in group.items" :key="`${group.name}-${item.label}`" class="dataRow photoRow">
          <span>{{ item.label }}：</span>
          <strong>{{ item.value }}</strong>
        </div>
      </div>
    </div>
    </template>
  </div>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue'
import config from '../config.js'

const props = defineProps({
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
  dedupChoicePatch: {
    type: Object,
    default: null
  },
  dedupNavigationCommand: {
    type: Object,
    default: null
  },
  missedCaptureActive: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits([
  'highlight-shape',
  'start-missed-capture',
  'dedup-row-change',
  'select-defect-image',
  'review-progress-updated',
  'dedup-review-progress-updated',
  'advance-overheat-review',
  'advance-dedup-review'
])

const activeTab = ref(0)
const API_BASE = config.apiBase
const reviewOptions = [
  { value: '正确', label: '正确', icon: '✓' },
  { value: '错误', label: '错误', icon: '✕' }
]
const reviewSelections = reactive({})
const reviewedShapeIds = reactive({})
const dedupSelections = reactive({})
const reviewedDedupIds = reactive({})
const activeDedupIndex = ref(0)
const saveMessage = ref('')
const savingReview = ref(false)
const savingDedupReview = ref(false)
const isDedupReview = computed(() => {
  return props.reviewEndpoint === 'vis-review-detail' ||
    props.reviewDetail?.reviewType === 'dedup' ||
    Array.isArray(props.reviewDetail?.dedupRows)
})
const dedupRows = computed(() => props.reviewDetail?.dedupRows || [])
const currentDedupRow = computed(() => dedupRows.value[activeDedupIndex.value] || null)
const currentDedupKey = computed(() => currentDedupRow.value?.id || activeDedupIndex.value)
const defectShapes = computed(() => (props.reviewDetail?.shapes || []).filter(shape => shape.isDefect))
const currentDefects = computed(() => props.reviewDetail?.currentDefects || [])
const folderDefects = computed(() => props.reviewDetail?.folderDefects || [])
const allDefects = computed(() => props.reviewDetail?.allDefects || folderDefects.value)
const photoDetailGroups = computed(() => {
  const grouped = new Map()
  ;(props.reviewDetail?.photoDetails || []).forEach(item => {
    const groupName = item.group || '基本'
    if (!grouped.has(groupName)) grouped.set(groupName, [])
    grouped.get(groupName).push(item)
  })

  return Array.from(grouped.entries()).map(([name, items]) => ({ name, items }))
})

watch(() => [
  props.reviewDetail?.sourcePath,
  props.reviewDetail?.visPath,
  props.reviewDetail?.dedupRows
], () => {
  Object.keys(reviewSelections).forEach(key => delete reviewSelections[key])
  Object.keys(reviewedShapeIds).forEach(key => delete reviewedShapeIds[key])
  Object.keys(dedupSelections).forEach(key => delete dedupSelections[key])
  Object.keys(reviewedDedupIds).forEach(key => delete reviewedDedupIds[key])
  saveMessage.value = ''

  if (props.reviewDetail?.reviewType === 'dedup') {
    const rows = props.reviewDetail?.dedupRows || []
    const requestedIndex = rows.findIndex(row => row.id === props.activeDedupRow?.id)
    activeDedupIndex.value = requestedIndex >= 0 ? requestedIndex : 0
    rows.forEach((row, index) => {
      const id = row.id || index
      dedupSelections[id] = row.duplicate || '是'
      reviewedDedupIds[id] = Boolean(row.reviewed)
    })
    emit('dedup-row-change', rows[activeDedupIndex.value] || null)
    return
  }

  defectShapes.value.forEach(shape => {
    reviewSelections[shape.id] = normalizeOverheatReviewChoice(shape.reviewStatus?.humanReview)
    reviewedShapeIds[shape.id] = Boolean(shape.reviewStatus?.reviewed)
  })
}, { immediate: true })

watch(() => props.activeDedupRow?.id, (rowId) => {
  if (!rowId) return
  const index = dedupRows.value.findIndex(row => row.id === rowId)
  if (index >= 0 && index !== activeDedupIndex.value) {
    activeDedupIndex.value = index
  }
})

watch(() => props.dedupChoicePatch?.seq, () => {
  const patch = props.dedupChoicePatch
  if (!patch?.id || !['是', '否'].includes(patch.choice)) return

  const index = dedupRows.value.findIndex(row => row.id === patch.id)
  if (index >= 0 && index !== activeDedupIndex.value) {
    setActiveDedupIndex(index)
  }
  dedupSelections[patch.id] = patch.choice
  saveMessage.value = patch.choice === '是' ? '已标记为重复' : '已标记为不重复'
})

watch(() => props.dedupNavigationCommand?.seq, () => {
  const command = props.dedupNavigationCommand
  if (!command?.direction || !dedupRows.value.length) return

  if (command.direction === 'prev') {
    setActiveDedupIndex(activeDedupIndex.value - 1)
  } else if (command.direction === 'next') {
    setActiveDedupIndex(activeDedupIndex.value + 1)
  }
})

function formatTemp(value) {
  const rawValue = value && typeof value === 'object' ? value.value : value
  return rawValue === null || rawValue === undefined || rawValue === '' ? '-' : `${Number(rawValue).toFixed(1)} ℃`
}

function normalizeOverheatReviewChoice(value) {
  const normalized = String(value || '').trim()
  if (!normalized || normalized === '正确' || normalized === '完全正确') return '正确'
  return '错误'
}

function buildReviewRow(shape, humanReview = reviewSelections[shape.id] || '正确') {
  return {
    image_name: props.reviewDetail.sourcePath,
    shape_id: shape.id,
    object_id: shape.id,
    label: shape.label,
    algo_result: shape.overheating_result,
    human_review: humanReview
  }
}

function buildReviewRows() {
  return defectShapes.value.map(shape => buildReviewRow(shape))
}

function isShapeReviewed(shape) {
  return Boolean(reviewedShapeIds[shape.id])
}

function isDedupRowReviewed(row) {
  return Boolean(reviewedDedupIds[row?.id])
}

async function markReviewRows(rows) {
  const res = await fetch(`${API_BASE}/api/review-progress/mark`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || data.message || '更新复核状态失败')
  }
  emit('review-progress-updated', data.progress)
  return data
}

async function setShapeReview(shape, value) {
  reviewSelections[shape.id] = value
  reviewedShapeIds[shape.id] = true

  try {
    await markReviewRows([buildReviewRow(shape, value)])
  } catch (err) {
    saveMessage.value = err.message || '更新复核状态失败'
  }
}

async function postReviewRows(rows) {
  const res = await fetch(`${API_BASE}/api/review-results`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || data.message || '保存失败')
  }
  return data
}

async function saveReview() {
  if (!props.reviewDetail || savingReview.value) return
  savingReview.value = true
  saveMessage.value = ''

  try {
    const rows = buildReviewRows()
    const data = await postReviewRows(rows)
    rows.forEach(row => {
      reviewedShapeIds[row.shape_id] = true
    })
    emit('review-progress-updated', data.progress)
    saveMessage.value = `已保存 ${rows.length} 条，跳转中...`
    savingReview.value = false
    advanceAfterOverheatSave(rows.length)
  } catch (err) {
    saveMessage.value = err.message || '保存失败'
  } finally {
    savingReview.value = false
  }
}

async function confirmAllAndNext() {
  if (!props.reviewDetail || savingReview.value) return

  defectShapes.value.forEach(shape => {
    reviewSelections[shape.id] = '正确'
    reviewedShapeIds[shape.id] = true
  })

  savingReview.value = true
  saveMessage.value = ''

  try {
    const rows = buildReviewRows()
    const data = await postReviewRows(rows)
    emit('review-progress-updated', data.progress)
    saveMessage.value = `已保存 ${rows.length} 条，跳转中...`
    savingReview.value = false
    advanceAfterOverheatSave(rows.length)
  } catch (err) {
    saveMessage.value = err.message || '保存失败'
    savingReview.value = false
  }
}

function advanceAfterOverheatSave(savedCount) {
  emit('advance-overheat-review', {
    done: (hasNext) => {
      if (!hasNext) {
        saveMessage.value = `已保存 ${savedCount} 条，已完成全部过热复核`
      }
    }
  })
}

async function saveDedupReview() {
  if (!props.reviewDetail?.visPath || !currentDedupRow.value || savingDedupReview.value) return
  savingDedupReview.value = true
  saveMessage.value = ''

  const id = currentDedupRow.value.id || activeDedupIndex.value
  const rows = [{
    id,
    duplicate: dedupSelections[id] || '是'
  }]

  try {
    const data = await postDedupReviewRows(rows)
    reviewedDedupIds[id] = true
    emit('dedup-review-progress-updated', data.progress)

    const nextIndex = dedupRows.value.findIndex((row, index) =>
      index > activeDedupIndex.value && !isDedupRowReviewed(row)
    )
    if (nextIndex >= 0) {
      saveMessage.value = '已保存，已切到下一未复核组'
      setActiveDedupIndex(nextIndex)
    } else {
      saveMessage.value = '已保存当前组，正在定位下一未复核组'
      savingDedupReview.value = false
      advanceAfterDedupSave('已保存当前组')
    }
  } catch (err) {
    saveMessage.value = err.message || '保存失败'
  } finally {
    savingDedupReview.value = false
  }
}

async function postDedupReviewRows(rows) {
  const res = await fetch(`${API_BASE}/api/dedup-review-results`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      visPath: props.reviewDetail.visPath,
      rows
    })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || '保存失败')
  }
  return data
}

async function confirmAllDedupAndNext() {
  if (!props.reviewDetail?.visPath || !dedupRows.value.length || savingDedupReview.value) return
  savingDedupReview.value = true
  saveMessage.value = ''

  const rows = dedupRows.value.map((row, index) => {
    const id = row.id || index
    const duplicate = dedupSelections[id] || row.duplicate || '是'
    dedupSelections[id] = duplicate
    return { id, duplicate }
  })

  try {
    const data = await postDedupReviewRows(rows)
    rows.forEach(row => {
      reviewedDedupIds[row.id] = true
    })
    emit('dedup-review-progress-updated', data.progress)
    saveMessage.value = `已确认 ${rows.length} 组，正在定位下一未复核组`
    savingDedupReview.value = false
    advanceAfterDedupSave(`已确认 ${rows.length} 组`)
  } catch (err) {
    saveMessage.value = err.message || '保存失败'
  } finally {
    savingDedupReview.value = false
  }
}

function advanceAfterDedupSave(savedMessage) {
  emit('advance-dedup-review', {
    done: (hasNext) => {
      if (!hasNext) {
        saveMessage.value = `${savedMessage}，已完成全部去重复核`
      }
    }
  })
}

function setActiveDedupIndex(index) {
  const nextIndex = Math.max(0, Math.min(dedupRows.value.length - 1, index))
  activeDedupIndex.value = nextIndex
  saveMessage.value = ''
  emit('dedup-row-change', dedupRows.value[nextIndex] || null)
}

function selectDefect(defect) {
  emit('select-defect-image', defect)
  if (typeof defect?.shapeId === 'number') {
    emit('highlight-shape', defect.shapeId)
  }
}
</script>

<style scoped>
.rightBox {
  width: 320px;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-left: 1px solid #ddd;
  height: 100%;
}

.reviewPanel {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
}

.reviewTitleBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}

.reviewTitle {
  min-width: 0;
  flex: 1;
  font-size: 16px;
  font-weight: 600;
}

.oneClickReviewBtn {
  flex: 0 0 auto;
  padding: 4px 10px;
  font-size: 12px;
  white-space: nowrap;
}

.reviewEmpty {
  color: #666;
  padding: 20px 0;
  text-align: center;
}

.reviewMeta {
  font-size: 13px;
  color: #555;
  padding: 8px;
  background: #f7f7f7;
  border: 1px solid #eee;
  margin-bottom: 10px;
}

.dedupTableWrapper {
  width: 100%;
  overflow-x: auto;
}

.dedupCurrentCard {
  border: 1px solid #d9e8ff;
  background: #f6fbff;
  padding: 10px;
  margin-bottom: 10px;
}

.dedupProgress {
  font-size: 13px;
  font-weight: 600;
  color: #1890ff;
  margin-bottom: 8px;
}

.dedupProgressRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dedupPair {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  margin-bottom: 8px;
}

.dedupPair div {
  border: 1px solid #e5e7eb;
  background: #fff;
  padding: 8px;
}

.dedupPair span,
.dedupPair em {
  display: block;
  font-style: normal;
  color: #666;
  font-size: 12px;
}

.dedupPair strong {
  display: block;
  color: #111827;
  font-size: 14px;
  margin: 4px 0;
  word-break: break-all;
}

.dedupInfoRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  line-height: 1.7;
}

.dedupGroupList {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 0;
  border-top: 1px solid #eee;
  border-bottom: 1px solid #eee;
}

.dedupGroupBtn {
  position: relative;
  width: 28px;
  height: 28px;
  border: 1px solid #d9d9d9;
  background: #fff;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}

.dedupGroupBtn.reviewed:not(.active) {
  border-color: #73d13d;
  color: #237804;
  background: #f6ffed;
}

.dedupGroupCheck {
  position: absolute;
  top: 1px;
  right: 2px;
  color: currentColor;
  font-size: 9px;
  line-height: 1;
}

.dedupGroupBtn.active {
  border-color: #1890ff;
  background: #1890ff;
  color: #fff;
}

.dedupReviewTable {
  table-layout: fixed;
}

.dedupReviewTable th,
.dedupReviewTable td {
  word-break: break-all;
}

.dedupReviewTable th:nth-child(1),
.dedupReviewTable th:nth-child(2) {
  width: 30%;
}

.dedupReviewTable th:nth-child(3) {
  width: 40%;
}

.dedupChoiceGroup {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  white-space: nowrap;
}

.dedupChoiceGroup label {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.reviewCard {
  border: 1px solid #ddd;
  padding: 10px;
  margin-bottom: 10px;
  background: #fff;
}

.reviewDefectSection {
  border: 1px solid #e5e7eb;
  background: #fafafa;
  padding: 10px;
  margin-bottom: 10px;
}

.emptyInline {
  color: #888;
  font-size: 13px;
  padding: 8px 0 2px;
}

.reviewDefectItem {
  width: 100%;
  border: 1px solid #e5e7eb;
  background: #fff;
  padding: 8px;
  margin-top: 8px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 8px;
  text-align: left;
  cursor: pointer;
}

.reviewDefectItem:hover,
.reviewDefectItem.active {
  border-color: #1890ff;
  background: #f0f7ff;
}

.reviewDefectItem span,
.reviewDefectItem strong,
.reviewDefectItem em {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reviewDefectItem span {
  font-weight: 600;
  color: #111827;
}

.reviewDefectItem strong {
  color: #cf1322;
  font-size: 12px;
}

.reviewDefectItem em {
  grid-column: 1 / -1;
  color: #666;
  font-size: 12px;
  font-style: normal;
}

.reviewDefectItem.compact {
  padding: 6px 8px;
  margin-top: 6px;
}

.reviewAllDefectList {
  max-height: 220px;
  overflow-y: auto;
}

.reviewCard.active {
  border-color: #1890ff;
  background: #f0f7ff;
}

.reviewCardHead {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}

.reviewCardTitle {
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.reviewCardTitle > span:first-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reviewDoneBadge {
  flex: 0 0 16px;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1px solid #d9d9d9;
  background: #f5f5f5;
  color: transparent;
  font-size: 11px;
  line-height: 1;
  font-weight: 700;
}

.reviewDoneBadge.active {
  border-color: #52c41a;
  background: #52c41a;
  color: #fff;
}

.reviewStats {
  font-size: 12px;
  color: #555;
  line-height: 1.7;
  margin-bottom: 8px;
}

.reviewOptions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
}

.reviewIconBtn {
  min-width: 76px;
  height: 34px;
  padding: 0 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid #d9d9d9;
  border-radius: 4px;
  background: #fff;
  color: #333;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}

.reviewIconBtn span:first-child {
  font-size: 16px;
  font-weight: 700;
}

.reviewIconBtn:hover,
.reviewIconBtn.active {
  border-color: #1890ff;
  background: #1890ff;
  color: #fff;
}

.missedBox {
  border-top: 1px solid #eee;
  padding-top: 12px;
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.reviewSubTitle {
  font-weight: 600;
  font-size: 14px;
}

.missedBox .c5-btn.active {
  border-color: #faad14;
  background: #faad14;
}

.reviewFooter {
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.dedupFooter {
  align-items: flex-start;
}

.saveMessage {
  font-size: 12px;
  color: #1890ff;
}

.tabBox {
  display: flex;
  border-bottom: 1px solid #ddd;
  background: #f5f5f5;
}

.tab {
  flex: 1;
  padding: 12px 8px;
  text-align: center;
  cursor: pointer;
  font-size: 13px;
  border-right: 1px solid #ddd;
}

.tab:last-child {
  border-right: none;
}

.tab.active {
  background: #fff;
  color: #1890ff;
  font-weight: 500;
  border-bottom: 2px solid #1890ff;
  margin-bottom: -1px;
}

.rightBoxDiv {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
}

.c5-btn {
  padding: 6px 16px;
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

.emptyPanel {
  padding: 24px 0;
  color: #888;
  text-align: center;
  font-size: 13px;
}

.dataCard {
  border: 1px solid #e5e7eb;
  border-radius: 4px;
  padding: 10px;
  margin-bottom: 10px;
  background: #fff;
}

.dataCard.active {
  border-color: #1890ff;
  background: #f0f7ff;
}

.dataCardHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid #f0f0f0;
  font-size: 14px;
  font-weight: 600;
}

.dataRow {
  display: grid;
  grid-template-columns: 86px minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  margin-bottom: 7px;
  font-size: 13px;
  line-height: 1.45;
}

.dataRow span {
  color: #666;
}

.dataRow strong {
  color: #222;
  font-weight: 500;
  word-break: break-all;
}

/* Tab 1 styles */
.allDefectBox {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.summaryBar {
  padding: 8px 10px;
  border: 1px solid #e5e7eb;
  border-radius: 4px;
  background: #f8fafc;
  color: #333;
  font-size: 13px;
}

.tableWrapper {
  flex: 1;
  overflow-y: auto;
  max-height: 400px;
  border: 1px solid #eee;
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

.allDefectTable {
  table-layout: fixed;
}

.allDefectTable th:nth-child(1) {
  width: 44px;
}

.allDefectTable th:nth-child(2),
.allDefectTable th:nth-child(3) {
  width: 70px;
}

.allDefectTable td {
  word-break: break-all;
}

.no-records-found td {
  color: #999;
}

/* Tab 2 styles */
.baseTitle {
  font-size: 13px;
  font-weight: 500;
  margin: 16px 0 10px 0;
  padding-left: 15px;
}

.baseTitle span {
  color: #1890ff;
  margin-right: 8px;
}

.detailGroup {
  margin-bottom: 12px;
}

.photoRow {
  padding: 0 15px;
  grid-template-columns: 92px minmax(0, 1fr);
}
</style>
