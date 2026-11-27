/**
 * 仓储层（Repository Pattern）。
 *
 * 职责边界：UI / 算法层只 import 这里暴露的 repo，永远不直接操作 Dexie 表。
 * 好处（软件工程：关注点分离 / 依赖倒置）：
 * 1. 业务语义（如"学号不能重复"）收敛在一处；
 * 2. 将来更换存储方案（如阶段三接后端 API）只改这一层；
 * 3. 单元测试可以针对 repo 独立进行。
 */
import { db } from './database'
import { withDataRevision } from './dataRevision'
import { assertAssistantOverridesValid } from '../algorithms/types'
import type {
  Assistant,
  ConfigEntry,
  Course,
  DutySchedule,
  DutySource,
  DutyStatus,
  OperationLog,
  ScheduleSnapshot,
} from './schema'

export class DuplicateStudentNoError extends Error {
  constructor(public studentNo: string) {
    super(`学号已存在：${studentNo}`)
    this.name = 'DuplicateStudentNoError'
  }
}

export class DuplicateDutyError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = 'DuplicateDutyError'
  }
}

export const now = (): string => new Date().toISOString()

type NewAssistant = Omit<Assistant, 'id' | 'createdAt' | 'updatedAt'>

function assertAssistantValid(a: Pick<Assistant, 'name' | 'studentNo' | 'customMinSections' | 'customMaxSections'>, id = 0): void {
  if (typeof a.name !== 'string' || !a.name.trim()) throw new Error('姓名不能为空')
  if (typeof a.studentNo !== 'string' || !a.studentNo.trim()) throw new Error('学号不能为空')
  assertAssistantOverridesValid([{ id, name: a.name, minSections: a.customMinSections, maxSections: a.customMaxSections }])
}

export const assistantRepo = {
  /** 新增助理；学号重复抛 DuplicateStudentNoError（唯一索引兜底 + 主动查重给友好错误） */
  async add(a: NewAssistant): Promise<number> {
    assertAssistantValid(a)
    const { result } = await withDataRevision(null, [db.assistant], async () => {
      const dup = await db.assistant.where('studentNo').equals(a.studentNo).count()
      if (dup > 0) throw new DuplicateStudentNoError(a.studentNo)
      const ts = now()
      return db.assistant.add({ ...a, createdAt: ts, updatedAt: ts })
    })
    return result
  },

  async update(id: number, patch: Partial<NewAssistant>): Promise<number> {
    const { result } = await withDataRevision(null, [db.assistant], async () => {
      const rec = await db.assistant.get(id)
      if (!rec) throw new Error('助理记录不存在（可能已被其他窗口删除），请刷新后重试')
      if (patch.studentNo !== undefined) {
        const clash = await db.assistant
          .where('studentNo')
          .equals(patch.studentNo)
          .filter((x) => x.id !== id)
          .count()
        if (clash > 0) throw new DuplicateStudentNoError(patch.studentNo)
      }
      // 读取-合并-写回：patch 中值为 undefined 的可选字段必须真正删除，
      // 否则关闭个性化节数后，旧覆盖值仍会参与排班。
      const next = { ...rec } as Record<string, unknown>
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k]
        else next[k] = v
      }
      next.updatedAt = now()
      assertAssistantValid(next as unknown as Assistant, id)
      await db.assistant.put(next as unknown as Assistant)
      return id
    })
    return result
  },

  async remove(id: number): Promise<void> {
    await withDataRevision(null, [db.assistant, db.course, db.duty_schedule], async () => {
      // 级联清理（2026-09-13 补齐）：助理删除后，其课程表与排班记录都失去归属，
      // 一并删除。此前只清理了 course，留下引用已删除助理的"孤儿排班"，
      // 会在排班表与导出文件中显示为 "#id" 而非姓名，破坏数据完整性。
      await db.course.where('assistantId').equals(id).delete()
      await db.duty_schedule.where('assistantId').equals(id).delete()
      await db.assistant.delete(id)
    })
  },

  get(id: number): Promise<Assistant | undefined> {
    return db.assistant.get(id)
  },

  /** 按学号精确查找（表单异步查重用） */
  findByStudentNo(studentNo: string): Promise<Assistant | undefined> {
    return db.assistant.where('studentNo').equals(studentNo).first()
  },

  list(): Promise<Assistant[]> {
    return db.assistant.orderBy('name').toArray()
  },

  count(): Promise<number> {
    return db.assistant.count()
  },
}

type NewCourse = Omit<Course, 'id'>

export const courseRepo = {
  /** 整体替换某助理的课程表（导入语义：一个文件 = 该生课程的最终状态） */
  async replaceForAssistant(assistantId: number, courses: NewCourse[]): Promise<number> {
    const { result } = await withDataRevision(null, [db.course], async () => {
      await db.course.where('assistantId').equals(assistantId).delete()
      return db.course.bulkAdd(courses.map((c) => ({ ...c, assistantId })))
    })
    return result
  },

  listByAssistant(assistantId: number): Promise<Course[]> {
    return db.course.where('assistantId').equals(assistantId).toArray()
  },

  all(): Promise<Course[]> {
    return db.course.toArray()
  },

  count(): Promise<number> {
    return db.course.count()
  },
}

type NewDuty = Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'source'> & {
  status?: DutyStatus
  source?: DutySource
}

export const dutyScheduleRepo = {
  /** 新增排班。同一 (周, 天, 时段, 助理) 重复将抛 DuplicateDutyError（复合唯一索引兜底） */
  async add(d: NewDuty): Promise<number> {
    const ts = now()
    try {
      const { result } = await withDataRevision(null, [db.duty_schedule], () => db.duty_schedule.add({
        status: 'normal',
        source: 'auto',
        ...d,
        createdAt: ts,
        updatedAt: ts,
      } as DutySchedule))
      return result
    } catch (e) {
      throw toDutyError(e, d)
    }
  },

  async update(id: number, patch: Partial<DutySchedule>): Promise<number> {
    const { result } = await withDataRevision(null, [db.duty_schedule], () =>
      db.duty_schedule.update(id, { ...patch, updatedAt: now() }))
    return result
  },

  async remove(id: number): Promise<void> {
    await withDataRevision(null, [db.duty_schedule], () => db.duty_schedule.delete(id))
  },

  /** 批量删除（2026-09-13 增补：供"导入课程表后清除冲突排班"使用） */
  async removeMany(ids: number[]): Promise<void> {
    if (ids.length === 0) return
    await withDataRevision(null, [db.duty_schedule], () => db.duty_schedule.bulkDelete(ids))
  },

  /** 某周完整排班（周视图渲染的数据源） */
  listByWeek(weekNo: number): Promise<DutySchedule[]> {
    return db.duty_schedule.where('weekNo').equals(weekNo).toArray()
  },

  all(): Promise<DutySchedule[]> {
    return db.duty_schedule.toArray()
  },

  /** 手动调整记录（重新排班时需要保留的部分，F08） */
  listManual(): Promise<DutySchedule[]> {
    return db.duty_schedule.where('source').equals('manual').toArray()
  },

  /** 清空某周排班（全量重排前调用） */
  async clearWeek(weekNo: number): Promise<void> {
    await withDataRevision(null, [db.duty_schedule], () =>
      db.duty_schedule.where('weekNo').equals(weekNo).delete())
  },

  // 整周替换 replaceWeek 已于 2026-10-26 自查时删除：它是审计 §5.2
  // "逐周原子 ≠ 全周期原子"缺陷的来源，且生产代码零引用——全周期保存统一走
  // scheduleService.saveFullCycle（单事务 + 版本 CAS + 锁定携带），保留此方法
  // 只会诱导未来调用方重新引入部分更新风险。
}

export const scheduleSnapshotRepo = {
  /** 保存快照：对传入数组做深拷贝，保证后续对原数据的修改不影响快照（撤销栈正确性关键） */
  async save(label: string, data: DutySchedule[]): Promise<number> {
    const copy: DutySchedule[] = structuredClone(data)
    return db.schedule_snapshot.add({ label, data: copy, createdAt: now() })
  },

  count(): Promise<number> {
    return db.schedule_snapshot.count()
  },

  latest(): Promise<ScheduleSnapshot | undefined> {
    return db.schedule_snapshot.orderBy('id').last()
  },

  get(id: number): Promise<ScheduleSnapshot | undefined> {
    return db.schedule_snapshot.get(id)
  },
}

export const configRepo = {
  async get<T>(key: string): Promise<T | undefined> {
    const entry: ConfigEntry | undefined = await db.config.get(key)
    return entry?.value as T | undefined
  },
  async set(key: string, value: unknown): Promise<void> {
    if (key === 'rules') {
      await withDataRevision(null, [db.config], async () => {
        await db.config.put({ key, value })
      })
    } else {
      await db.config.put({ key, value })
    }
  },
}

export const operationLogRepo = {
  add(action: string, detail?: unknown): Promise<number> {
    return db.operation_log.add({ operatedAt: now(), action, detail })
  },
  /** 最近 n 条（新在前），仪表盘与追溯用 */
  async recent(n: number): Promise<OperationLog[]> {
    const coll = db.operation_log.orderBy('id').reverse()
    return coll.limit(n).toArray()
  },
}

function toDutyError(e: unknown, d: NewDuty): Error {
  if (e instanceof Error && e.name === 'ConstraintError') {
    return new DuplicateDutyError(
      `重复排班：第${d.weekNo}周 星期${d.dayOfWeek} 时段${d.timeSlot} 助理#${d.assistantId}`,
    )
  }
  return e as Error
}
