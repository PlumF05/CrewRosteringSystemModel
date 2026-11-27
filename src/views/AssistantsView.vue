<script setup lang="ts">
/**
 * 助理管理页（SRS F02）：列表 + 搜索 + 新增/编辑/删除。
 *
 * 职责划分：
 * - 本组件只负责"列表展示与动作分发"；
 * - 表单与校验在 AssistantForm.vue（单一职责：弹窗表单自洽，列表不关心表单细节）；
 * - 读取走仓储，页面写入与日志走 assistantService；本层不出现 Dexie。
 */
import { computed, onMounted, ref } from 'vue'
import { Plus, Search } from '@element-plus/icons-vue'
import { assistantRepo, courseRepo } from '../db/repositories'
import { confirmAssistantTimetableStatus, removeAssistant } from '../db/assistantService'
import type { Assistant } from '../db/schema'
import { IDENTITY_LABEL } from '../utils/dict'
import AssistantForm from '../components/AssistantForm.vue'
import {
  TIMETABLE_STATUS_LABEL,
  isSchedulableStatus,
  timetableStatusOf,
  type TimetableStatus,
} from '../algorithms/timetableStatus'

const list = ref<Assistant[]>([])
const keyword = ref('')
const formVisible = ref(false)
/** null = 新增模式；有值 = 编辑该记录 */
const editing = ref<Assistant | null>(null)

/** 课表状态四分类（S1）：课程行数用于旧数据的保守回填（有课程记录 → ready） */
const courseCountBy = ref<Map<number, number>>(new Map())

function statusOf(row: Assistant): TimetableStatus {
  return timetableStatusOf(row, (courseCountBy.value.get(row.id!) ?? 0) > 0)
}

/** 删除确认（声明式对话框：不用 ElMessageBox 命令式服务，行为一致且可测） */
const confirmVisible = ref(false)
const confirmTarget = ref<Assistant | null>(null)

/** 客户端过滤（本应用数据量 ≤50 人，无需数据库层检索——简单即正确） */
const filtered = computed(() => {
  const k = keyword.value.trim()
  if (!k) return list.value
  return list.value.filter(
    (a) => a.name.includes(k) || a.studentNo.includes(k) || (a.className ?? '').includes(k),
  )
})

async function refresh() {
  list.value = await assistantRepo.list()
  const counts = new Map<number, number>()
  for (const c of await courseRepo.all()) {
    counts.set(c.assistantId, (counts.get(c.assistantId) ?? 0) + 1)
  }
  courseCountBy.value = counts
}

/**
 * 状态确认动作（S1 四分类的"确认入口"）：
 * - missing → 确认无课（老师明确该生本学期无课，可参与排班）
 * - needs_review → 标记已核对（老师已人工核过无法识别的节次）
 */
async function confirmStatus(row: Assistant, target: 'confirmed_empty' | 'ready') {
  try {
    await confirmAssistantTimetableStatus(row.id!, target)
    ElMessage.success(target === 'confirmed_empty' ? `已确认「${row.name}」无课（可参与排班）` : `已标记「${row.name}」课表核对完成`)
    await refresh()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '操作失败')
  }
}

onMounted(refresh)

function openCreate() {
  editing.value = null
  formVisible.value = true
}

function openEdit(row: Assistant) {
  editing.value = row
  formVisible.value = true
}

async function handleSaved() {
  formVisible.value = false
  await refresh()
}

function askRemove(row: Assistant) {
  confirmTarget.value = row
  confirmVisible.value = true
}

async function handleRemoveConfirmed() {
  const row = confirmTarget.value
  if (!row) return
  try {
    await removeAssistant(row.id!)
    confirmVisible.value = false
    ElMessage.success('已删除')
  } catch (err) {
    // 必须显式提示：否则用户会误以为已删除，而数据其实还在（且对话框不关）
    ElMessage.error(err instanceof Error ? err.message : '删除失败')
    return
  }
  // 刷新只影响展示，失败不应被报成"删除失败"
  await refresh().catch(() => ElMessage.warning('列表刷新失败，请手动刷新页面'))
}
</script>

<template>
  <section class="directory" aria-label="助理名单">
    <div class="toolbar">
      <el-input
        v-model="keyword"
        aria-label="搜索助理"
        placeholder="按姓名、学号或班级搜索"
        :prefix-icon="Search"
        clearable
        class="search"
      />
      <span class="list-count" aria-live="polite">{{ filtered.length }} 名助理</span>
      <el-button type="primary" :icon="Plus" @click="openCreate">新增助理</el-button>
    </div>

    <el-table :data="filtered" row-key="id">
      <el-table-column prop="name" label="姓名" width="105" class-name="assistant-name" />
      <el-table-column prop="studentNo" label="学号" width="125" class-name="student-number" show-overflow-tooltip />
      <el-table-column label="身份" width="82">
        <template #default="{ row }">
          <el-tag :type="row.identity === 'undergrad' ? 'primary' : 'success'">
            {{ IDENTITY_LABEL[row.identity as keyof typeof IDENTITY_LABEL] }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="课表状态" width="144">
        <template #default="{ row }">
          <el-tag
            v-if="isSchedulableStatus(statusOf(row as Assistant))"
            :type="statusOf(row as Assistant) === 'confirmed_empty' ? 'success' : 'primary'"
            size="small"
          >
            {{ TIMETABLE_STATUS_LABEL[statusOf(row as Assistant)] }}
          </el-tag>
          <template v-else>
            <el-tag type="warning" size="small">{{ TIMETABLE_STATUS_LABEL[statusOf(row as Assistant)] }}</el-tag>
            <el-button
              link
              type="primary"
              size="small"
              class="status-action"
              @click="confirmStatus(row as Assistant, statusOf(row as Assistant) === 'missing' ? 'confirmed_empty' : 'ready')"
            >
              {{ statusOf(row as Assistant) === 'missing' ? '确认无课' : '已核对' }}
            </el-button>
          </template>
        </template>
      </el-table-column>
      <el-table-column label="值班节数" width="110">
        <template #default="{ row }">
          <el-tag
            v-if="row.customMinSections !== undefined || row.customMaxSections !== undefined"
            size="small"
            type="warning"
          >
            {{ row.customMinSections ?? '全' }}~{{ row.customMaxSections ?? '全' }}
          </el-tag>
          <span v-else class="muted">跟随全局</span>
        </template>
      </el-table-column>
      <el-table-column prop="phone" label="联系电话" width="130" />
      <el-table-column prop="qq" label="QQ" width="110" />
      <el-table-column prop="className" label="班级" min-width="114" show-overflow-tooltip />
      <el-table-column label="操作" width="112" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row as Assistant)">编辑</el-button>
          <el-button link type="danger" @click="askRemove(row as Assistant)">删除</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <el-empty :image-size="68" :description="keyword.trim() ? '没有符合搜索条件的助理' : '暂无助理，点击「新增助理」建档'" />
      </template>
    </el-table>
  </section>

  <AssistantForm v-model="formVisible" :assistant="editing" @saved="handleSaved" />

  <el-dialog v-model="confirmVisible" title="删除确认" width="420px" :close-on-click-modal="false">
    <span>确定删除助理「{{ confirmTarget?.name }}」？其课程表和已写入排班将一并删除。</span>
    <template #footer>
      <el-button @click="confirmVisible = false">取消</el-button>
      <el-button type="danger" @click="handleRemoveConfirmed">删除</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.directory {
  overflow: hidden;
  border: 1px solid var(--crsm-line);
  border-radius: 11px;
  background: var(--crsm-surface);
  box-shadow: var(--crsm-shadow-card);
}
.toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--crsm-line);
}
.search { flex: 1 1 160px; max-width: 320px; }
.list-count { margin-left: auto; font-size: 12px; color: var(--crsm-muted); }
.status-action { margin-left: 6px; }
.directory :deep(td.assistant-name) { font-weight: 650; }
.directory :deep(td.student-number) { font-variant-numeric: tabular-nums; }
.muted { color: var(--el-text-color-secondary); font-size: 12px; }
</style>
