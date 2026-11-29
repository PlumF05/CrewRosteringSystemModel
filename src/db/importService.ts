/**
 * 课程表导入归档服务（SRS F05 导入侧，2026-09-13 修订）。
 *
 * 职责：把"解析出的学生 + 课程表"落到数据库，**两种情况的处理流程收口到同一出口**，
 * 从而保证结果一致、可重复导入（幂等）：
 *
 *   情况一「学号已存在」→ 更新该助理的姓名与身份类型（课程表能提供的字段），
 *                        电话 / QQ / 班级等课程表没有的信息一律保留；随后替换其课程表。
 *   情况二「学号不存在」→ 直接新建助理；随后替换其课程表。
 *
 * 为什么要独立成一层（而不是写在 .vue 里）：
 * 1. 分支逻辑是可被单测覆盖的业务规则（配合 fake-indexeddb 跑真实仓储路径）；
 * 2. 组件只保留"解析 → 调用 → 展示"，符合项目既有的分层纪律（UI 不直接编排数据库）；
 * 3. 将来若改为"增量导入"或加入冲突策略，只改这一处。
 *
 * 文件导入统一通过 importParsedTimetable 校验。课程网格与待定区同时更新。
 */
import { assistantRepo, courseRepo, operationLogRepo } from './repositories'
import { db } from './database'
import type { Course, Identity } from './schema'
import type { ParsedCourse, TimetableParseResult } from '../spreadsheets/courseParser'
import { deriveImportStatus, type TimetableStatusRecord } from '../algorithms/timetableStatus'
import { withDataRevision } from './dataRevision'

export interface ImportTimetableInput {
  studentName: string
  studentNo: string
  /** 身份无法从课表推导时，沿用已有档案，新建档案默认为本科生。 */
  identity?: Identity
  courses: ParsedCourse[]
  pendingTimeCourses?: string[]
}

export interface ImportTimetableResult {
  assistantId: number
  /** created = 本次新建了助理；updated = 助理已存在 */
  action: 'created' | 'updated'
  /** 更新分支下，姓名 / 身份类型是否真的发生了变化（用于结果报告） */
  nameChanged: boolean
  identityChanged: boolean
  identity: Identity
  /** 写入的课程条数 */
  courseCount: number
  pendingTimeCourseCount: number
  /** 本次导入推导出的课表状态（S1 四分类，已持久化到助理档案） */
  timetableStatus: TimetableStatusRecord
}

/** 单文件与批量导入共享的归属、有效课程与身份判定。 */
export async function importParsedTimetable(parsed: TimetableParseResult): Promise<ImportTimetableResult> {
  const { studentName, studentNo, courses, pendingTimeCourses, problems } = parsed
  if (!studentName || !studentNo) throw new Error('未识别到“学生：姓名(学号)”，无法自动归属')
  if (!courses.length && (!pendingTimeCourses.length || problems.length)) {
    throw new Error('未解析出任何课程，未修改原数据；请确认文件格式，确实无课可在助理管理中确认')
  }

  const taggedGraduate = pendingTimeCourses.some(text => /^[（(]研[）)]/.test(text))
  const taggedUndergrad = pendingTimeCourses.some(text => /^[（(]本[）)]/.test(text))
  const identity = courses.some(course => course.identity === 'graduate') || taggedGraduate
    ? 'graduate' : courses.length || taggedUndergrad ? 'undergrad' : undefined
  return importTimetableForStudent({ studentName, studentNo, identity, courses, pendingTimeCourses })
}

/** ParsedCourse → Course 落库模型：只写数据模型声明的字段，丢弃解析器的调试字段 sourceText */
function toCourseRow(assistantId: number, c: ParsedCourse): Omit<Course, 'id'> {
  return {
    assistantId,
    courseNo: c.courseNo,
    courseName: c.courseName,
    kind: c.kind,
    weekRanges: c.weekRanges.map(([s, e]) => [s, e] as [number, number]),
    dayOfWeek: c.dayOfWeek,
    sectionText: c.sectionText,
    sectionStart: c.sectionStart,
    sectionEnd: c.sectionEnd,
    location: c.location,
    note: c.note,
  }
}

/**
 * 归档一名学生的课程表（自动建档 / 更新 + 整体替换课程表）。
 * 两种情况共用同一个收口动作 replaceForAssistant，因此最终状态只取决于解析结果。
 *
 * S2（2026-10-26）原子性：建档/更新、课程整体替换、课表状态、操作日志与
 * dataRevision 递增全部包裹在**同一个读写事务**里（审计 §5.1：此前是四次独立写入，
 * 课程替换阶段失败会留下"助理已建/已改名但没有课表"的半更新状态）。
 * 事务内任何一步抛错 → 全部回滚。解析、哈希等耗时计算在调用方完成，位于事务外。
 */
export async function importTimetableForStudent(
  input: ImportTimetableInput,
): Promise<ImportTimetableResult> {
  const { studentName, studentNo, courses, pendingTimeCourses = [] } = input
  // 课表状态只依赖本次导入的数据。
  const timetableStatus = deriveImportStatus(courses, pendingTimeCourses.length > 0)

  const { result } = await withDataRevision(
    null,
    [db.assistant, db.course, db.operation_log],
    async () => {
      const existing = await assistantRepo.findByStudentNo(studentNo)
      const identity = input.identity ?? existing?.identity ?? 'undergrad'

      let assistantId: number
      let action: ImportTimetableResult['action']
      let nameChanged = false
      let identityChanged = false

      if (existing) {
        nameChanged = existing.name !== studentName
        identityChanged = existing.identity !== identity
        if (nameChanged || identityChanged) {
          await assistantRepo.update(existing.id!, { name: studentName, identity })
          await operationLogRepo.add('assistant.update', {
            studentNo,
            name: studentName,
            via: 'course-import',
            changed: { name: nameChanged, identity: identityChanged },
          })
        }
        assistantId = existing.id!
        action = 'updated'
      } else {
        assistantId = await assistantRepo.add({ name: studentName, studentNo, identity })
        await operationLogRepo.add('assistant.add', { studentNo, name: studentName, via: 'course-import' })
        action = 'created'
      }

      await courseRepo.replaceForAssistant(
        assistantId,
        courses.map((c) => toCourseRow(assistantId, c)),
      )
      await assistantRepo.update(assistantId, {
        timetableStatus,
        pendingTimeCourses: pendingTimeCourses.length ? pendingTimeCourses : undefined,
      })
      await operationLogRepo.add('course.import', {
        studentNo,
        studentName,
        count: courses.length,
        pendingTimeCourseCount: pendingTimeCourses.length,
        assistantAction: action,
        timetableStatus,
      })

      return {
        assistantId, action, nameChanged, identityChanged, identity,
        courseCount: courses.length, pendingTimeCourseCount: pendingTimeCourses.length, timetableStatus,
      }
    },
  )
  return result
}
