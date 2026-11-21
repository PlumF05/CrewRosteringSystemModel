import { normalizeRules, type SchedulingRules } from '../algorithms/types'
import type { ScheduleSnapshot } from '../db/schema'
import { buildMultiWeekFileBuffer } from './scheduleExport'

/** 历史导出只使用快照的固定姓名和规则，始终排除电话；与数据库持久化无依赖。 */
export function buildSnapshotExportBuffer(snapshot: ScheduleSnapshot): Uint8Array {
  if (snapshot.data.length === 0) throw new Error('该快照没有排班记录，无法导出')
  const rules = normalizeRules((snapshot.meta?.rules as Partial<SchedulingRules> | undefined) ?? null)
  const nameById = new Map((snapshot.meta?.assistants ?? []).map((a) => [a.id, a.name]))
  const weeks = [...new Set(snapshot.data.map((r) => r.weekNo))]
    .sort((a, b) => a - b)
    .map((weekNo) => ({
      weekNo,
      rows: snapshot.data.filter((r) => r.weekNo === weekNo)
        .map((r) => ({ dayOfWeek: r.dayOfWeek, timeSlot: r.timeSlot, assistantId: r.assistantId })),
    }))
  return buildMultiWeekFileBuffer({
    rules, nameById, phoneById: new Map<number, string>(), includePhone: false,
    generatedAt: new Date(snapshot.createdAt).toLocaleString('zh-CN'),
  }, weeks)
}
