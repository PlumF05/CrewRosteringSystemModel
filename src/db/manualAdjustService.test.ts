/**
 * 手动调整服务测试（S3 第一片 / F04 / FE-08，2026-10-26）。
 *
 * 覆盖：候选与冲突解释、添加（课程冲突/容量/个人上限/短段例外）、
 * 移除与移动的原子性与拒绝路径、锁定/解锁、例外登记与清除、CAS 陈旧拒绝、
 * 遗留旧问题不阻塞无关操作。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { CrsmDatabase, db } from './database'
import { assistantRepo, courseRepo, configRepo, dutyScheduleRepo } from './repositories'
import {
  ManualAdjustRejected,
  addManualAssignment,
  getAdjustHistory,
  getSlotCandidates,
  readManualAdjustContext,
  previewManualPlacement,
  moveAssignment,
  removeAssignment,
  setContinuityException,
  setLocked,
  undoRedoAdjust,
} from './manualAdjustService'
import { DEFAULT_RULES, type SchedulingRules } from '../algorithms/types'
import { StaleDataError, getDataRevision } from './dataRevision'

const rules = (over: Partial<SchedulingRules> = {}): SchedulingRules => ({
  ...DEFAULT_RULES,
  workdays: [1, 2, 3, 4, 5],
  workSections: [{ start: 1, end: 4, label: '上午' }],
  balanceDaily: false,
  minConsecutiveSections: 1,
  ...over,
})

async function seed(opts: { minConsecutive?: number; maxPerSlot?: number } = {}) {
  await configRepo.set('rules', rules({
    ...(opts.minConsecutive ? { minConsecutiveSections: opts.minConsecutive } : {}),
    ...(opts.maxPerSlot ? { maxPerSlot: opts.maxPerSlot } : {}),
  }))
  const a1 = await assistantRepo.add({ name: '示例学生A', studentNo: '1', identity: 'undergrad' })
  const a2 = await assistantRepo.add({ name: '示例学生B', studentNo: '2', identity: 'undergrad' })
  return { a1, a2 }
}

beforeEach(async () => {
  await db.delete()
  await db.open()
})

describe('候选与冲突解释（FE-08）', () => {
  it('手动添加仍提示未导入或待核对课表，但不阻止确认保存', async () => {
    const { a1, a2 } = await seed()
    await db.assistant.update(a2, { timetableStatus: 'needs_review' })
    const context = await readManualAdjustContext(1, 1, 'c1')
    for (const [assistantId, reason] of [[a1, '未导入课表'], [a2, '待核对']] as const) {
      const preview = previewManualPlacement(context, { kind: 'add', assistantId, to: { dayOfWeek: 1, timeSlot: 'c1' } })
      expect(preview.notices.join('；')).toContain(reason)
    }
    expect(await getDataRevision()).toBe(context.revision)
    await addManualAssignment({ weekNo: 1, assistantId: a1, dayOfWeek: 1, timeSlot: 'c1' }, context.revision)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(1)
  })

  it('旧 ready 状态含未知节次时，移动预览保留所选人员目标日的待核对提示', async () => {
    const { a1 } = await seed()
    await courseRepo.replaceForAssistant(a1, [{ assistantId: a1, courseNo: '', courseName: '时间待定课程',
      weekRanges: [[1, 17]], dayOfWeek: 2, sectionText: '时间待定', sectionStart: null, sectionEnd: null }])
    await db.assistant.update(a1, { timetableStatus: 'ready' })
    const rowId = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 })
    const context = await readManualAdjustContext(1, 1, 'c1')
    const preview = previewManualPlacement(context, { kind: 'move', rowId, to: { dayOfWeek: 2, timeSlot: 'c2' } })
    expect(preview.notices.join('；')).toContain('时间待定')
    expect(preview.notices.join('；')).toContain('人工核对')
    expect(previewManualPlacement(context, { kind: 'move', rowId, to: { dayOfWeek: 3, timeSlot: 'c2' } }).notices).toEqual([])
  })

  it('点选目标的添加预览与实际保存的课程/容量冲突一致，预览不落库', async () => {
    const { a1, a2 } = await seed({ maxPerSlot: 1 })
    await courseRepo.replaceForAssistant(a1, [{ assistantId: a1, courseNo: '', courseName: '目标班次课程',
      weekRanges: [[1, 17]], dayOfWeek: 2, sectionText: '第二节', sectionStart: 2, sectionEnd: 2 }])
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c2', assistantId: a2 })
    const context = await readManualAdjustContext(1, 1, 'c1')
    const logs = await db.operation_log.count()
    const to = { dayOfWeek: 2, timeSlot: 'c2' }
    const preview = previewManualPlacement(context, { kind: 'add', assistantId: a1, to })
    expect(preview.conflicts.map(v => v.type)).toEqual(expect.arrayContaining(['course-conflict', 'slot-over-capacity']))
    expect(await getDataRevision()).toBe(context.revision)
    expect(await db.operation_log.count()).toBe(logs)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(1)
    const saved = await addManualAssignment({ weekNo: 1, assistantId: a1, ...to }, context.revision)
    expect(saved.warnings).toEqual(preview.conflicts)
  })

  it('多人班次只移动所选记录，保留其他人员与锁定说明；移动预览等于实际提示', async () => {
    const { a1, a2 } = await seed({ maxPerSlot: 1 })
    const id = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1,
      source: 'manual', locked: true, continuityExceptionReason: '原有说明' })
    const other = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a2 })
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c2', assistantId: a2 })
    const context = await readManualAdjustContext(1, 1, 'c1')
    const to = { dayOfWeek: 2, timeSlot: 'c2' }
    const preview = previewManualPlacement(context, { kind: 'move', rowId: id, to })
    const saved = await moveAssignment(id, to, context.revision)
    expect(saved.warnings).toEqual(preview.conflicts)
    expect((await db.duty_schedule.get(other))?.timeSlot).toBe('c1')
    expect(await db.duty_schedule.get(id)).toMatchObject({ ...to, locked: true, continuityExceptionReason: '原有说明' })
    await undoRedoAdjust('undo', await getDataRevision())
    expect(await db.duty_schedule.get(id)).toMatchObject({ dayOfWeek: 1, timeSlot: 'c1' })
  })

  it('目标已有同一人时拒绝移动，整周数据、日志和版本不变', async () => {
    const { a1 } = await seed()
    const id = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 })
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c2', assistantId: a1 })
    const context = await readManualAdjustContext(1, 1, 'c1')
    const to = { dayOfWeek: 2, timeSlot: 'c2' }
    expect(previewManualPlacement(context, { kind: 'move', rowId: id, to }).conflicts.some(v => v.type === 'duplicate')).toBe(true)
    const logs = await db.operation_log.count()
    await expect(moveAssignment(id, to, context.revision)).rejects.toBeInstanceOf(ManualAdjustRejected)
    expect(await dutyScheduleRepo.listByWeek(1)).toEqual(context.rows)
    expect(await getDataRevision()).toBe(context.revision)
    expect(await db.operation_log.count()).toBe(logs)
  })

  it('有课者标注课程信息；已在时段者标注；可排者无原因', async () => {
    const { a1, a2 } = await seed()
    await courseRepo.replaceForAssistant(a1, [])
    await courseRepo.replaceForAssistant(a2, [
      { assistantId: a2, courseNo: '', courseName: '编译原理', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 1, sectionText: '第一节-第二节', sectionStart: 1, sectionEnd: 2 },
    ])
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 })
    // a1 未导课表？replaceForAssistant(a1, []) 写 0 条 → 状态仍是 missing（无导入标记）
    const cands = await getSlotCandidates(1, 1, 'c1')
    const byId = Object.fromEntries(cands.map((c) => [c.assistantId, c]))
    expect(byId[a1].eligible).toBe(false)
    expect(byId[a1].reason).toContain('已在该时段')
    expect(byId[a2].eligible).toBe(false)
    expect(byId[a2].reason).toContain('编译原理')
  })

  it('时段满员后其余候选标注"时段已满"', async () => {
    const { a1, a2 } = await seed({ maxPerSlot: 1 })
    await courseRepo.replaceForAssistant(a1, [])
    await courseRepo.replaceForAssistant(a2, [])
    // 两个"确认无课"状态
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await db.assistant.update(a2, { timetableStatus: 'confirmed_empty' })
    await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 })
    const cands = await getSlotCandidates(1, 1, 'c1')
    const b2 = cands.find((c) => c.assistantId === a2)!
    expect(b2.eligible).toBe(false)
    expect(b2.reason).toContain('时段已满')
  })
})

describe('添加（含短段例外语义）', () => {
  it('合法添加默认锁定；个人上限超限仅警告仍保存', async () => {
    const { a1 } = await seed({ maxPerSlot: 2 })
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty', customMaxSections: 1 })
    const r = await addManualAssignment(
      { weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 },
      await getDataRevision(),
    )
    expect(r.revision).toBeGreaterThan(0)
    const rows = await dutyScheduleRepo.listByWeek(1)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('manual')
    expect(rows[0].locked).toBe(true)

    // 第二条超过个人周上限，仍直接保存并返回原因
    const over = await addManualAssignment({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    expect(over.warnings?.some(v => v.type === 'personal-over-max')).toBe(true)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(2)
  })

  it('课程冲突仅给出明细且直接保存', async () => {
    const { a1 } = await seed()
    await courseRepo.replaceForAssistant(a1, [
      { assistantId: a1, courseNo: '', courseName: '操作系统', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 3, sectionText: '第二节-第三节', sectionStart: 2, sectionEnd: 3 },
    ])
    const result = await addManualAssignment({ weekNo: 1, dayOfWeek: 3, timeSlot: 'c2', assistantId: a1 }, await getDataRevision())
    expect(result.warnings?.some(v => v.message.includes('操作系统'))).toBe(true)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(1)
  })

  it('手动短段不要求填写例外，冲突与可选原因可追溯', async () => {
    const { a1 } = await seed({ minConsecutive: 2 })
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    const short = await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c3', assistantId: a1 }, await getDataRevision())
    expect(short.warnings?.some(v => v.type === 'continuity-broken')).toBe(true)
    await removeAssignment((await dutyScheduleRepo.listByWeek(1))[0].id!, await getDataRevision())

    await addManualAssignment(
      { weekNo: 1, dayOfWeek: 1, timeSlot: 'c2', assistantId: a1, continuityExceptionReason: '老师指定中午前单节补位' },
      await getDataRevision(),
    )
    const rows = await dutyScheduleRepo.listByWeek(1)
    expect(rows[0].continuityExceptionReason).toBe('老师指定中午前单节补位')

    // 有课的原因仍报告，但人工可以直接保存
    const { a2 } = { a2: (await assistantRepo.list()).find((a) => a.studentNo === '2')!.id! }
    await courseRepo.replaceForAssistant(a2, [
      { assistantId: a2, courseNo: '', courseName: '算法', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 2, sectionText: '第一节-第一节', sectionStart: 1, sectionEnd: 1 },
    ])
    const conflict = await addManualAssignment(
      { weekNo: 1, dayOfWeek: 2, timeSlot: 'c1', assistantId: a2, continuityExceptionReason: 'x' }, await getDataRevision())
    expect(conflict.warnings?.some(v => v.message.includes('算法'))).toBe(true)
  })
})

describe('移除 / 移动 / 锁定 / 例外维护', () => {
  it('清除仍必需的短段例外也允许，返回警告并可撤销', async () => {
    const { a1 } = await seed({ minConsecutive: 2 })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1,
      continuityExceptionReason: '单节说明' }, await getDataRevision())
    const row = (await dutyScheduleRepo.listByWeek(1))[0]
    const result = await setContinuityException(row.id!, null, await getDataRevision())
    expect(result.warnings?.some(v => v.type === 'continuity-broken')).toBe(true)
    expect((await db.duty_schedule.get(row.id!))?.continuityExceptionReason).toBeUndefined()
    await undoRedoAdjust('undo', await getDataRevision())
    expect((await db.duty_schedule.get(row.id!))?.continuityExceptionReason).toBe('单节说明')
  })

  it('补齐连续段后可以清除不再需要的例外，且仍可撤销重做', async () => {
    const { a1 } = await seed({ minConsecutive: 2 })
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment(
      { weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1, continuityExceptionReason: '临时批准' },
      await getDataRevision(),
    )
    const row = (await dutyScheduleRepo.listByWeek(1))[0]
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c2', assistantId: a1 }, await getDataRevision())
    await setContinuityException(row.id!, null, await getDataRevision())
    expect((await db.duty_schedule.get(row.id!))?.continuityExceptionReason).toBeUndefined()
    await undoRedoAdjust('undo', await getDataRevision())
    expect((await db.duty_schedule.get(row.id!))?.continuityExceptionReason).toBe('临时批准')
    await undoRedoAdjust('redo', await getDataRevision())
    expect((await db.duty_schedule.get(row.id!))?.continuityExceptionReason).toBeUndefined()
  })

  it('移动到冲突位置仍原子保存，返回课程原因', async () => {
    const { a1, a2 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await courseRepo.replaceForAssistant(a2, [
      { assistantId: a2, courseNo: '', courseName: '数据库', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 4, sectionText: '第三节-第三节', sectionStart: 3, sectionEnd: 3 },
    ])
    // a2 有课（周三 c3）→ a1 正常排在周一 c1，试图把 a1 移到有课助理无关的位置成功；
    // a2 的既有安排移进自己有课位置仍保存，并提示课程原因
    const row1 = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 })
    await moveAssignment(row1, { dayOfWeek: 2, timeSlot: 'c3' }, await getDataRevision())
    expect((await dutyScheduleRepo.listByWeek(1))[0].dayOfWeek).toBe(2)

    await db.assistant.update(a2, { timetableStatus: 'ready' })
    const row2 = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c2', assistantId: a2 })
    const moved = await moveAssignment(row2, { dayOfWeek: 4, timeSlot: 'c3' }, await getDataRevision())
    expect(moved.warnings?.some(v => v.message.includes('数据库'))).toBe(true)
    const rows = await dutyScheduleRepo.listByWeek(1)
    expect(rows.find((r) => r.id === row2)!.dayOfWeek).toBe(4)
  })

  it('锁定/解锁与例外清除的字段维护', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    const id = await addManualAssignment(
      { weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1, continuityExceptionReason: '临时' },
      await getDataRevision(),
    ).then(async () => (await dutyScheduleRepo.listByWeek(1))[0].id!)

    await setLocked(id, false, await getDataRevision())
    expect((await dutyScheduleRepo.listByWeek(1))[0].locked).toBe(false)
    await setLocked(id, true, await getDataRevision())

    await setContinuityException(id, null, await getDataRevision())
    const row = (await dutyScheduleRepo.listByWeek(1))[0]
    expect(row.continuityExceptionReason).toBeUndefined()
    // 空原因拒绝
    await expect(setContinuityException(id, '  ', await getDataRevision())).rejects.toThrow('原因不能为空')
  })

  it('移除锁定项：显式操作允许（其自身锁定不阻塞）', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const id = (await dutyScheduleRepo.listByWeek(1))[0].id!
    await removeAssignment(id, await getDataRevision())
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(0)
  })
})

describe('并发与遗留问题', () => {
  it('满员仍可添加其他助理，返回超员原因并记录日志', async () => {
    const { a1, a2 } = await seed({ maxPerSlot: 1 })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const result = await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a2 }, await getDataRevision())
    expect(result.warnings?.some(v => v.type === 'slot-over-capacity')).toBe(true)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(2)
    const log = await db.operation_log.orderBy('id').last()
    expect(JSON.stringify(log?.detail)).toContain('slot-over-capacity')
    const context = await readManualAdjustContext(1, 1, 'c1')
    expect(context.warnings.some(v => v.type === 'slot-over-capacity')).toBe(true)
  })

  it('移除连续段的一节允许留下短段，并可撤销重做', async () => {
    const { a1 } = await seed({ minConsecutive: 2 })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c2', assistantId: a1 }, await getDataRevision())
    const row = (await dutyScheduleRepo.listByWeek(1))[0]
    const result = await removeAssignment(row.id!, await getDataRevision())
    expect(result.warnings?.some(v => v.type === 'continuity-broken')).toBe(true)
    await undoRedoAdjust('undo', await getDataRevision())
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(2)
    await undoRedoAdjust('redo', await getDataRevision())
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(1)
  })

  it('重复、未知人员和无效位置仍拒绝且版本日志不变', async () => {
    const { a1 } = await seed()
    const params = { weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }
    await addManualAssignment(params, await getDataRevision())
    const revision = await getDataRevision()
    const logs = await db.operation_log.count()
    await expect(addManualAssignment(params, revision)).rejects.toBeInstanceOf(ManualAdjustRejected)
    await expect(addManualAssignment({ ...params, assistantId: 99999 }, revision)).rejects.toBeInstanceOf(ManualAdjustRejected)
    await expect(addManualAssignment({ ...params, dayOfWeek: 9 }, revision)).rejects.toThrow('格式无效')
    expect(await getDataRevision()).toBe(revision)
    expect(await db.operation_log.count()).toBe(logs)
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(1)
  })

  it('手调显示数据和提交版本属于同一快照，并发改动后不能用新版本覆盖旧显示', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const row = (await dutyScheduleRepo.listByWeek(1))[0]
    const revision = await getDataRevision()
    const other = new CrsmDatabase()
    await other.open()
    let pendingWrite: Promise<void> | undefined
    const get = db.config.get.bind(db.config)
    const spy = vi.spyOn(db.config, 'get').mockImplementation((key: unknown) => {
      // Dexie 有主键与条件对象两个重载；此并发探针只拦截实际使用的主键读取。
      if (typeof key !== 'string') throw new Error('并发探针只支持配置主键读取')
      if (key === 'dataRevision' && !pendingWrite) {
        // 在显示数据读完、提交版本读取前发起另一连接的写入。
        // 直接创建原生事务以固定排队顺序，不依赖不同 Dexie 连接的启动微任务时序。
        const tx = other.backendDB().transaction(['config', 'duty_schedule'], 'readwrite')
        pendingWrite = new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('并发测试写入失败'))
        })
        tx.objectStore('duty_schedule').put({ ...row, locked: false })
        tx.objectStore('config').put({ key: 'dataRevision', value: revision + 1 })
      }
      return get(key)
    })
    try {
      const input = await readManualAdjustContext(1, 1, 'c1')
      await pendingWrite
      expect(input.rows[0].locked).toBe(true)
      expect(input.candidates.find((c) => c.assistantId === a1)?.reason).toBe('已在该时段')
      expect(input.revision).toBe(revision)
      await expect(setLocked(row.id!, false, input.revision)).rejects.toBeInstanceOf(StaleDataError)
    } finally {
      spy.mockRestore()
      await pendingWrite
      other.close()
    }
  })

  it('CAS：基于旧版本的操作被拒（StaleDataError）', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    const stale = await getDataRevision()
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    await expect(
      addManualAssignment({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c1', assistantId: a1 }, stale),
    ).rejects.toBeInstanceOf(StaleDataError)
  })

  it('遗留旧问题不阻塞无关操作（差分校验）', async () => {
    const { a1, a2 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await db.assistant.update(a2, { timetableStatus: 'confirmed_empty' })
    // 预置一条"遗留违规"：a2 排在自己的课上（绕过服务直接写库模拟旧数据）
    await courseRepo.replaceForAssistant(a2, [
      { assistantId: a2, courseNo: '', courseName: '旧课', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 5, sectionText: '第一节-第一节', sectionStart: 1, sectionEnd: 1 },
    ])
    await db.duty_schedule.add({ weekNo: 1, dayOfWeek: 5, timeSlot: 'c1', assistantId: a2, status: 'normal', source: 'auto',
      createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z' })
    // a1 在别处的正常手调不应被 a2 的遗留冲突阻塞
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(2)
  })
})

describe('撤销 / 重做（FE-10）', () => {
  it('添加 → 撤销删除 → 重做原行原 id 回来；栈状态正确', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const added = (await dutyScheduleRepo.listByWeek(1))[0]
    let h = await getAdjustHistory()
    expect(h.canUndo).toBe(true)
    expect(h.canRedo).toBe(false)

    const undone = await undoRedoAdjust('undo', await getDataRevision())
    expect(undone?.label).toContain('添加')
    expect(await dutyScheduleRepo.listByWeek(1)).toHaveLength(0)
    h = await getAdjustHistory()
    expect(h.canUndo).toBe(false)
    expect(h.canRedo).toBe(true)

    await undoRedoAdjust('redo', await getDataRevision())
    const rows = await dutyScheduleRepo.listByWeek(1)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(added.id) // 原 id 复原（撤销日志携带完整行）
    expect(rows[0].source).toBe('manual')
  })

  it('移动 → 撤销回到原位；锁定切换可撤销', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const id = (await dutyScheduleRepo.listByWeek(1))[0].id!

    await moveAssignment(id, { dayOfWeek: 3, timeSlot: 'c2' }, await getDataRevision())
    await undoRedoAdjust('undo', await getDataRevision())
    let row = (await dutyScheduleRepo.listByWeek(1))[0]
    expect(`${row.dayOfWeek}|${row.timeSlot}`).toBe('1|c1')

    await setLocked(id, false, await getDataRevision())
    expect((await dutyScheduleRepo.listByWeek(1))[0].locked).toBe(false)
    await undoRedoAdjust('undo', await getDataRevision())
    expect((await dutyScheduleRepo.listByWeek(1))[0].locked).toBe(true)
  })

  it('新操作截断 redo 分支', async () => {
    const { a1, a2 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await db.assistant.update(a2, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    await undoRedoAdjust('undo', await getDataRevision())
    expect((await getAdjustHistory()).canRedo).toBe(true)
    // 新编辑 → redo 分支被截断
    await addManualAssignment({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c1', assistantId: a2 }, await getDataRevision())
    expect((await getAdjustHistory()).canRedo).toBe(false)
  })

  it('撤销即使遇到新课程冲突也允许，并可重做', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const id = (await dutyScheduleRepo.listByWeek(1))[0].id!
    await moveAssignment(id, { dayOfWeek: 1, timeSlot: 'c3' }, await getDataRevision())
    // 原位新增课程后，撤销仍执行并给出课程冲突原因
    await courseRepo.replaceForAssistant(a1, [
      { assistantId: a1, courseNo: '', courseName: '新课', kind: 'theory', weekRanges: [[1, 17]], dayOfWeek: 1, sectionText: '第一节-第一节', sectionStart: 1, sectionEnd: 1 },
    ])
    const result = await undoRedoAdjust('undo', await getDataRevision())
    expect(result?.warnings.some(v => v.type === 'course-conflict')).toBe(true)
    expect((await dutyScheduleRepo.listByWeek(1))[0].timeSlot).toBe('c1')
    await undoRedoAdjust('redo', await getDataRevision())
    expect((await dutyScheduleRepo.listByWeek(1))[0].timeSlot).toBe('c3')
  })

  it('失效条目（行被重排覆盖）自动跳过并清理', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    // 模拟全周期重排覆盖：直接清库重写（绕过服务，日志未同步）
    await db.duty_schedule.where('weekNo').equals(1).delete()
    await db.duty_schedule.add({ weekNo: 1, dayOfWeek: 2, timeSlot: 'c1', assistantId: a1, status: 'normal', source: 'auto',
      createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z' })
    expect((await getAdjustHistory()).canUndo).toBe(true) // 只报告，不预清理
    const r = await undoRedoAdjust('undo', await getDataRevision())
    expect(r).toBeNull() // 唯一日志条目失效 → 跳过后无可撤销
    expect((await getAdjustHistory()).canUndo).toBe(false)
  })

  it('撤销也走 CAS：旧版本被拒', async () => {
    const { a1 } = await seed()
    await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
    await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
    const stale = await getDataRevision()
    await setLocked((await dutyScheduleRepo.listByWeek(1))[0].id!, true, await getDataRevision())
    await expect(undoRedoAdjust('undo', stale)).rejects.toBeInstanceOf(StaleDataError)
  })
})
