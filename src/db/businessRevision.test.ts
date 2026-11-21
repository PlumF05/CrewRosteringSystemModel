import { beforeEach, describe, expect, it } from 'vitest'
import 'fake-indexeddb/auto'
import { db } from './database'
import { assistantRepo, configRepo, courseRepo, dutyScheduleRepo } from './repositories'
import { getDataRevision, StaleDataError, withDataRevision } from './dataRevision'
import { saveFullCycle } from './scheduleService'
import { DEFAULT_RULES } from '../algorithms/types'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

describe('页面实际使用的仓储写入口也保护旧排班预览', () => {
  it.each(['assistant.add', 'assistant.update', 'assistant.remove', 'rules', 'course', 'duty.remove'] as const)(
    '%s 之后，生成于修改前的预览不能覆盖当前数据',
    async (mutation) => {
      const id = await assistantRepo.add({ studentNo: 'AUDIT-1', name: '合成助理', identity: 'undergrad' })
      await configRepo.set('rules', { ...DEFAULT_RULES, weekEnd: 1 })
      const dutyId = await dutyScheduleRepo.add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: id })
      const revision = await getDataRevision()

      if (mutation === 'assistant.add') await assistantRepo.add({ studentNo: 'AUDIT-2', name: '新助理', identity: 'graduate' })
      if (mutation === 'assistant.update') await assistantRepo.update(id, { customMaxSections: 1 })
      if (mutation === 'assistant.remove') await assistantRepo.remove(id)
      if (mutation === 'rules') await configRepo.set('rules', { ...DEFAULT_RULES, weekEnd: 1, maxPerSlot: 1 })
      if (mutation === 'course') await courseRepo.replaceForAssistant(id, [])
      if (mutation === 'duty.remove') await dutyScheduleRepo.remove(dutyId)

      const beforeSave = await dutyScheduleRepo.all()
      await expect(saveFullCycle([{ weekNo: 1, rows: [] }], revision, { weekRange: [1, 1], mode: 'perWeek' }))
        .rejects.toBeInstanceOf(StaleDataError)
      expect(await dutyScheduleRepo.all()).toEqual(beforeSave)
    },
  )

  it('嵌套业务写入只在最外层提交一个版本，失败则一起回滚', async () => {
    const start = await getDataRevision()
    await withDataRevision(start, [db.assistant, db.course], async () => {
      const id = await assistantRepo.add({ studentNo: 'NESTED', name: '嵌套', identity: 'undergrad' })
      await assistantRepo.update(id, { timetableStatus: 'confirmed_empty' })
      await courseRepo.replaceForAssistant(id, [])
    })
    expect(await getDataRevision()).toBe(start + 1)

    await expect(withDataRevision(start + 1, [db.assistant], async () => {
      await assistantRepo.add({ studentNo: 'ROLLBACK', name: '回滚', identity: 'undergrad' })
      throw new Error('注入：外层失败')
    })).rejects.toThrow('外层失败')
    expect(await assistantRepo.findByStudentNo('ROLLBACK')).toBeUndefined()
    expect(await getDataRevision()).toBe(start + 1)
  })
})
