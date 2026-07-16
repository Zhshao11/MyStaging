<template>
  <div class="visPanel">
    <div class="visOperate">
      <span>可视化展示</span>
      <span @click="collapseAll">收起</span>
      <span @click="expandAll">展开</span>
    </div>
    <div class="visScrollContainer" v-loading="loading">
      <div v-if="loading" class="loading">加载中...</div>
      <div v-else-if="error" class="error">{{ error }}</div>
      <template v-else>
        <!-- 一级文件夹 -->
        <div v-for="folder in folders" :key="folder.name" class="tree-node-wrapper">
          <div
            class="tree-node level1-folder"
            :class="{ expanded: expandedFolders[folder.name] }"
            @click="toggleFolder(folder.name)"
          >
            <span class="tree-expander">{{ expandedFolders[folder.name] ? '▼' : '▶' }}</span>
            <span class="tree-icon">📁</span>
            <span class="tree-title">{{ folder.name }}</span>
          </div>
          <!-- 二级文件夹 -->
          <div class="tree-children" v-show="expandedFolders[folder.name]">
            <div
              v-for="subFolder in folder.children"
              :key="subFolder.name"
              class="tree-node-wrapper"
            >
              <div
                class="tree-node level2-folder"
                :class="{ expanded: expandedFolders2[subFolder.name] }"
                @click="toggleSubFolder(subFolder.name)"
              >
                <span class="tree-expander">{{ expandedFolders2[subFolder.name] ? '▼' : '▶' }}</span>
                <span class="tree-icon">📁</span>
                <span class="tree-title">{{ subFolder.name }}</span>
              </div>
              <!-- 图片列表 -->
              <div class="tree-children" v-show="expandedFolders2[subFolder.name]">
                <div class="image-list-container">
                  <div
                    v-for="img in subFolder.children"
                    :key="img.path"
                    class="tree-node image-node"
                    :class="{ active: selectedImage === img.path }"
                    @click="selectImage(img)"
                  >
                    <span class="tree-icon">🖼️</span>
                    <span class="tree-title">{{ img.name }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, onMounted } from 'vue'
import config from '../config.js'

const emit = defineEmits(['select-vis-image'])

const loading = ref(true)
const error = ref(null)
const folders = ref([])
const expandedFolders = reactive({})
const expandedFolders2 = reactive({})
const selectedImage = ref(null)

const API_BASE = config.apiBase

async function loadFolders() {
  try {
    loading.value = true
    const res = await fetch(`${API_BASE}/api/vis-folders`)
    if (!res.ok) throw new Error('加载失败')
    const data = await res.json()
    folders.value = data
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
  folders.value.forEach(f => {
    expandedFolders[f.name] = true
    f.children.forEach(sf => {
      expandedFolders2[sf.name] = true
    })
  })
}

function collapseAll() {
  folders.value.forEach(f => {
    expandedFolders[f.name] = false
    f.children.forEach(sf => {
      expandedFolders2[sf.name] = false
    })
  })
}

function selectImage(img) {
  selectedImage.value = img.path
  emit('select-vis-image', img)
}

onMounted(() => {
  loadFolders()
})
</script>

<style scoped>
.visPanel {
  border-top: 1px solid #ddd;
  display: flex;
  flex-direction: column;
  max-height: 300px;
}

.visOperate {
  padding: 8px 12px;
  background: #f5f5f5;
  display: flex;
  gap: 12px;
  font-size: 13px;
}

.visOperate span:first-child {
  font-weight: 600;
}

.visOperate span:last-child,
.visOperate span:nth-last-child(2) {
  color: #1890ff;
  cursor: pointer;
}

.visScrollContainer {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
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
  max-height: 200px;
  overflow-y: auto;
}

.tree-node.image-node {
  padding-left: 28px;
  color: #333;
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
</style>