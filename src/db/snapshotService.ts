/**
 * 命名快照服务（S3 第三片 / FE-16，2026-10-26，计划 §7）。
 *
 * 语义：
 * - **创建**：跨表只读事务取得一致快照——整份排班行 + 当时规则 + 人员显示信息
 *   （自包含：删除人员或改规则后，历史快照仍可读、可对比、可导出）；
 * - **对比**：快照 vs 当前，按周给出新增/移除（复用 scheduleDiff）；
 * - **受控恢复**：恢复前用独立评价器按**当前**人员/课程/规则复核快照内容——
 *   缺人（快照里的人已删除）或课程冲突时**阻止直接覆盖**并给出明细，只读查看不受限；
 *   合法则在单个 CAS 事务中替换快照覆盖的周，并重置撤销链（恢复后旧编辑链不再适用）。
 */
import { db } from './database'
import { operationLogRepo, now } from './repositories'
import { withDataRevision } from './dataRevision'
import { evaluateSchedule } from '../algorithms/evaluate'
import { normalizeRules, type Assignment, type CourseInput, type SchedulingRules } from '../algorithms/types'
import { diffWeekSchedule } from '../schedule/scheduleDiff'
import type { ScheduleSnapshot } from './schema'

const ADJUST_JOURNAL_KEY = 'adjustJournal'

export async function createNamedSnapshot(label: string): Promise<number> {
  if (!label.trim()) throw new Error('快照名称不能为空')
  // 读取、创建和日志在同一事务内，失败时不会留下“报告失败但已经创建”的快照。
  return db.transaction('rw',
    [db.duty_schedule, db.config, db.assistant, db.schedule_snapshot, db.operation_log], async () => {
      const [rows, rulesEntry, assistants] = await Promise.all([
        db.duty_schedule.toArray(), db.config.get('rules'), db.assistant.toArray(),
      ])
      const id = await db.schedule_snapshot.add({
        label: label.trim(),
        createdAt: now(),
        data: structuredClone(rows),
        meta: {
          formatVersion: 2,
          rules: structuredClone(rulesEntry?.value ?? null),
          assistants: assistants.map((a) => ({ id: a.id!, name: a.name })),
        },
      })
      await operationLogRepo.add('snapshot.create', { label: label.trim(), rows: rows.length })
      return id
    },
  )
}

export async function listSnapshots(): Promise<ScheduleSnapshot[]> {
  return db.schedule_snapshot.orderBy('createdAt').reverse().toArray()
}

export async function deleteSnapshot(id: number): Promise<void> {
  await db.transaction('rw', [db.schedule_snapshot, db.operation_log], async () => {
    await db.schedule_snapshot.delete(id)
    await operationLogRepo.add('snapshot.delete', { id })
  })
}

export interface SnapshotWeekDiff {
  weekNo: number
  added: number
  removed: number
}

/** 快照 vs 当前 的逐周差异（新增/移除计数；快照覆盖范围之外的周不列出） */
export async function snapshotDiff(id: number): Promise<SnapshotWeekDiff[]> {
  const snap = await db.schedule_snapshot.get(id)
  if (!snap) throw new Error('快照不存在')
  const weeks = [...new Set(snap.data.map((r) => r.weekNo))].sort((a, b) => a - b)
  const current = await db.duty_schedule.toArray()
  return weeks.map((weekNo) => {
    const before = snap.data.filter((r) => r.weekNo === weekNo)
    const after = current.filter((r) => r.weekNo === weekNo)
    const d = diffWeekSchedule(
      before.map((r) => ({ dayOfWeek: r.dayOfWeek, timeSlot: r.timeSlot, assistantId: r.assistantId })),
      after.map((r) => ({ dayOfWeek: r.dayOfWeek, timeSlot: r.timeSlot, assistantId: r.assistantId })),
    )
    return { weekNo, added: d.added.length, removed: d.removed.length }
  })
}

/** 恢复前置复核：快照内容在当前人员/课程/规则下是否合法（不合法给出明细） */
async function reviewSnapshotAgainstCurrent(
  snap: ScheduleSnapshot,
): Promise<{ ok: boolean; problems: string[] }> {
  const [assistants, courses, currentRules] = await Promise.all([db.assistant.toArray(), db.course.toArray(), db.config.get('rules')])
  const rules = normalizeRules(currentRules?.value as Partial<SchedulingRules> | undefined)
  const courseInputs: CourseInput[] = courses.map((c) => ({
    assistantId: c.assistantId,
    kind: c.kind ?? (c.note ? 'experiment' : 'theory'),
    courseName: c.courseName,
    dayOfWeek: c.dayOfWeek,
    sectionText: c.sectionText,
    weekRanges: c.weekRanges as [number, number][],
  }))
  const problems: string[] = []
  const weeks = [...new Set(snap.data.map((r) => r.weekNo))]
  const currentAssistantIds = new Set(assistants.map((a) => a.id))
  for (const w of weeks) {
    const rows = snap.data.filter((r) => r.weekNo === w)
    const assignments: Assignment[] = rows.map((r) => ({
      dayOfWeek: r.dayOfWeek,
      slotKey: r.timeSlot,
      assistantId: r.assistantId,
      source: r.source,
    }))
    const report = evaluateSchedule({
      rules,
      assistants: assistants.map((a) => ({
        id: a.id!,
        name: a.name,
        identity: a.identity,
        minSections: a.customMinSections,
        maxSections: a.customMaxSections,
      })),
      courses: courseInputs,
      weekNo: w,
      assignments,
      locks: rows
        .filter((r) => r.locked)
        .map((r) => ({ weekNo: w, dayOfWeek: r.dayOfWeek, slotKey: r.timeSlot, assistantId: r.assistantId })),
      continuityExceptions: rows
        .filter((r) => r.continuityExceptionReason)
        .map((r) => ({
          dayOfWeek: r.dayOfWeek,
          slotKey: r.timeSlot,
          assistantId: r.assistantId,
          reason: r.continuityExceptionReason!,
        })),
    })
    for (const v of report.violations) {
      const who = v.assistantId !== undefined && !currentAssistantIds.has(v.assistantId) ? '（该助理已被删除）' : ''
      problems.push(`第${w}周：${v.message}${who}`)
    }
  }
  return { ok: problems.length === 0, problems }
}

/**
 * 受控恢复：合法则在单个 CAS 事务中用快照替换其覆盖的周；
 * 不合法（缺人/课程冲突/超上限）则拒绝并返回明细——只读对比不受影响。
 */
export async function restoreSnapshot(
  id: number,
  expectedRevision: number | null,
): Promise<{ problems: string[] }> {
  return db.transaction('rw',
    [db.config, db.assistant, db.course, db.schedule_snapshot, db.duty_schedule, db.operation_log], async () => {
      const snap = await db.schedule_snapshot.get(id)
      if (!snap) throw new Error('快照不存在')
      if (snap.data.length === 0) return { problems: ['该快照没有排班记录，无法恢复'] }
      const review = await reviewSnapshotAgainstCurrent(snap)
      if (!review.ok) return review

      await withDataRevision(
        expectedRevision,
        [db.duty_schedule, db.operation_log, db.config],
        async () => {
          const weeks = [...new Set(snap.data.map((r) => r.weekNo))]
          const ts = now()
          for (const w of weeks) {
            await db.duty_schedule.where('weekNo').equals(w).delete()
          }
          await db.duty_schedule.bulkAdd(
            snap.data.map((r) => ({ ...r, id: undefined, createdAt: ts, updatedAt: ts })),
          )
          // 恢复后旧编辑链不再适用（引用的行已被替换）。
          await db.config.put({ key: ADJUST_JOURNAL_KEY, value: { undo: [], redo: [] } })
          await operationLogRepo.add('snapshot.restore', { label: snap.label, weeks, rows: snap.data.length })
        },
      )
      return { problems: [] }
    },
  )
}
