<script setup lang="ts">
/** 可视化手动调整：周表只负责选择，确认后才通过服务事务保存。 */
import { computed, onUnmounted, ref, watch } from 'vue'
import {
  addManualAssignment, moveAssignment, removeAssignment, setLocked, setContinuityException,
  readManualAdjustContext, previewManualPlacement, StaleDataError,
  type ManualAdjustContext, type ManualPlacement, type ManualOpResult,
} from '../db/manualAdjustService'
import { collectGridDays, collectGridKeys, DAY_LABELS } from '../schedule/scheduleGrid'
import { sectionOrdinal } from '../utils/sectionOrder'
import type { DutySchedule } from '../db/schema'

const props = defineProps<{
  weekNo: number
  context: { dayOfWeek: number; slotKey: string; label: string } | null
}>()
const emit = defineEmits<{ changed: [] }>()
const visible = defineModel<boolean>({ default: false })

type Position = { dayOfWeek: number; timeSlot: string }
const input = ref<ManualAdjustContext | null>(null)
const loading = ref(false)
const operating = ref(false)
const loadError = ref('')
const mode = ref<'move' | 'add'>('move')
const selectedRowId = ref<number | null>(null)
const selectedAssistant = ref<number>()
const exceptionReason = ref('')
const target = ref<Position | null>(null)
let loadSequence = 0

const rows = computed(() => input.value?.rows ?? [])
const gridDays = computed(() => input.value ? collectGridDays(input.value.rules, rows.value) : [])
const gridKeys = computed(() => input.value ? collectGridKeys(input.value.rules, rows.value) : [])
const names = computed(() => new Map(input.value?.assistants.map(a => [a.id!, a.name]) ?? []))
const name = (id: number) => names.value.get(id) ?? '#' + id
const cells = computed(() => {
  const result = new Map<string, DutySchedule[]>()
  for (const row of rows.value) {
    const key = row.dayOfWeek + '|' + row.timeSlot
    const list = result.get(key) ?? []
    list.push(row)
    result.set(key, list)
  }
  return result
})
const rowsAt = (day: number, slot: string) => cells.value.get(day + '|' + slot) ?? []
const selectedRow = computed(() => rows.value.find(r => r.id === selectedRowId.value))
const title = computed(() => '第 ' + props.weekNo + ' 周值班表（手动调整）')
const busy = computed(() => loading.value || operating.value)
const isTarget = (day: number, slot: string) => target.value?.dayOfWeek === day && target.value.timeSlot === slot
const canTarget = (day: number, slot: string) =>
  Number.isInteger(day) && day >= 1 && day <= 7 && /^c\d+$/.test(slot) && sectionOrdinal(slot.slice(1)) !== null
function positionLabel(position: Position) {
  const label = gridKeys.value.find(g => g.key === position.timeSlot)?.label ?? position.timeSlot
  return (DAY_LABELS[position.dayOfWeek] ?? '星期' + position.dayOfWeek) + ' ' + label
}

const placement = computed<ManualPlacement | null>(() => {
  if (!target.value) return null
  if (mode.value === 'move' && selectedRow.value?.id !== undefined) {
    return { kind: 'move', rowId: selectedRow.value.id, to: { ...target.value } }
  }
  if (mode.value === 'add' && selectedAssistant.value !== undefined) {
    return { kind: 'add', assistantId: selectedAssistant.value, to: { ...target.value },
      continuityExceptionReason: exceptionReason.value.trim() || undefined }
  }
  return null
})
const targetIssue = computed(() => {
  const to = target.value
  if (!to) return '请在周表中选择目标班次'
  const person = mode.value === 'move' ? selectedRow.value?.assistantId : selectedAssistant.value
  if (person === undefined) return mode.value === 'move' ? '请先点选一位值班人' : '请选择要添加的助理'
  const source = selectedRow.value
  if (mode.value === 'move' && source?.dayOfWeek === to.dayOfWeek && source.timeSlot === to.timeSlot) {
    return '目标与原班次相同，请选择其他班次'
  }
  if (rowsAt(to.dayOfWeek, to.timeSlot).some(r => r.assistantId === person)) return '该助理已在目标班次，无需重复安排'
  return ''
})
const previewWarnings = computed(() => input.value && placement.value && !targetIssue.value
  ? previewManualPlacement(input.value, placement.value) : { conflicts: [], notices: [] })
const targetPeople = computed(() => target.value ? rowsAt(target.value.dayOfWeek, target.value.timeSlot) : [])
const assistantAlreadyInTarget = (id: number) => targetPeople.value.some(r => r.assistantId === id)

function selectRow(row: DutySchedule) {
  if (busy.value || row.id === undefined) return
  mode.value = 'move'
  selectedRowId.value = row.id
  target.value = null
}
function chooseTarget(day: number, slot: string) {
  if (busy.value || !canTarget(day, slot)) return
  target.value = { dayOfWeek: day, timeSlot: slot }
}
function switchMode() {
  target.value = mode.value === 'add' && props.context
    ? { dayOfWeek: props.context.dayOfWeek, timeSlot: props.context.slotKey } : null
  selectedAssistant.value = undefined
  exceptionReason.value = ''
}

async function reload(initial = false): Promise<boolean> {
  if (!visible.value || !props.context) return false
  const sequence = ++loadSequence
  const week = props.weekNo
  const context = props.context
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await readManualAdjustContext(week, context.dayOfWeek, context.slotKey)
    if (sequence !== loadSequence || !visible.value) return false
    input.value = snapshot
    if (initial) {
      const originRows = snapshot.rows.filter(r => r.dayOfWeek === context.dayOfWeek && r.timeSlot === context.slotKey)
      selectedRowId.value = originRows.length === 1 ? originRows[0].id ?? null : null
      mode.value = originRows.length ? 'move' : 'add'
      target.value = originRows.length ? null : { dayOfWeek: context.dayOfWeek, timeSlot: context.slotKey }
    } else if (!snapshot.rows.some(r => r.id === selectedRowId.value)) {
      selectedRowId.value = null
    }
    return true
  } catch (error) {
    if (sequence !== loadSequence) return false
    input.value = null
    target.value = null
    loadError.value = error instanceof Error ? error.message : '读取值班表失败'
    return false
  } finally {
    if (sequence === loadSequence) loading.value = false
  }
}
watch(() => [visible.value, props.weekNo, props.context], () => {
  ++loadSequence
  input.value = null
  target.value = null
  selectedRowId.value = null
  selectedAssistant.value = undefined
  exceptionReason.value = ''
  if (visible.value && props.context) void reload(true)
  else loading.value = false
}, { immediate: true })
onUnmounted(() => { ++loadSequence })

async function run(op: () => Promise<ManualOpResult>, success: string): Promise<boolean> {
  if (busy.value || !input.value) return false
  operating.value = true
  try {
    const result = await op()
    target.value = null
    emit('changed')
    if (result.warnings?.length) ElMessage.warning(success + '；冲突提示：' + result.warnings.map(v => v.message).join('；'))
    else ElMessage.success(success)
    // 保存已成功；刷新失败单独显示，不将它误报为保存失败。
    await reload()
    return true
  } catch (error) {
    if (error instanceof StaleDataError) {
      target.value = null
      selectedRowId.value = null
      ElMessage.error('数据已被其他窗口修改，已刷新周表，请重新选择人员和目标班次')
      await reload()
      emit('changed')
    } else {
      ElMessage.error(error instanceof Error ? error.message : '调整失败')
    }
    return false
  } finally {
    operating.value = false
  }
}
async function confirmAdjustment() {
  if (!input.value || !placement.value || targetIssue.value || busy.value) return
  const change = placement.value
  const revision = input.value.revision
  const week = input.value.weekNo
  const person = change.kind === 'move' ? name(selectedRow.value!.assistantId) : name(change.assistantId)
  const label = positionLabel(change.to)
  const saved = await run(() => change.kind === 'move'
    ? moveAssignment(change.rowId, change.to, revision)
    : addManualAssignment({ weekNo: week, ...change.to, assistantId: change.assistantId,
      continuityExceptionReason: change.continuityExceptionReason }, revision),
  (change.kind === 'move' ? '已移动「' : '已添加「') + person + '」至 ' + label)
  if (saved) {
    selectedAssistant.value = undefined
    exceptionReason.value = ''
  }
}
async function removeSelected() {
  const row = selectedRow.value
  if (!row || !input.value) return
  const revision = input.value.revision
  await run(() => removeAssignment(row.id!, revision), '已移除「' + name(row.assistantId) + '」')
}
async function toggleSelectedLock() {
  const row = selectedRow.value
  if (!row || !input.value) return
  const revision = input.value.revision
  await run(() => setLocked(row.id!, !row.locked, revision), row.locked ? '已解锁' : '已锁定')
}
async function editException(clear = false) {
  const row = selectedRow.value
  if (!row || !input.value) return
  const revision = input.value.revision
  const reason = clear ? null : window.prompt('短段例外说明（仅影响连续性评价，可选）：', row.continuityExceptionReason ?? '')
  if (!clear && reason === null) return
  await run(() => setContinuityException(row.id!, reason, revision), clear ? '已清除例外' : '已登记例外')
}
</script>

<template>
  <el-dialog v-model="visible" :title="title" width="min(1280px, 96vw)" top="3vh"
    :close-on-click-modal="false" :close-on-press-escape="!operating" :show-close="!operating" class="manual-week-dialog">
    <div v-if="loadError" class="load-error" role="alert">
      <p>{{ loadError }}</p>
      <el-button :loading="loading" @click="reload(true)">重新加载值班表</el-button>
    </div>
    <div v-else v-loading="busy">
      <p class="guide">选中值班人和目标班次，再确认调整。原班次只有一人时自动选中。</p>
      <div class="editor-layout">
        <section class="week-pane" aria-label="当前周值班表">
          <div class="table-heading">
            <strong>当前值班表</strong>
            <span class="legend"><i class="source-dot" aria-hidden="true" />已选人员 <i class="target-dot" aria-hidden="true" />目标班次</span>
          </div>
          <div class="week-table-scroll">
            <table class="week-table">
              <caption class="sr-only">第 {{ weekNo }} 周完整值班表，点击人员选择移动对象，点击班次选择目标</caption>
              <thead><tr><th scope="col">班次</th><th v-for="day in gridDays" :key="day" scope="col">{{ DAY_LABELS[day] }}</th></tr></thead>
              <tbody>
                <tr v-for="shift in gridKeys" :key="shift.key">
                  <th scope="row">{{ shift.label }}</th>
                  <td v-for="day in gridDays" :key="day" :class="{ 'target-cell': isTarget(day, shift.key) }">
                    <div class="shift-cell">
                      <button v-for="row in rowsAt(day, shift.key)" :key="row.id" type="button"
                        class="person-chip" :class="{ 'selected-person': mode === 'move' && row.id === selectedRowId }"
                        :disabled="busy || row.id === undefined"
                        :aria-pressed="mode === 'move' && row.id === selectedRowId"
                        :aria-label="'选择值班人：' + name(row.assistantId) + '，' + positionLabel(row)"
                        @click="selectRow(row)">
                        {{ name(row.assistantId) }}<span v-if="row.locked" class="lock-mark">锁</span>
                      </button>
                      <button type="button" class="shift-target" :class="{ chosen: isTarget(day, shift.key) }"
                        :aria-label="'选择目标班次：' + DAY_LABELS[day] + ' ' + shift.label"
                        :aria-pressed="isTarget(day, shift.key)" :disabled="busy || !canTarget(day, shift.key)"
                        @click="chooseTarget(day, shift.key)">
                        {{ isTarget(day, shift.key) ? '已选目标' : rowsAt(day, shift.key).length ? '选为目标' : '空班次 · 选择' }}
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <aside class="selection-pane" aria-label="调整内容">
          <el-radio-group v-model="mode" :disabled="busy" class="mode-switch" @change="switchMode">
            <el-radio-button value="move">移动值班</el-radio-button>
            <el-radio-button value="add">添加值班</el-radio-button>
          </el-radio-group>
          <template v-if="mode === 'move'">
            <p class="field-label">当前选择</p>
            <div v-if="selectedRow" class="selection-summary">
              <strong>{{ name(selectedRow.assistantId) }}</strong>
              <p>{{ positionLabel(selectedRow) }}</p>
              <el-tag size="small" :type="selectedRow.source === 'manual' ? 'warning' : 'info'">{{ selectedRow.source === 'manual' ? '手动' : '自动' }}</el-tag>
              <el-tag v-if="selectedRow.locked" size="small" type="success">已锁定</el-tag>
            </div>
            <p v-else class="hint">点击周表中的一位值班人。多人同班时，每次只移动选中的一人。</p>
          </template>
          <template v-else>
            <p class="field-label">添加人员</p>
            <el-select v-model="selectedAssistant" placeholder="选择要添加的助理" filterable :disabled="busy" class="assistant-picker" aria-label="添加人员">
              <el-option v-for="assistant in input?.assistants ?? []" :key="assistant.id" :value="assistant.id!"
                :disabled="assistantAlreadyInTarget(assistant.id!)"
                :label="assistant.name + (assistantAlreadyInTarget(assistant.id!) ? '（已在目标班次）' : '')" />
            </el-select>
            <el-input v-model="exceptionReason" :disabled="busy" placeholder="短段例外说明（可选）" class="exception-input" />
          </template>
          <p class="field-label">目标班次</p>
          <div v-if="target" class="selection-summary target-summary">
            <strong>{{ positionLabel(target) }}</strong>
            <p>当前 {{ targetPeople.length }} 人<span v-if="targetPeople.length">：{{ targetPeople.map(r => name(r.assistantId)).join('、') }}</span></p>
          </div>
          <p v-else class="hint">在左侧周表点击要调整到的班次。</p>
          <p v-if="targetIssue" class="hint" role="status">{{ targetIssue }}</p>
          <div v-if="previewWarnings.conflicts.length || previewWarnings.notices.length" class="conflict-preview" role="status">
            <strong>调整后冲突提示（仍可确认）</strong>
            <ul>
              <li v-for="(warning, index) in previewWarnings.conflicts" :key="'conflict-' + index">{{ warning.message }}</li>
              <li v-for="(notice, index) in previewWarnings.notices" :key="'notice-' + index">{{ notice }}</li>
            </ul>
          </div>
          <p class="policy">冲突仅作提示，可直接确认；重复安排和陈旧数据仍会拦截。</p>
          <el-collapse v-if="mode === 'move' && selectedRow" class="extra-actions">
            <el-collapse-item title="所选人员的其他操作" name="person">
              <p v-if="selectedRow.continuityExceptionReason" class="hint">短段说明：{{ selectedRow.continuityExceptionReason }}</p>
              <div class="action-buttons">
                <el-button size="small" :disabled="busy" @click="toggleSelectedLock">{{ selectedRow.locked ? '解锁' : '锁定' }}</el-button>
                <el-button v-if="selectedRow.source === 'manual'" size="small" :disabled="busy" @click="editException()">登记短段例外</el-button>
                <el-button v-if="selectedRow.continuityExceptionReason" size="small" :disabled="busy" @click="editException(true)">清除例外</el-button>
                <el-button size="small" type="danger" plain :disabled="busy" @click="removeSelected">移除所选值班</el-button>
              </div>
            </el-collapse-item>
          </el-collapse>
        </aside>
      </div>
      <el-collapse v-if="input?.warnings.length" class="existing-conflicts">
        <el-collapse-item :title="'当前周已有 ' + input.warnings.length + ' 项冲突提示'" name="warnings">
          <ul><li v-for="(warning, index) in input.warnings" :key="index">{{ warning.message }}</li></ul>
        </el-collapse-item>
      </el-collapse>
    </div>
    <template #footer>
      <div class="confirm-footer">
        <span class="confirm-text" aria-live="polite">
          <template v-if="placement && !targetIssue">
            {{ mode === 'move' ? '移动' : '添加' }}「{{ mode === 'move' && selectedRow ? name(selectedRow.assistantId) : name(selectedAssistant!) }}」
            至 {{ positionLabel(placement.to) }}
          </template>
          <template v-else>仅点选不会修改值班表，确认后保存。</template>
        </span>
        <div class="footer-buttons">
          <el-button :disabled="operating" @click="visible = false">关闭</el-button>
          <el-button type="primary" :loading="operating" :disabled="busy || !input || !placement || !!targetIssue" @click="confirmAdjustment">确认调整</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
:global(.manual-week-dialog .el-dialog__body) { max-height: calc(92vh - 155px); overflow-y: auto; }
.guide { margin: 0 0 16px; color: var(--el-text-color-regular); line-height: 1.7; }
.editor-layout { display: grid; grid-template-columns: minmax(0, 1fr) 286px; gap: 16px; align-items: start; }
.week-pane { min-width: 0; }
.table-heading { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.legend { display: flex; align-items: center; gap: 6px; color: var(--el-text-color-secondary); font-size: 12px; }
.source-dot, .target-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--el-color-primary); display: inline-block; }
.target-dot { margin-left: 8px; background: var(--el-color-success); }
.week-table-scroll { overflow: auto; max-height: 57vh; border: 1px solid var(--el-border-color-light); border-radius: 9px; }
.week-table { border-collapse: separate; border-spacing: 0; width: 100%; font-size: 12px; }
.week-table th, .week-table td { border-right: 1px solid var(--el-border-color-lighter); border-bottom: 1px solid var(--el-border-color-lighter); text-align: left; vertical-align: top; padding: 7px; }
.week-table tr > :last-child { border-right: 0; }
.week-table tbody tr:last-child > * { border-bottom: 0; }
.week-table th { font-weight: 600; color: var(--el-text-color-regular); background: var(--el-fill-color-light); }
.week-table thead th { position: sticky; top: 0; z-index: 2; padding: 10px 7px; text-align: center; white-space: nowrap; }
.week-table tbody th { position: sticky; left: 0; z-index: 1; min-width: 112px; width: 135px; }
.week-table thead th:first-child { left: 0; z-index: 3; }
.week-table td { min-width: 83px; }
.week-table td.target-cell { background: var(--el-color-success-light-9); box-shadow: inset 0 0 0 1px var(--el-color-success); }
.shift-cell { display: flex; flex-direction: column; gap: 5px; min-height: 42px; }
.person-chip, .shift-target { font: inherit; border: 1px solid transparent; border-radius: 5px; cursor: pointer; text-align: left; line-height: 1.5; }
.person-chip { padding: 4px 6px; color: var(--el-text-color-primary); background: var(--el-fill-color-light); border-color: var(--el-border-color-lighter); overflow-wrap: anywhere; }
.person-chip:hover:not(:disabled) { border-color: var(--el-color-primary); }
.person-chip.selected-person { background: var(--el-color-primary); color: white; }
.lock-mark { font-size: 10px; opacity: .75; float: right; margin-left: 4px; }
.shift-target { margin-top: auto; padding: 3px 4px; color: var(--el-text-color-secondary); background: transparent; text-align: center; }
.shift-target:hover:not(:disabled), .shift-target.chosen { color: var(--el-color-success-dark-2); background: var(--el-color-success-light-8); }
.person-chip:focus-visible, .shift-target:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
.person-chip:disabled, .shift-target:disabled { cursor: default; opacity: .55; }
.selection-pane { padding: 12px; border: 1px solid var(--el-border-color-light); border-radius: 9px; min-width: 0; max-height: 57vh; overflow-y: auto; }
.mode-switch { margin-bottom: 4px; }
.field-label { font-size: 12px; font-weight: 600; color: var(--el-text-color-secondary); margin: 18px 0 8px; }
.selection-summary { padding: 12px; background: var(--el-color-primary-light-9); border-left: 3px solid var(--el-color-primary); border-radius: 4px; overflow-wrap: anywhere; }
.selection-summary strong { font-size: 14px; line-height: 1.6; }
.selection-summary p { font-size: 12px; line-height: 1.6; margin: 4px 0 8px; color: var(--el-text-color-regular); }
.selection-summary .el-tag + .el-tag { margin-left: 6px; }
.target-summary { background: var(--el-color-success-light-9); border-left-color: var(--el-color-success); }
.hint, .policy { line-height: 1.65; font-size: 12px; color: var(--el-text-color-secondary); margin: 8px 0; }
.policy { margin-top: 16px; }
.conflict-preview { margin-top: 14px; padding: 12px; background: var(--el-color-warning-light-9); color: var(--el-color-warning); border: 1px solid var(--el-color-warning-light-7); border-radius: 6px; font-size: 12px; line-height: 1.65; max-height: 180px; overflow: auto; }
.conflict-preview ul, .existing-conflicts ul { padding-left: 18px; margin: 8px 0 0; }
.assistant-picker { width: 100%; }
.exception-input { margin-top: 10px; }
.action-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.action-buttons .el-button { margin-left: 0; }
.extra-actions { margin-top: 16px; }
.existing-conflicts { margin-top: 16px; font-size: 12px; line-height: 1.65; }
.confirm-footer { display: flex; justify-content: space-between; align-items: center; gap: 16px; text-align: left; }
.confirm-text { font-size: 12px; color: var(--el-text-color-regular); overflow-wrap: anywhere; line-height: 1.6; }
.footer-buttons { display: flex; flex-shrink: 0; gap: 8px; }
.footer-buttons .el-button { margin-left: 0; }
.load-error { padding: 24px; text-align: center; color: var(--el-color-danger); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 1000px) {
  .editor-layout { grid-template-columns: minmax(0, 1fr); }
  .selection-pane { max-height: none; overflow: visible; }
  .week-table-scroll { max-height: 42vh; }
  .confirm-footer { align-items: flex-start; flex-wrap: wrap; gap: 10px; }
  .footer-buttons { margin-left: auto; }
}
</style>
