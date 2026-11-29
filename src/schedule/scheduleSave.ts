import type { SchedulingRules, WeeklySchedule } from '../algorithms/types'
import type { DutySchedule } from '../db/schema'
import type { SaveWeekInput } from '../db/scheduleService'

type PreviousRow = Pick<DutySchedule, 'dayOfWeek' | 'timeSlot' | 'assistantId' | 'locked' | 'continuityExceptionReason'>

/** 将预览转换为实际保存行；保留项元数据与生成时使用的同一份基线对应。 */
export function buildSaveWeeks(
  weeks: ReadonlyArray<Pick<WeeklySchedule, 'weekNo' | 'assignments'>>,
  previous: ReadonlyMap<number, ReadonlyArray<PreviousRow>>,
  rules: Pick<SchedulingRules, 'uniformMode' | 'weekStart'>,
): SaveWeekInput[] {
  return weeks.map((week) => {
    // 各周相同模式由起始周复制，不得混入其他周旧排班的锁定/例外。
    const baselineWeek = rules.uniformMode ? rules.weekStart : week.weekNo
    const beforeByKey = new Map((previous.get(baselineWeek) ?? []).map((r) => [
      `${r.dayOfWeek}|${r.timeSlot}|${r.assistantId}`, r,
    ]))
    return {
      weekNo: week.weekNo,
      rows: week.assignments.map((a) => {
        const prev = beforeByKey.get(`${a.dayOfWeek}|${a.slotKey}|${a.assistantId}`)
        return {
          dayOfWeek: a.dayOfWeek, timeSlot: a.slotKey, assistantId: a.assistantId, source: a.source,
          ...(prev?.locked !== undefined ? { locked: prev.locked } : {}),
          ...(prev?.continuityExceptionReason ? { continuityExceptionReason: prev.continuityExceptionReason } : {}),
        }
      }),
    }
  })
}
