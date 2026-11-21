import { describe, expect, it } from 'vitest'
import { buildSaveWeeks } from './scheduleSave'
import { DEFAULT_RULES } from '../algorithms/types'
import { evaluateSchedule } from '../algorithms/evaluate'
import { runScheduleJob } from '../workers/scheduleJob'

const assignments = [{ dayOfWeek: 1, slotKey: 'c1', assistantId: 1, source: 'manual' as const }]
const previous = new Map([[3, [{ dayOfWeek: 1, timeSlot: 'c1', assistantId: 1,
  locked: true, continuityExceptionReason: '经批准单节值班' }]],
  [4, [{ dayOfWeek: 1, timeSlot: 'c1', assistantId: 1,
    locked: false, continuityExceptionReason: '其他周旧例外' }]]])

describe('预览保存的保留项元数据', () => {
  it('各周相同模式的复制周沿用起始模板周锁定和例外', () => {
    const result = buildSaveWeeks([3, 4, 5].map((weekNo) => ({ weekNo, assignments })), previous,
      { uniformMode: true, weekStart: 3 })
    for (const week of result) {
      expect(week.rows[0].locked).toBe(true)
      expect(week.rows[0].continuityExceptionReason).toBe('经批准单节值班')
    }
  })

  it('各周独立模式不传播模板周的锁定和例外', () => {
    const result = buildSaveWeeks([3, 4, 5].map((weekNo) => ({ weekNo, assignments })), previous,
      { uniformMode: false, weekStart: 3 })
    expect(result[1].rows[0].locked).toBe(false)
    expect(result[1].rows[0].continuityExceptionReason).toBe('其他周旧例外')
    expect(result[2].rows[0].continuityExceptionReason).toBeUndefined()
  })

  it('实际统一 Worker 结果经页面保存映射后，各周短段仍通过独立校验', () => {
    const rules = { ...DEFAULT_RULES, weekStart: 3, weekEnd: 5, uniformMode: true,
      workdays: [1], workSections: [{ start: 1, end: 1, label: '例外时段' }],
      minConsecutiveSections: 2, minSectionsPerAssistant: 0, balanceDaily: false }
    const input = { rules, assistants: [{ id: 1, name: '合成助理', identity: 'undergrad' as const }],
      courses: [], keep: [{ ...assignments[0], weekNo: 3, continuityExceptionReason: '经批准单节值班' }] }
    const job = runScheduleJob(input, () => {})
    expect(job.legal).toBe(true)
    for (const week of buildSaveWeeks(job.weeks, previous, rules)) {
      const report = evaluateSchedule({ ...input, weekNo: week.weekNo,
        assignments: week.rows.map((r) => ({ ...r, slotKey: r.timeSlot, source: r.source ?? 'auto' })),
        continuityExceptions: week.rows.filter((r) => r.continuityExceptionReason).map((r) => ({
          dayOfWeek: r.dayOfWeek, slotKey: r.timeSlot, assistantId: r.assistantId,
          reason: r.continuityExceptionReason!,
        })),
      })
      expect(report.violations).toEqual([])
    }
  })
})
