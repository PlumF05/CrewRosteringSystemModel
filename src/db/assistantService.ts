/** 助理页面操作：记录、关联数据、日志和业务版本在同一事务提交；导入沿用自己的归档事务。 */
import { assistantRepo, courseRepo, operationLogRepo } from './repositories'
import { db } from './database'
import { withDataRevision } from './dataRevision'
import type { Assistant } from './schema'
import { timetableStatusOf } from '../algorithms/timetableStatus'

type AssistantInput = Omit<Assistant, 'id' | 'createdAt' | 'updatedAt'>

export async function createAssistant(input: AssistantInput): Promise<number> {
  const { result } = await withDataRevision(null, [db.assistant, db.operation_log], async () => {
    const id = await assistantRepo.add(input)
    await operationLogRepo.add('assistant.add', { studentNo: input.studentNo, name: input.name })
    return id
  })
  return result
}

export async function updateAssistant(id: number, input: AssistantInput): Promise<void> {
  await withDataRevision(null, [db.assistant, db.operation_log], async () => {
    await assistantRepo.update(id, input)
    await operationLogRepo.add('assistant.update', { studentNo: input.studentNo, name: input.name })
  })
}

export async function removeAssistant(id: number): Promise<void> {
  await withDataRevision(null, [db.assistant, db.course, db.duty_schedule, db.operation_log], async () => {
    const row = await assistantRepo.get(id)
    if (!row) throw new Error('助理记录不存在（可能已被其他窗口删除），请刷新后重试')
    await assistantRepo.remove(id)
    await operationLogRepo.add('assistant.remove', { studentNo: row.studentNo, name: row.name })
  })
}

export async function confirmAssistantTimetableStatus(id: number, target: 'confirmed_empty' | 'ready'): Promise<void> {
  await withDataRevision(null, [db.assistant, db.course, db.operation_log], async () => {
    const row = await assistantRepo.get(id)
    if (!row) throw new Error('助理记录不存在（可能已被其他窗口删除），请刷新后重试')
    const courses = await courseRepo.listByAssistant(id)
    const from = timetableStatusOf(row, courses.length > 0)
    const expected = target === 'confirmed_empty' ? 'missing' : 'needs_review'
    if (from !== expected) throw new Error('课表状态已变化，请刷新后重试')
    await assistantRepo.update(id, { timetableStatus: target })
    await operationLogRepo.add('assistant.timetableStatus', { studentNo: row.studentNo, name: row.name, from, to: target })
  })
}
