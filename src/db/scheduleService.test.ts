/**
 * 全周期原子保存测试（S2，2026-10-26，FE-12）。
 *
 * 覆盖：
 * - 多周整体替换成功 + 版本递增；
 * - 故障注入：第 N 周写入失败 → 全部周回滚（不出现"前几周新、后几周旧"）；
 * - 旧预览拒绝：预览生成后版本前进（如发生导入），携带旧版本的保存抛 StaleDataError
 *   且不改动任何数据。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { db } from './database'
import { assistantRepo, configRepo, dutyScheduleRepo } from './repositories'
import { readScheduleInputs, saveFullCycle, type SaveWeekInput } from './scheduleService'
import { StaleDataError, getDataRevision } from './dataRevision'
import { importTimetableForStudent } from './importService'
import type { ParsedCourse } from '../spreadsheets/courseParser'

const week = (weekNo: number, rows: Array<[number, string, number]>) => ({
  weekNo,
  rows: rows.map(([dayOfWeek, timeSlot, assistantId]) => ({ dayOfWeek, timeSlot, assistantId })),
})

const pc: ParsedCourse = {
  courseNo: 'C1',
  courseName: '课',
  kind: 'theory',
  identity: 'undergrad',
  className: '01',
  weekRanges: [[1, 4]],
  dayOfWeek: 1,
  sectionText: '第一节-第二节',
  sectionStart: 1,
  sectionEnd: 2,
  location: '',
  sourceText: '',
}

beforeEach(async () => {
  await db.delete()
  await db.open()
})

async function seedAssistants(ids: number[]) {
  await db.assistant.bulkAdd(ids.map((id) => ({ id, studentNo: `SAVE-TEST-${id}`, name: `合成助理${id}`,
    identity: 'undergrad' as const, createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z' })))
}

describe('saveFullCycle（全周期原子保存）', () => {
  it.each([
    ['重复周次', [week(1, [[1, 'c1', 1]]), week(1, [[2, 'c2', 1]])]],
    ['范围外周次', [week(2, [[1, 'c1', 1]])]],
    ['无效星期', [week(1, [[8, 'c1', 1]])]],
    ['无效节次', [week(1, [[1, 'c99', 1]])]],
  ] satisfies Array<[string, SaveWeekInput[]]> )('%s 整批拒绝，旧排班、日志和写入版本不变', async (_label, weeks) => {
    await seedAssistants([1])
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c9', assistantId: 1 })
    const before = await dutyScheduleRepo.all()
    const revision = await getDataRevision()
    const logs = await db.operation_log.count()
    await expect(saveFullCycle(weeks, revision, { weekRange: [1, 1], mode: 'perWeek' })).rejects.toThrow()
    expect(await dutyScheduleRepo.all()).toEqual(before)
    expect(await getDataRevision()).toBe(revision)
    expect(await db.operation_log.count()).toBe(logs)
    expect(await db.config.get('scheduleWriteRevision')).toBeUndefined()
  })

  it('人员不存在时拒绝保存，不能产生孤儿排班', async () => {
    const revision = await getDataRevision()
    await expect(saveFullCycle([week(1, [[1, 'c1', 404]])], revision,
      { weekRange: [1, 1], mode: 'perWeek' })).rejects.toThrow('助理')
    expect(await dutyScheduleRepo.all()).toEqual([])
    expect(await getDataRevision()).toBe(revision)
    expect(await db.operation_log.count()).toBe(0)
  })

  it('空保存请求拒绝，不能把未保存的当前数据标记为刚完成写入', async () => {
    const revision = await getDataRevision()
    await expect(saveFullCycle([], revision, { weekRange: [1, 1], mode: 'perWeek' })).rejects.toThrow()
    expect(await getDataRevision()).toBe(revision)
    expect(await db.config.get('scheduleWriteRevision')).toBeUndefined()
    expect(await db.operation_log.count()).toBe(0)
  })

  it('多周整体替换：旧数据被清空，新数据完整落库，版本递增', async () => {
    await seedAssistants([1, 2])
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c9', assistantId: 99 })
    const beforeRevision = await getDataRevision()
    const rev = await saveFullCycle(
      [
        week(1, [[1, 'c1', 1], [1, 'c2', 1]]),
        week(2, [[2, 'c1', 2]]),
      ],
      await getDataRevision(),
      { weekRange: [1, 2], mode: 'perWeek' },
    )
    expect(rev).toBe(beforeRevision + 1)
    const w1 = await dutyScheduleRepo.listByWeek(1)
    expect(w1).toHaveLength(2)
    expect(w1.some((r) => r.assistantId === 99)).toBe(false) // 旧数据已清
    expect(await dutyScheduleRepo.listByWeek(2)).toHaveLength(1)
    expect((await db.operation_log.orderBy('id').last())?.action).toBe('schedule.write')
  })

  it('FE-12 故障注入：第 2 周写入失败 → 两周全部回滚', async () => {
    await seedAssistants([1, 2])
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: 7 }) // 旧数据
    const beforeRevision = await getDataRevision()
    const bulkAdd = db.duty_schedule.bulkAdd.bind(db.duty_schedule)
    const spy = vi.spyOn(db.duty_schedule, 'bulkAdd').mockImplementationOnce((...args) => bulkAdd(...args))
      .mockRejectedValueOnce(new Error('注入：第 2 周写入失败'))
    await expect(
      saveFullCycle(
        [week(1, [[1, 'c1', 1]]), week(2, [[2, 'c1', 2]])],
        await getDataRevision(),
        { weekRange: [1, 2], mode: 'perWeek' },
      ),
    ).rejects.toThrow('注入')
    spy.mockRestore()

    // 全周期保持旧状态：第 1 周未被替换，第 2 周没有部分写入
    const w1 = await dutyScheduleRepo.listByWeek(1)
    expect(w1).toHaveLength(1)
    expect(w1[0].assistantId).toBe(7)
    expect(await dutyScheduleRepo.listByWeek(2)).toHaveLength(0)
    expect(await getDataRevision()).toBe(beforeRevision)
  })

  it('S3：写入行携带 locked / 短段例外原因，落库不丢失', async () => {
    await seedAssistants([5, 6])
    await saveFullCycle(
      [
        {
          weekNo: 3,
          rows: [
            { dayOfWeek: 1, timeSlot: 'c1', assistantId: 5, source: 'manual', locked: true, continuityExceptionReason: '老师补位' },
            { dayOfWeek: 1, timeSlot: 'c2', assistantId: 6, source: 'auto', locked: false },
          ],
        },
      ],
      await getDataRevision(),
      { weekRange: [3, 3], mode: 'perWeek' },
    )
    const rows = await dutyScheduleRepo.listByWeek(3)
    const manual = rows.find((r) => r.assistantId === 5)!
    expect(manual.locked).toBe(true)
    expect(manual.continuityExceptionReason).toBe('老师补位')
    const auto = rows.find((r) => r.assistantId === 6)!
    expect(auto.locked).toBe(false)
    expect(auto.continuityExceptionReason).toBeUndefined()
  })

  it('旧预览拒绝：预览后发生过导入（版本前进）→ StaleDataError 且零改动', async () => {
    const previewRevision = await getDataRevision()
    // 预览生成后、写入前，发生了另一次业务写入（导入）
    await importTimetableForStudent({
      studentName: '示例学生A',
      studentNo: '1024002',
      identity: 'undergrad',
      courses: [pc],
    })
    await expect(
      saveFullCycle([week(1, [[1, 'c1', 1]])], previewRevision, { weekRange: [1, 1], mode: 'perWeek' }),
    ).rejects.toBeInstanceOf(StaleDataError)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(0)
  })
})

describe('计算输入快照', () => {
  it('计算期间修改人员：输入保持原样，完成后的旧预览不能取得新版本并覆盖数据库', async () => {
    const id = await assistantRepo.add({ studentNo: 'AUDIT-SNAPSHOT', name: '计算前', identity: 'undergrad' })
    const input = await readScheduleInputs()
    // 模拟 Worker 计算尚未完成时，另一业务操作已提交。
    await assistantRepo.update(id, { name: '计算后' })
    expect(input.assistants[0].name).toBe('计算前')
    expect(await getDataRevision()).toBeGreaterThan(input.revision)
    await expect(saveFullCycle([week(1, [[1, 'c1', id]])], input.revision,
      { weekRange: [1, 1], mode: 'perWeek' })).rejects.toBeInstanceOf(StaleDataError)
    expect(await db.duty_schedule.count()).toBe(0)
  })

  it('读取时重新加载当前规则，排班写入标记与输入版本同时取得', async () => {
    await configRepo.set('rules', { weekStart: 3, weekEnd: 4 })
    await configRepo.set('scheduleWriteRevision', await getDataRevision())
    const input = await readScheduleInputs()
    expect(input.rules.weekStart).toBe(3)
    expect(input.rules.weekEnd).toBe(4)
    expect(input.writeRevision).toBe(input.revision)
  })
})
