/**
 * 排班写库服务（S2，2026-10-26，FE-12 / 计划 §6）。
 *
 * 职责：把"全周期预览"落库这一个业务动作收口为**单个读写事务**——
 * 全部周的清空 + 写入、操作日志、dataRevision 递增，要么全部发生，要么全部不发生。
 * （审计 §5.2：此前 ScheduleView 逐周调用 replaceWeek，每周各自原子，
 * 中途失败会留下"前几周已更新、后几周还是旧方案"的部分更新状态。）
 *
 * 版本协议：调用方携带"预览生成时"的 dataRevision 作为 expectedRevision；
 * 中间发生过任何业务写入（另一窗口保存/导入/手调）都会使版本前进，本事务拒绝执行
 * （StaleDataError），由界面提示重新生成预览——旧预览不能覆盖新数据。
 */
import { db } from './database'
import { now } from './repositories'
import { getDataRevision, withDataRevision } from './dataRevision'
import { normalizeRules } from '../algorithms/types'
import type { SchedulingRules } from '../algorithms/types'
import type { DutyStatus, DutySource } from './schema'
import { sectionOrdinal } from '../utils/sectionOrder'

/** 计算前一次性读取所有输入及其版本；Worker 执行期间不得重新给旧输入标记新版本。 */
export async function readScheduleInputs() {
  return db.transaction('r', [db.config, db.assistant, db.course, db.duty_schedule], async () => {
    const [revision, rules, assistants, courses, duties, writeRevision] = await Promise.all([
      getDataRevision(),
      db.config.get('rules'),
      db.assistant.orderBy('name').toArray(),
      db.course.toArray(),
      db.duty_schedule.toArray(),
      db.config.get('scheduleWriteRevision'),
    ])
    return { revision, rules: normalizeRules(rules?.value as Partial<SchedulingRules> | undefined),
      assistants, courses, duties, writeRevision: writeRevision?.value as number | undefined }
  })
}

export interface SaveWeekInput {
  weekNo: number
  rows: Array<{
    dayOfWeek: number
    timeSlot: string
    assistantId: number
    status?: DutyStatus
    source?: DutySource
    /** 锁定与短段例外（S3）：由调用方从重排前的行携带过来，写入不丢失 */
    locked?: boolean
    continuityExceptionReason?: string
  }>
}

/** 批次结构与定位先检查，避免同周重复替换造成静默覆盖；业务约束仍由生成入口独立评价。 */
function validateSaveBatch(weeks: SaveWeekInput[], meta: { weekRange: [number, number]; mode: 'uniform' | 'perWeek' }) {
  const [start, end] = meta.weekRange
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
    !['uniform', 'perWeek'].includes(meta.mode)) throw new Error('保存的排班周期或模式无效')
  if (weeks.length === 0) throw new Error('没有需要保存的周次')
  const seen = new Set<number>()
  for (const week of weeks) {
    if (!Number.isSafeInteger(week.weekNo) || week.weekNo < start || week.weekNo > end) {
      throw new Error('保存周次超出声明的排班周期或格式无效')
    }
    if (seen.has(week.weekNo)) throw new Error(`保存请求包含重复周次：第${week.weekNo}周`)
    seen.add(week.weekNo)
    for (const row of week.rows) {
      if (!Number.isInteger(row.dayOfWeek) || row.dayOfWeek < 1 || row.dayOfWeek > 7 ||
        !/^c\d+$/.test(row.timeSlot) || sectionOrdinal(row.timeSlot.slice(1)) === null) {
        throw new Error(`第${week.weekNo}周含无效的星期或节次`)
      }
      if (!Number.isSafeInteger(row.assistantId) || row.assistantId < 1) throw new Error('排班的助理编号无效')
    }
  }
}

/**
 * 全周期原子保存。
 * @param weeks 各周完整安排（每行携带周内定位与来源）
 * @param expectedRevision 预览生成时的业务版本；null = 强制写（内部维护用）
 * @returns 新版本号
 */
export async function saveFullCycle(
  weeks: SaveWeekInput[],
  expectedRevision: number | null,
  meta: { weekRange: [number, number]; mode: 'uniform' | 'perWeek' },
): Promise<number> {
  const ts = now()
  const { revision } = await withDataRevision(
    expectedRevision,
    [db.duty_schedule, db.operation_log, db.assistant],
    async () => {
      validateSaveBatch(weeks, meta)
      // 与删除/写入处于同一个事务，不能让已不存在的人员成为新排班的引用。
      const assistantIds = new Set(await db.assistant.toCollection().primaryKeys())
      for (const w of weeks) {
        for (const row of w.rows) {
          if (!assistantIds.has(row.assistantId)) throw new Error(`排班引用的助理 #${row.assistantId} 不存在，请重新生成方案`)
        }
      }
      for (const w of weeks) {
        await db.duty_schedule.where('weekNo').equals(w.weekNo).delete()
        await db.duty_schedule.bulkAdd(
          w.rows.map((r) => ({
            weekNo: w.weekNo,
            dayOfWeek: r.dayOfWeek,
            timeSlot: r.timeSlot,
            assistantId: r.assistantId,
            status: r.status ?? ('normal' as const),
            source: r.source ?? ('auto' as const),
            ...(r.locked !== undefined ? { locked: r.locked } : {}),
            ...(r.continuityExceptionReason ? { continuityExceptionReason: r.continuityExceptionReason } : {}),
            createdAt: ts,
            updatedAt: ts,
          })),
        )
      }
      const count = weeks.reduce((s, w) => s + w.rows.length, 0)
      await db.operation_log.add({
        operatedAt: ts,
        action: 'schedule.write',
        detail: { weeks: meta.weekRange, mode: meta.mode, count, atomic: true },
      })
      // S4：记录"本次写入完成后的业务版本"，增量重排据此判定输入是否变化
      //（版本一致 = 写入后没有任何导入/改课/保存/手调 → 允许零改动快路径）
      const cur = ((await db.config.get('dataRevision'))?.value as number | undefined) ?? 0
      await db.config.put({ key: 'scheduleWriteRevision', value: cur + 1 })
    },
  )
  return revision
}
