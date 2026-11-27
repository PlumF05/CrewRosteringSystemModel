import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { db } from './database'
import { assistantRepo, courseRepo, dutyScheduleRepo } from './repositories'
import { getDataRevision } from './dataRevision'
import { confirmAssistantTimetableStatus, createAssistant, removeAssistant, updateAssistant } from './assistantService'

const input = { name: '合成助理', studentNo: 'ASSISTANT-SERVICE', identity: 'undergrad' as const }

beforeEach(async () => {
  await db.delete()
  await db.open()
})
afterEach(() => vi.restoreAllMocks())

describe('助理页面写入与日志的一致性', () => {
  it('新增的日志失败时，人员和业务版本一起回滚', async () => {
    const revision = await getDataRevision()
    vi.spyOn(db.operation_log, 'add').mockRejectedValueOnce(new Error('注入：日志失败'))
    await expect(createAssistant(input)).rejects.toThrow('日志失败')
    expect(await assistantRepo.count()).toBe(0)
    expect(await getDataRevision()).toBe(revision)
  })

  it('更新的日志失败时，原记录和业务版本一起保留', async () => {
    const id = await assistantRepo.add(input)
    const original = await assistantRepo.get(id)
    const revision = await getDataRevision()
    vi.spyOn(db.operation_log, 'add').mockRejectedValueOnce(new Error('注入：日志失败'))
    await expect(updateAssistant(id, { ...input, name: '已更名' })).rejects.toThrow('日志失败')
    expect(await assistantRepo.get(id)).toEqual(original)
    expect(await getDataRevision()).toBe(revision)
  })

  it('删除的日志失败时，人员、课程、排班和业务版本全部保留', async () => {
    const id = await assistantRepo.add(input)
    await courseRepo.replaceForAssistant(id, [{
      assistantId: id, courseNo: 'C1', courseName: '合成课程', dayOfWeek: 1,
      sectionText: '第一节', sectionStart: 1, sectionEnd: 1, weekRanges: [[1, 1]],
    }])
    await dutyScheduleRepo.add({ assistantId: id, weekNo: 1, dayOfWeek: 2, timeSlot: 'c1' })
    const assistant = await assistantRepo.get(id)
    const courses = await courseRepo.listByAssistant(id)
    const duties = await dutyScheduleRepo.all()
    const revision = await getDataRevision()
    vi.spyOn(db.operation_log, 'add').mockRejectedValueOnce(new Error('注入：日志失败'))
    await expect(removeAssistant(id)).rejects.toThrow('日志失败')
    expect(await assistantRepo.get(id)).toEqual(assistant)
    expect(await courseRepo.listByAssistant(id)).toEqual(courses)
    expect(await dutyScheduleRepo.all()).toEqual(duties)
    expect(await getDataRevision()).toBe(revision)
  })

  it('确认课表状态的日志失败时，不留下半完成状态', async () => {
    const id = await assistantRepo.add(input)
    const original = await assistantRepo.get(id)
    const revision = await getDataRevision()
    vi.spyOn(db.operation_log, 'add').mockRejectedValueOnce(new Error('注入：日志失败'))
    await expect(confirmAssistantTimetableStatus(id, 'confirmed_empty')).rejects.toThrow('日志失败')
    expect(await assistantRepo.get(id)).toEqual(original)
    expect(await getDataRevision()).toBe(revision)
  })

  it('课表在确认无课前已导入时，保留更新后的状态和版本', async () => {
    const id = await assistantRepo.add(input)
    await courseRepo.replaceForAssistant(id, [{
      assistantId: id, courseNo: 'C1', courseName: '合成课程', dayOfWeek: 1,
      sectionText: '第一节', sectionStart: 1, sectionEnd: 1, weekRanges: [[1, 1]],
    }])
    await assistantRepo.update(id, { timetableStatus: 'ready' })
    const revision = await getDataRevision()
    await expect(confirmAssistantTimetableStatus(id, 'confirmed_empty')).rejects.toThrow('课表状态已变化')
    expect((await assistantRepo.get(id))?.timetableStatus).toBe('ready')
    expect(await getDataRevision()).toBe(revision)
    expect(await db.operation_log.count()).toBe(0)
  })

  it('成功动作各写入一条原有格式日志，且每次只推进一个版本', async () => {
    const revision = await getDataRevision()
    const id = await createAssistant(input)
    expect(await getDataRevision()).toBe(revision + 1)
    await updateAssistant(id, { ...input, name: '已更名' })
    expect(await getDataRevision()).toBe(revision + 2)
    await confirmAssistantTimetableStatus(id, 'confirmed_empty')
    expect(await getDataRevision()).toBe(revision + 3)
    await removeAssistant(id)
    expect(await getDataRevision()).toBe(revision + 4)
    expect((await db.operation_log.toArray()).map(log => ({ action: log.action, detail: log.detail }))).toEqual([
      { action: 'assistant.add', detail: { studentNo: input.studentNo, name: input.name } },
      { action: 'assistant.update', detail: { studentNo: input.studentNo, name: '已更名' } },
      { action: 'assistant.timetableStatus', detail: { studentNo: input.studentNo, name: '已更名', from: 'missing', to: 'confirmed_empty' } },
      { action: 'assistant.remove', detail: { studentNo: input.studentNo, name: '已更名' } },
    ])
  })
})
