<script setup lang="ts">
/**
 * 仪表盘（S6 / FE-22 升级，2026-10-26）：从"数量展示"升级为**可行动信息**——
 * 缺课表/待核对、当前排班缺口、方案是否需要复核（写入后输入已变化）、快照数量，
 * 每项可点击直达对应页面处理；保留最近操作记录。
 */
import { onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { ArrowRight, Calendar, Camera, Reading, User } from '@element-plus/icons-vue'
import { operationLogRepo, scheduleSnapshotRepo } from '../db/repositories'
import { readScheduleInputs } from '../db/scheduleService'
import { evaluateSchedule } from '../algorithms/evaluate'
import { timetableStatusOf } from '../algorithms/timetableStatus'

const assistantCount = ref(0)
const courseCount = ref(0)
const snapshotCount = ref(0)
const scheduledWeekCount = ref(0)
const recentLogs = ref<{ id?: number; operatedAt: string; action: string }[]>([])
const loading = ref(true)
const loadFailed = ref(false)

/** 可行动项（FE-22：缺课表/待核对、缺口、需复核、无排班） */
const actionItems = ref<
  Array<{ key: string; level: 'error' | 'warning' | 'info'; title: string; detail: string; to: string }>
>([])

async function loadDashboard() {
  loading.value = true
  loadFailed.value = false
  try {
    const [input, snapshots, logs] = await Promise.all([
      readScheduleInputs(),
      scheduleSnapshotRepo.count(),
      operationLogRepo.recent(5),
    ])
    actionItems.value = buildActions(input)
    assistantCount.value = input.assistants.length
    courseCount.value = input.assistants.reduce((total, a) => total + (a.pendingTimeCourses?.length ?? 0), input.courses.length)
    snapshotCount.value = snapshots
    scheduledWeekCount.value = new Set(input.duties.map((row) => row.weekNo)).size
    recentLogs.value = logs
  } catch {
    loadFailed.value = true
  } finally {
    loading.value = false
  }
}

onMounted(loadDashboard)

/** 人员、课程、排班和规则使用同一份读取快照。 */
function buildActions({ assistants, courses, duties, rules, revision, writeRevision }: Awaited<ReturnType<typeof readScheduleInputs>>) {
  const items: typeof actionItems.value = []
  const reschedule = rules.uniformMode ? '重新生成方案' : '使用增量重排'

  // ① 课表状态：缺课表 / 待核对（不可参与排班的人）
  const courseCountBy = new Map<number, number>()
  for (const c of courses) courseCountBy.set(c.assistantId, (courseCountBy.get(c.assistantId) ?? 0) + 1)
  const missing = assistants.filter((a) => timetableStatusOf(a, (courseCountBy.get(a.id!) ?? 0) > 0) === 'missing')
  const needReview = assistants.filter((a) => a.timetableStatus === 'needs_review')
  if (missing.length > 0) {
    items.push({
      key: 'missing',
      level: 'warning',
      title: `${missing.length} 人未导入课表（未参与自动排班）`,
      detail: `${missing.slice(0, 5).map((a) => a.name).join('、')}${missing.length > 5 ? ' 等' : ''}——请导入课表或确认无课`,
      to: '/courses',
    })
  }
  if (needReview.length > 0) {
    items.push({
      key: 'review',
      level: 'warning',
      title: `${needReview.length} 人课表含无法识别节次（待核对）`,
      detail: `${needReview.slice(0, 5).map((a) => a.name).join('、')}${needReview.length > 5 ? ' 等' : ''}——请到课程管理修正节次`,
      to: '/courses',
    })
  }

  // ② 当前排班：是否存在 / 是否有缺口（按最近一个有排班的周评价）/ 是否需要复核
  if (duties.length === 0) {
    if (assistants.length > 0) {
      items.push({
        key: 'noschedule',
        level: 'info',
        title: '还没有排班——去生成第一份方案',
        detail: `已具备 ${assistants.length} 名助理与 ${courses.length} 条课程记录`,
        to: '/schedule',
      })
    }
  } else {
    const latest = duties.reduce((max, row) => Math.max(max, row.weekNo), duties[0].weekNo)
    const weekRows = duties.filter((r) => r.weekNo === latest)
    const toWeek = `/schedule?week=${latest}`
    const report = evaluateSchedule({
      rules,
      assistants: assistants.map((a) => ({
        id: a.id!,
        name: a.name,
        identity: a.identity,
        minSections: a.customMinSections,
        maxSections: a.customMaxSections,
      })),
      courses: courses.map((c) => ({
        assistantId: c.assistantId,
        kind: c.kind ?? (c.note ? 'experiment' : 'theory'),
        courseName: c.courseName,
        dayOfWeek: c.dayOfWeek,
        sectionText: c.sectionText,
        weekRanges: c.weekRanges as [number, number][],
      })),
      weekNo: latest,
      assignments: weekRows.map((r) => ({
        dayOfWeek: r.dayOfWeek,
        slotKey: r.timeSlot,
        assistantId: r.assistantId,
        source: r.source,
      })),
      continuityExceptions: weekRows
        .filter((r) => r.continuityExceptionReason)
        .map((r) => ({
          dayOfWeek: r.dayOfWeek,
          slotKey: r.timeSlot,
          assistantId: r.assistantId,
          reason: r.continuityExceptionReason!,
        })),
    })
    const unmet = report.gaps.filter((g) => g.type === 'slot-understaffed').length
    if (unmet > 0) {
      items.push({
        key: 'unmet',
        level: 'warning',
        title: `第 ${latest} 周有 ${unmet} 个时段人数不足`,
        detail: `可手动补位或${reschedule}`,
        to: toWeek,
      })
    }
    if (!report.legal) {
      items.push({
        key: 'illegal',
        level: 'error',
        title: `第 ${latest} 周有 ${report.violations.length} 项排班约束冲突`,
        detail: `查看该周安排，可手动处理或${reschedule}`,
        to: toWeek,
      })
    }
    // ③ 需复核：写入后业务版本前进（导入/改课/手调）→ 旧方案基于过期输入
    if (writeRevision !== undefined && revision !== writeRevision) {
      items.push({
        key: 'stale',
        level: 'info',
        title: '排班输入已变化，当前方案建议复核',
        detail: '上次写入后数据有变动，请核对现有安排',
        to: '/schedule',
      })
    }
  }

  return items
}

const ACTION_LABEL: Record<string, string> = {
  'assistant.add': '新增助理',
  'assistant.update': '修改助理',
  'assistant.remove': '删除助理',
  'assistant.timetableStatus': '课表状态确认',
  'course.import': '导入课程表',
  'course.add': '新增课程',
  'course.update': '修改课程',
  'course.remove': '删除课程',
  'rules.update': '修改排班规则',
  'schedule.write': '写入排班',
  'schedule.migrate': '排班数据迁移',
  'schedule.manualAdd': '手动添加排班',
  'schedule.manualRemove': '手动移除排班',
  'schedule.manualMove': '手动移动排班',
  'schedule.lock': '锁定安排',
  'schedule.unlock': '解锁安排',
  'schedule.continuityException': '短段例外登记',
  'schedule.undo': '撤销',
  'schedule.redo': '重做',
  'duty.remove.conflict': '清除冲突排班',
  'snapshot.create': '创建快照',
  'snapshot.restore': '恢复快照',
  'snapshot.delete': '删除快照',
  'backup.restore': '恢复备份',
}
</script>

<template>
  <el-card v-if="loading" class="actions">
    <p class="dashboard-state" role="status">正在读取仪表盘…</p>
  </el-card>
  <el-card v-else-if="loadFailed" class="actions">
    <el-alert type="error" title="暂时无法读取仪表盘" :closable="false" />
    <el-button class="retry" @click="loadDashboard">重新读取</el-button>
  </el-card>
  <template v-else>
    <section class="stats" aria-label="排班概况">
      <RouterLink to="/assistants" class="stat-row">
        <span class="stat-icon stat-people"><el-icon aria-hidden="true"><User /></el-icon></span>
        <el-statistic title="助理人数" :value="assistantCount" />
      </RouterLink>
      <RouterLink to="/courses" class="stat-row">
        <span class="stat-icon stat-courses"><el-icon aria-hidden="true"><Reading /></el-icon></span>
        <el-statistic title="课程记录" :value="courseCount" />
      </RouterLink>
      <RouterLink to="/schedule" class="stat-row">
        <span class="stat-icon stat-schedule"><el-icon aria-hidden="true"><Calendar /></el-icon></span>
        <el-statistic title="已排班周次" :value="scheduledWeekCount" />
      </RouterLink>
      <div class="stat-row">
        <span class="stat-icon stat-snapshots"><el-icon aria-hidden="true"><Camera /></el-icon></span>
        <el-statistic title="命名快照" :value="snapshotCount" />
      </div>
    </section>
    <div class="dashboard-panels">
      <el-card class="actions">
        <template #header><h2 class="panel-title">需要处理</h2></template>
        <template v-if="actionItems.length">
          <RouterLink v-for="item in actionItems" :key="item.key" class="action-row" :to="item.to">
            <el-tag :type="item.level === 'error' ? 'danger' : item.level" size="small">
              {{ item.level === 'error' ? '冲突' : item.level === 'warning' ? '注意' : '提示' }}
            </el-tag>
            <div class="action-text">
              <div class="action-title">{{ item.title }}</div>
              <div class="action-detail">{{ item.detail }}</div>
            </div>
            <el-icon class="action-go" aria-hidden="true"><ArrowRight /></el-icon>
          </RouterLink>
        </template>
        <div v-else class="actions-empty">
          <p>暂无需要处理的提醒</p>
          <RouterLink to="/courses" class="empty-link">前往课程表管理 <el-icon aria-hidden="true"><ArrowRight /></el-icon></RouterLink>
        </div>
      </el-card>

      <el-card class="logs">
        <template #header><h2 class="panel-title">最近操作</h2></template>
        <p v-if="recentLogs.length === 0" class="dashboard-state">暂无操作记录</p>
        <div v-for="log in recentLogs" :key="log.id" class="log-row">
          <span>{{ ACTION_LABEL[log.action] ?? log.action }}</span>
          <time :datetime="log.operatedAt">{{ new Date(log.operatedAt).toLocaleString() }}</time>
        </div>
      </el-card>
    </div>
  </template>
</template>

<style scoped>
.stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1px;
  margin-bottom: 18px;
  border: 1px solid var(--crsm-line);
  border-radius: 11px;
  background: var(--crsm-line);
  overflow: hidden;
  box-shadow: var(--crsm-shadow-card);
}
.stat-row {
  display: flex;
  align-items: center;
  gap: 13px;
  padding: 15px clamp(11px, 1.5vw, 22px);
  min-height: 54px;
  background: var(--crsm-surface);
  color: inherit;
  text-decoration: none;
}
a.stat-row:hover { background: #f6f8fd; }
a.stat-row:focus-visible { outline-offset: -3px; }
.stat-row :deep(.el-statistic) { --el-statistic-content-font-size: 25px; font-variant-numeric: tabular-nums; }
.stat-row :deep(.el-statistic__number) { font-weight: 680; line-height: 1.1; }
.stat-icon { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 8px; font-size: 18px; flex: none; }
.stat-people { color: #3a55a5; background: #e8eefc; }
.stat-courses { color: #1d695b; background: #e3f2ed; }
.stat-schedule { color: #5e4e91; background: #eeebf8; }
.stat-snapshots { color: #84561a; background: #f7efdf; }
.dashboard-panels { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); align-items: start; gap: 18px; }
.panel-title { margin: 0; font-size: 15px; font-weight: 650; }
.dashboard-state { margin: 0; color: var(--el-text-color-secondary); }
.retry { margin-top: 10px; }
.actions :deep(.el-card__body), .logs :deep(.el-card__body) { padding-block: 7px; }
.actions-empty, .logs .dashboard-state { padding-block: 14px; }
.actions-empty p { margin: 0 0 8px; color: var(--crsm-muted); }
.empty-link { display: inline-flex; align-items: center; gap: 4px; text-decoration: none; color: var(--el-color-primary); }
.empty-link:hover { text-decoration: underline; }
.log-row {
  display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap;
  gap: 2px 10px; padding: 10px 0; border-bottom: 1px solid var(--el-border-color-lighter);
}
.log-row:last-child { border-bottom: none; }
.log-row time { font-size: 12px; color: var(--crsm-muted); font-variant-numeric: tabular-nums; }
.action-row {
  display: flex; align-items: flex-start; gap: 11px;
  padding: 12px 2px; border-radius: 5px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  color: inherit;
  text-decoration: none;
}
.action-row:last-child { border-bottom: none; }
.action-row:hover { background: var(--el-fill-color-lighter); }
.action-text { flex: 1; min-width: 0; }
.action-title { font-size: 13px; font-weight: 650; }
.action-detail { font-size: 12px; color: var(--el-text-color-secondary); margin-top: 2px; }
.action-go { margin-top: 4px; color: var(--el-color-primary); }

@media (max-width: 1120px) {
  .dashboard-panels { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 920px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 380px) {
  .stat-row { gap: 8px; }
  .stat-icon { width: 30px; height: 30px; }
}
</style>
