import { describe, expect, it, vi } from 'vitest'
import { runScheduleJob } from './scheduleJob'
import { DEFAULT_RULES } from '../algorithms/types'
import * as improvement from '../algorithms/improve'

describe('完整生成与改良流水线', () => {
  it('各周相同模式的改良只产生一份统一方案，不能在后续周改动模板保留项', () => {
    const input = {
      rules: { ...DEFAULT_RULES, weekStart: 1, weekEnd: 2, uniformMode: true, workdays: [1],
        workSections: [{ start: 1, end: 2, label: '合成时段' }], minPerSlot: 1, maxPerSlot: 1,
        minSectionsPerAssistant: 1, maxSectionsPerAssistant: 2, balanceDaily: false },
      assistants: [{ id: 1, name: '模板锁定助理', identity: 'undergrad' as const, minSections: 0 },
        { id: 2, name: '待补工时助理', identity: 'undergrad' as const }], courses: [],
      keep: [1, 2].map((n) => ({ weekNo: 1, dayOfWeek: 1, slotKey: `c${n}`, assistantId: 1 })),
    }
    const raw = runScheduleJob({ ...input, improve: false }, () => {})
    expect(raw.weeks[0].assignments).toEqual(raw.weeks[1].assignments)
    const result = runScheduleJob(input, () => {})
    expect(result.legal).toBe(true)
    expect(result.weeks[0].assignments).toEqual(result.weeks[1].assignments)
  })

  it.each([true, false])('各周相同模式复制模板中已批准的短段例外，后续周不得错误拒绝（改良=%s）', (improve) => {
    const result = runScheduleJob({
      improve,
      rules: { ...DEFAULT_RULES, weekStart: 3, weekEnd: 4, uniformMode: true, workdays: [1],
        workSections: [{ start: 1, end: 1, label: '例外时段' }], minConsecutiveSections: 2,
        minSectionsPerAssistant: 0, balanceDaily: false },
      assistants: [{ id: 1, name: '合成助理', identity: 'undergrad' }], courses: [],
      keep: [{ weekNo: 3, dayOfWeek: 1, slotKey: 'c1', assistantId: 1,
        source: 'manual', continuityExceptionReason: '模板已批准的短段' }],
    }, () => {})
    expect(result.reports.map((r) => r.violations)).toEqual([[], []])
    expect(result.legal).toBe(true)
  })

  it('即使改良器错误返回丢失保留项的结果，独立终态校验也必须阻止通过', () => {
    const improve = improvement.improveWeek
    const spy = vi.spyOn(improvement, 'improveWeek').mockImplementationOnce((input, week, options) => {
      const result = improve(input, week, options)
      return { ...result, week: { ...result.week, assignments: [] } }
    })
    try {
      const result = runScheduleJob({
        rules: { ...DEFAULT_RULES, weekStart: 1, weekEnd: 1, minConsecutiveSections: 1 },
        assistants: [{ id: 1, name: '合成助理', identity: 'undergrad' }], courses: [],
        keep: [{ weekNo: 1, dayOfWeek: 1, slotKey: 'c1', assistantId: 1 }],
      }, () => {})
      expect(result.legal).toBe(false)
      expect(result.reports[0].violations.some((v) => v.type === 'lock-broken')).toBe(true)
    } finally { spy.mockRestore() }
  })

  it('因新课程被拒绝的旧保留项仍给出明细，不误标为必须保留', () => {
    const result = runScheduleJob({
      rules: { ...DEFAULT_RULES, weekStart: 1, weekEnd: 1 },
      assistants: [{ id: 1, name: '合成助理', identity: 'undergrad' }],
      courses: [{ assistantId: 1, dayOfWeek: 1, sectionText: '第一节', weekRanges: [[1, 1]] }],
      keep: [{ weekNo: 1, dayOfWeek: 1, slotKey: 'c1', assistantId: 1 }],
    }, () => {})
    expect(result.legal).toBe(true)
    expect(result.weeks[0].rejectedKeeps.some((k) => k.slotKey === 'c1' && k.reason.includes('有课'))).toBe(true)
  })

  it('合法手动短段的例外原因必须贯穿生成、改良和终态校验', () => {
    const result = runScheduleJob({
      rules: { ...DEFAULT_RULES, weekStart: 1, weekEnd: 1, workdays: [1],
        workSections: [{ start: 1, end: 1, label: '例外时段' }], minConsecutiveSections: 2,
        minSectionsPerAssistant: 0, balanceDaily: false },
      assistants: [{ id: 1, name: '合成助理', identity: 'undergrad' }], courses: [],
      keep: [{ weekNo: 1, dayOfWeek: 1, slotKey: 'c1', assistantId: 1,
        source: 'manual', continuityExceptionReason: '已批准的临时补位' }],
    }, () => {})
    expect(result.legal).toBe(true)
    expect(result.weeks[0].assignments).toHaveLength(1)
  })

  it('局部改良不能为了工时均衡替换已接受的锁定保留项', () => {
    const keep = [1, 2].map((n) => ({ weekNo: 1, dayOfWeek: 1, slotKey: `c${n}`, assistantId: 1 }))
    const input = {
      rules: { ...DEFAULT_RULES, weekStart: 1, weekEnd: 1, workdays: [1],
        workSections: [{ start: 1, end: 2, label: '合成时段' }], minPerSlot: 1, maxPerSlot: 1,
        minSectionsPerAssistant: 1, maxSectionsPerAssistant: 2, balanceDaily: false },
      assistants: [{ id: 1, name: '锁定助理', identity: 'undergrad' as const, minSections: 0 },
        { id: 2, name: '待补工时助理', identity: 'undergrad' as const }], courses: [], keep,
    }
    const withoutImprovement = runScheduleJob({ ...input, improve: false }, () => {})
    expect(withoutImprovement.weeks[0].assignments.every((a) => a.assistantId === 1)).toBe(true)
    const result = runScheduleJob(input, () => {})
    expect(result.legal).toBe(true)
    expect(result.weeks[0].assignments).toEqual(expect.arrayContaining(
      keep.map(({ weekNo: _week, ...row }) => expect.objectContaining(row)),
    ))
  })
})
