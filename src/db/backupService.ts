/**
 * 备份与恢复服务（S5 第三片 / F05 / FE-19/20，2026-10-26，计划 §9）。
 *
 * 备份文件（.crsm-backup.json）：
 * - 版本化结构：助理/课程/当前排班/命名快照/排班规则 + 格式元信息与**内容摘要**
 *  （FNV——只用于检错，不承诺加密或来源证明）；
 * - 导出在**跨表只读事务**取得一致快照，事务完成后才序列化与计算摘要；
 * - 完整备份含个人资料（姓名/学号/电话/QQ/班级）——界面明确标注；
 *   不包含原始 xlsx 文件（程序本就不长期保存原文件）。
 *
 * 恢复（受控四步）：
 *   解析与校验（未知版本拒绝/摘要比对/唯一键与引用检查）→ 展示范围与数量（UI）→
 *   单写事务保存 recovery_backup 副本、替换业务数据、重置撤销链并推进业务版本。
 * 失败：整个事务回滚，原数据保持；成功恢复的副本独立留存。
 * 红线：备份是纯数据 JSON——**不执行**其中任何代码（不 eval、不 new Function）。
 */
import { db } from './database'
import { operationLogRepo, now } from './repositories'
import { getDataRevision, withDataRevision } from './dataRevision'
import type { Assistant, Course, DutySchedule, ScheduleSnapshot } from './schema'
import { normalizeRules, validateAssistantOverrides, validateRules } from '../algorithms/types'

export const BACKUP_FORMAT_VERSION = 1

export interface BackupContent {
  assistants: Assistant[]
  courses: Course[]
  dutySchedule: DutySchedule[]
  scheduleSnapshots: ScheduleSnapshot[]
  config: Array<{ key: string; value: unknown }>
}

export interface BackupFile {
  formatVersion: number
  exportedAt: string
  /** 完整备份含个人资料（姓名/学号/电话/QQ/班级）——展示层必须标注 */
  includesPersonalInfo: boolean
  dataRevision: number
  counts: { assistants: number; courses: number; dutySchedule: number; scheduleSnapshots: number }
  content: BackupContent
  /** 内容摘要（canonical JSON 的 FNV-1a）——检错用 */
  checksum: string
}

/** 派生配置和已停用的模板设置不随业务备份导出或恢复。 */
const EXCLUDED_CONFIG_KEYS = ['adjustJournal', 'dataRevision', 'scheduleWriteRevision', 'templates']

function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16)
}

/** 摘要只覆盖业务内容（元信息如 exportedAt 不参与——同内容不同时间导出摘要一致） */
function contentChecksum(c: BackupContent): string {
  const canonical = JSON.stringify({
    a: c.assistants,
    c: c.courses,
    d: c.dutySchedule,
    s: c.scheduleSnapshots,
    k: [...c.config].sort((x, y) => x.key.localeCompare(y.key)),
  })
  return fnv1a(canonical)
}

function containsPersonalInfo(c: BackupContent): boolean {
  return c.assistants.length > 0 || c.scheduleSnapshots.some((s) => (s.meta?.assistants.length ?? 0) > 0)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const positiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const text = (v: unknown): v is string => typeof v === 'string'
const optionalText = (v: unknown): boolean => v === undefined || text(v)
const optionalCount = (v: unknown): boolean => v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0)
const day = (v: unknown): boolean => positiveInt(v) && v <= 7
const optionalBoolean = (v: unknown): boolean => v === undefined || typeof v === 'boolean'

function validAssistant(v: Record<string, unknown>): boolean {
  return text(v.studentNo) && v.studentNo.trim().length > 0 && text(v.name) && v.name.trim().length > 0 &&
    ['undergrad', 'graduate'].includes(v.identity as string) && text(v.createdAt) && text(v.updatedAt) &&
    ['phone', 'qq', 'className'].every((k) => optionalText(v[k])) &&
    optionalCount(v.customMinSections) && optionalCount(v.customMaxSections) &&
    validateAssistantOverrides([{ id: v.id as number, name: v.name,
      minSections: v.customMinSections as number | undefined, maxSections: v.customMaxSections as number | undefined }]).length === 0 &&
    (v.timetableStatus === undefined || ['ready', 'confirmed_empty', 'needs_review'].includes(v.timetableStatus as string)) &&
    (v.pendingTimeCourses === undefined ||
      (Array.isArray(v.pendingTimeCourses) && v.pendingTimeCourses.every(entry => text(entry) && entry.trim().length > 0)))
}

function validCourse(v: Record<string, unknown>): boolean {
  return positiveInt(v.assistantId) && text(v.courseNo) && text(v.courseName) && day(v.dayOfWeek) &&
    text(v.sectionText) && [v.sectionStart, v.sectionEnd].every((n) => n === null || positiveInt(n)) &&
    Array.isArray(v.weekRanges) && v.weekRanges.every((r) => Array.isArray(r) && r.length === 2 &&
      positiveInt(r[0]) && positiveInt(r[1]) && r[0] <= r[1]) &&
    (v.kind === undefined || ['theory', 'experiment'].includes(v.kind as string)) &&
    ['location', 'teacher', 'note'].every((k) => optionalText(v[k]))
}

function validDuty(v: Record<string, unknown>): boolean {
  return positiveInt(v.weekNo) && day(v.dayOfWeek) && text(v.timeSlot) && v.timeSlot.length > 0 &&
    positiveInt(v.assistantId) && ['normal', 'conflict'].includes(v.status as string) &&
    ['auto', 'manual'].includes(v.source as string) && text(v.createdAt) && text(v.updatedAt) &&
    optionalBoolean(v.locked) && optionalText(v.continuityExceptionReason)
}

function validSnapshot(v: Record<string, unknown>): boolean {
  return text(v.label) && text(v.createdAt) && Array.isArray(v.data) &&
    v.data.every((r) => isRecord(r) && validDuty(r) && (r.id === undefined || positiveInt(r.id))) &&
    (v.meta === undefined || (isRecord(v.meta) && positiveInt(v.meta.formatVersion) && validRules(v.meta.rules) &&
      Array.isArray(v.meta.assistants) && v.meta.assistants.every((a) => isRecord(a) && positiveInt(a.id) && text(a.name))))
}

function validRules(value: unknown): boolean {
  if (value === null) return true // 尚未保存配置的快照使用默认规则。
  if (!isRecord(value)) return false
  try { return validateRules(normalizeRules(value)).length === 0 } catch { return false }
}

export interface BackupExport {
  json: string
  filename: string
  summary: { counts: BackupFile['counts']; includesPersonalInfo: boolean }
}

/** 创建备份：跨表只读事务取一致快照 → 事务外序列化与摘要 */
export async function createBackup(): Promise<BackupExport> {
  const snap = await db.transaction(
    'r',
    [db.assistant, db.course, db.duty_schedule, db.schedule_snapshot, db.config],
    async () =>
      Promise.all([
        db.assistant.toArray(),
        db.course.toArray(),
        db.duty_schedule.toArray(),
        db.schedule_snapshot.toArray(),
        db.config.toArray(),
      ]),
  )
  const [assistants, courses, dutySchedule, scheduleSnapshots, configAll] = snap
  // 派生数据（撤销链/版本计数）不进入备份内容——恢复侧统一重置/前进
  const content: BackupContent = {
    assistants,
    courses,
    dutySchedule,
    scheduleSnapshots,
    config: configAll.filter((e) => !EXCLUDED_CONFIG_KEYS.includes(e.key)),
  }
  const file: BackupFile = {
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: now(),
    includesPersonalInfo: containsPersonalInfo(content),
    dataRevision: Number(configAll.find((e) => e.key === 'dataRevision')?.value ?? 0),
    counts: {
      assistants: assistants.length,
      courses: courses.length,
      dutySchedule: dutySchedule.length,
      scheduleSnapshots: scheduleSnapshots.length,
    },
    content,
    checksum: contentChecksum(content),
  }
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
  return {
    json: JSON.stringify(file, null, 1),
    filename: `crsm-backup-${stamp}.json`,
    summary: { counts: file.counts, includesPersonalInfo: file.includesPersonalInfo },
  }
}

export interface BackupValidation {
  ok: boolean
  errors: string[]
  /** 校验通过时的摘要信息（供界面确认） */
  summary?: { counts: BackupFile['counts']; exportedAt: string; includesPersonalInfo: boolean }
}

/** 完整校验：结构/版本/摘要/唯一键/引用。任何一项不过即拒绝恢复。 */
export function validateBackup(json: string): BackupValidation {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { ok: false, errors: ['不是有效的 JSON 文件'] }
  }
  if (!isRecord(parsed)) return { ok: false, errors: ['备份根节点必须是对象'] }
  const file = parsed as unknown as BackupFile
  const errors: string[] = []
  if (!positiveInt(file.formatVersion)) errors.push('格式版本必须是正整数')
  else if (file.formatVersion > BACKUP_FORMAT_VERSION)
    errors.push(`备份来自更新版本的程序（v${file.formatVersion} > 本程序支持 v${BACKUP_FORMAT_VERSION}），请先升级程序再导入`)
  // 结构完整性：五个内容字段必须齐全且为数组——缺任一项时后续 .map 会抛异常，
  // 必须在这里拦截而不是让校验器崩溃（自查修复 2026-10-26：此前只检查了 assistants）
  if (
    !file.content ||
    !Array.isArray(file.content.assistants) ||
    !Array.isArray(file.content.courses) ||
    !Array.isArray(file.content.dutySchedule) ||
    !Array.isArray(file.content.scheduleSnapshots) ||
    !Array.isArray(file.content.config)
  ) {
    errors.push('备份结构不完整（缺少助理/课程/排班/快照/配置数据之一）')
  }
  if (errors.length > 0) return { ok: false, errors }

  const c = file.content
  const tables = [
    ['助理', c.assistants, validAssistant], ['课程', c.courses, validCourse],
    ['排班', c.dutySchedule, validDuty], ['快照', c.scheduleSnapshots, validSnapshot],
  ] as const
  for (const [label, rows, valid] of tables) {
    if (rows.some((r) => !isRecord(r) || !positiveInt(r.id) || !valid(r))) errors.push(`${label}记录结构或主键不合法`)
    const ids = rows.filter(isRecord).map((r) => r.id)
    if (new Set(ids).size !== ids.length) errors.push(`${label}存在重复主键`)
  }
  if (c.config.some((e) => !isRecord(e) || !text(e.key) || !e.key.trim() || !Object.prototype.hasOwnProperty.call(e, 'value'))) {
    errors.push('配置记录结构不合法')
  } else if (new Set(c.config.map((e) => e.key)).size !== c.config.length) errors.push('存在重复配置键')
  for (const entry of c.config.filter(isRecord)) {
    if (entry.key === 'rules' && !validRules(entry.value)) errors.push('排班规则配置不合法')
  }
  const assistantIds = new Set(c.assistants.filter(isRecord).map((a) => a.id))
  if (c.courses.some((x) => isRecord(x) && !assistantIds.has(x.assistantId))) errors.push('存在课程引用了不存在的助理')
  if (c.dutySchedule.some((x) => isRecord(x) && !assistantIds.has(x.assistantId))) errors.push('存在排班引用了不存在的助理')
  if (errors.length > 0) return { ok: false, errors }
  // v1 旧备份的摘要包含模板设置，校验时使用完整原始内容。
  if (file.checksum !== contentChecksum(c)) errors.push('内容摘要不一致——文件可能已损坏或被篡改')
  // 唯一键
  const nos = c.assistants.map((a) => a.studentNo)
  if (new Set(nos).size !== nos.length) errors.push('存在重复学号')
  const dutyKeys = c.dutySchedule.map((r) => `${r.weekNo}|${r.dayOfWeek}|${r.timeSlot}|${r.assistantId}`)
  if (new Set(dutyKeys).size !== dutyKeys.length) errors.push('存在重复排班（同周同时段同人）')
  // 引用完整性
  const ids = new Set(c.assistants.map((a) => a.id))
  if (c.courses.some((x) => !ids.has(x.assistantId))) errors.push('存在课程引用了不存在的助理')
  if (c.dutySchedule.some((x) => !ids.has(x.assistantId))) errors.push('存在排班引用了不存在的助理')
  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    errors: [],
    summary: {
      counts: {
        assistants: c.assistants.length,
        courses: c.courses.length,
        dutySchedule: c.dutySchedule.length,
        scheduleSnapshots: c.scheduleSnapshots.length,
      },
      exportedAt: file.exportedAt,
      includesPersonalInfo: containsPersonalInfo(c),
    },
  }
}

export interface RestoreResult {
  recovered: { assistants: number; courses: number; dutySchedule: number; scheduleSnapshots: number }
  recoveryBackupId: number
  newRevision: number
}

/**
 * 受控恢复。前提：调用方已用 validateBackup 校验并向用户展示过范围与数量。
 * 保存恢复副本、替换、计数校验、重置撤销链和推进版本均在同一写事务内。
 * 其他连接的写入不会落入“副本已读、业务表尚未清空”的窗口。
 */
export async function restoreBackup(json: string): Promise<RestoreResult> {
  const v = validateBackup(json)
  if (!v.ok) throw new Error(`备份校验未通过：${v.errors.join('；')}`)
  const file = JSON.parse(json) as BackupFile
  const c = file.content

  const { revision, result } = await withDataRevision(
    null,
    [db.assistant, db.course, db.duty_schedule, db.schedule_snapshot, db.config, db.operation_log, db.recovery_backup],
    async () => {
      const currentRevision = await getDataRevision()
      const [curAssistants, curCourses, curDuty, curSnaps, curConfig] = await Promise.all([
        db.assistant.toArray(),
        db.course.toArray(),
        db.duty_schedule.toArray(),
        db.schedule_snapshot.toArray(),
        db.config.toArray(),
      ])
      const recoveryBackupId = await db.recovery_backup.add({
        createdAt: now(),
        reason: '恢复备份前的当前数据副本',
        payload: {
          assistants: curAssistants,
          courses: curCourses,
          dutySchedule: curDuty,
          scheduleSnapshots: curSnaps,
          config: curConfig,
        },
      })
      // 自增主键按实际写入顺序淘汰；系统时钟回拨时不能把刚创建的安全副本当作“最旧”。
      const copyIds = await db.recovery_backup.toCollection().primaryKeys()
      if (copyIds.length > 5) {
        await db.recovery_backup.bulkDelete(copyIds.slice(0, copyIds.length - 5))
      }
      await db.assistant.clear()
      await db.course.clear()
      await db.duty_schedule.clear()
      await db.schedule_snapshot.clear()
      await db.assistant.bulkAdd(c.assistants)
      await db.course.bulkAdd(c.courses)
      await db.duty_schedule.bulkAdd(c.dutySchedule)
      await db.schedule_snapshot.bulkAdd(c.scheduleSnapshots)
      // 用备份中的业务配置替换当前配置，再重建派生键。
      for (const key of await db.config.toCollection().primaryKeys()) {
        await db.config.delete(key as string)
      }
      for (const e of c.config.filter((e) => !EXCLUDED_CONFIG_KEYS.includes(e.key))) {
        await db.config.put({ key: e.key, value: e.value })
      }
      await db.config.put({ key: 'adjustJournal', value: { undo: [], redo: [] } }) // 撤销链不适用于恢复后的数据
      await db.config.put({ key: 'scheduleWriteRevision', value: currentRevision + 1 })
      await operationLogRepo.add('backup.restore', {
        exportedAt: file.exportedAt,
        counts: v.summary?.counts,
        recoveryBackupId,
      })
      const after = {
        assistants: await db.assistant.count(),
        courses: await db.course.count(),
        dutySchedule: await db.duty_schedule.count(),
        scheduleSnapshots: await db.schedule_snapshot.count(),
      }
      if (after.assistants !== c.assistants.length || after.courses !== c.courses.length ||
        after.dutySchedule !== c.dutySchedule.length || after.scheduleSnapshots !== c.scheduleSnapshots.length) {
        throw new Error('恢复校验失败：记录数与备份不一致，已回滚')
      }
      return { recovered: after, recoveryBackupId }
    },
  )

  return { ...result, newRevision: revision }
}
