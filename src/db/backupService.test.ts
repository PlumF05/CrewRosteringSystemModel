/**
 * 备份与恢复测试（S5 第三片 / FE-19/20/21，2026-10-26）。
 * 覆盖：一致备份与摘要、篡改/未知版本/结构缺失拒绝、唯一键与引用校验、
 * 恢复成功（替换+撤销链重置+版本前进+恢复副本隔离）、恢复失败回滚原数据保持、
 * 空库（第二台机器）恢复一致、schema v4 升级无损。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { CrsmDatabase, db } from './database'
import { assistantRepo, courseRepo, dutyScheduleRepo, configRepo } from './repositories'
import { addManualAssignment } from './manualAdjustService'
import { getDataRevision } from './dataRevision'
import { BACKUP_FORMAT_VERSION, createBackup, restoreBackup, validateBackup, type BackupFile } from './backupService'
import { DEFAULT_RULES } from '../algorithms/types'
import { createNamedSnapshot } from './snapshotService'

beforeEach(async () => {
  await db.delete()
  await db.open()
})

async function seed() {
  await configRepo.set('rules', { ...DEFAULT_RULES, weekStart: 1, weekEnd: 2 })
  const a1 = await assistantRepo.add({ name: '示例学生A', studentNo: '1', identity: 'undergrad', phone: '13800000001' })
  const a2 = await assistantRepo.add({ name: '示例学生B', studentNo: '2', identity: 'undergrad' })
  await db.assistant.update(a1, { timetableStatus: 'confirmed_empty' })
  await db.assistant.update(a2, { timetableStatus: 'confirmed_empty' })
  await courseRepo.replaceForAssistant(a2, [
    { assistantId: a2, courseNo: '', courseName: '课', kind: 'theory', weekRanges: [[1, 2]], dayOfWeek: 3, sectionText: '第一节-第一节', sectionStart: 1, sectionEnd: 1 },
  ])
  await addManualAssignment({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: a1 }, await getDataRevision())
  await dutyScheduleRepo.add({ weekNo: 2, dayOfWeek: 2, timeSlot: 'c1', assistantId: a2 })
  return { a1, a2 }
}

// 独立生成格式 v1 的检错摘要，避免结构测试因 checksum 不匹配而假通过。
function encodeBackup(content: Record<string, unknown>, formatVersion = 1): string {
  const canonical = JSON.stringify({
    a: content.assistants, c: content.courses,
    d: content.dutySchedule, s: content.scheduleSnapshots,
    k: [...content.config as Array<{ key: string }>].sort((a, b) => a.key.localeCompare(b.key)),
  })
  let hash = 0x811c9dc5
  for (let i = 0; i < canonical.length; i++) hash = Math.imul(hash ^ canonical.charCodeAt(i), 0x01000193) >>> 0
  return JSON.stringify({
    formatVersion, exportedAt: '2026-10-28T00:00:00.000Z',
    includesPersonalInfo: false, dataRevision: 0, content, checksum: hash.toString(16),
  })
}

describe('备份（FE-19）', () => {
  it('合法 JSON 的错误根节点或记录结构必须返回校验错误，不能抛异常', () => {
    for (const value of [null, true, 123, 'text', [],
      { formatVersion: 1, content: { assistants: [null], courses: [], dutySchedule: [], scheduleSnapshots: [], config: [] } },
      { formatVersion: 1, content: { assistants: [], courses: [], dutySchedule: [], scheduleSnapshots: [], config: [null, {}] } },
    ]) {
      let result: ReturnType<typeof validateBackup> | undefined
      expect(() => { result = validateBackup(JSON.stringify(value)) }).not.toThrow()
      expect(result?.ok).toBe(false)
    }
  })

  it('摘要正确也不能接受重复主键、缺少主键、非法版本或损坏的记录', () => {
    const empty = { assistants: [], courses: [], dutySchedule: [], scheduleSnapshots: [], config: [] }
    expect(validateBackup(encodeBackup(empty)).ok).toBe(true)
    const a = { id: 1, studentNo: 'AUDIT-1', name: '合成助理', identity: 'undergrad', createdAt: 'x', updatedAt: 'x' }
    for (const assistants of [[{ ...a, id: undefined }], [a, { ...a, studentNo: 'AUDIT-2' }]]) {
      expect(validateBackup(encodeBackup({ ...empty, assistants })).ok).toBe(false)
    }
    for (const overrides of [{ customMaxSections: 0 }, { customMinSections: 4, customMaxSections: 2 }]) {
      expect(validateBackup(encodeBackup({ ...empty, assistants: [{ ...a, ...overrides }] })).ok).toBe(false)
    }
    for (const version of [0, -1, 1.5]) expect(validateBackup(encodeBackup(empty, version)).ok).toBe(false)
    expect(validateBackup(encodeBackup({ ...empty, assistants: [a], courses: [{ id: 1, assistantId: 1 }] })).ok).toBe(false)
    const config = [{ key: 'rules', value: { workSections: [null] } }]
    expect(validateBackup(encodeBackup({ ...empty, config })).ok).toBe(false)
  })

  it('只有姓名和学号也属于个人资料，导入摘要不得相信文件的 false 标记', async () => {
    await assistantRepo.add({ studentNo: 'AUDIT-PRIVATE', name: '合成姓名', identity: 'undergrad' })
    const exported = await createBackup()
    expect(exported.summary.includesPersonalInfo).toBe(true)
    const file = JSON.parse(exported.json)
    file.includesPersonalInfo = false
    expect(validateBackup(JSON.stringify(file)).summary?.includesPersonalInfo).toBe(true)
  })

  it('创建：内容完整、摘要可复验、个人资料标注、派生键不入备份', async () => {
    await seed()
    await db.config.put({ key: 'templates', value: { imports: [], exports: [] } })
    const b = await createBackup()
    const file = JSON.parse(b.json) as BackupFile
    expect(file.formatVersion).toBe(BACKUP_FORMAT_VERSION)
    expect(file.counts).toEqual({ assistants: 2, courses: 1, dutySchedule: 2, scheduleSnapshots: 0 })
    expect(file.includesPersonalInfo).toBe(true) // 有电话
    expect(file.content.config.some((e) => e.key === 'rules')).toBe(true)
    expect(file.content.config.some((e) => e.key === 'adjustJournal')).toBe(false) // 派生键排除
    expect(file.content.config.some((e) => e.key === 'templates')).toBe(false)
    expect(await db.config.get('templates')).toBeDefined()
    expect(validateBackup(b.json).ok).toBe(true)
    expect(b.filename).toMatch(/^crsm-backup-\d{8}-\d{4}\.json$/)
  })

  it('自查修复回归：结构不全的备份被拒绝且校验器不抛异常（此前缺 dutySchedule 会 TypeError）', () => {
    const partial = JSON.stringify({
      formatVersion: 1,
      exportedAt: '2026-10-26T00:00:00.000Z',
      includesPersonalInfo: false,
      counts: {},
      content: { assistants: [] }, // 缺 courses/dutySchedule/scheduleSnapshots/config
      checksum: 'x',
    })
    let v: ReturnType<typeof validateBackup> | null = null
    expect(() => (v = validateBackup(partial))).not.toThrow()
    expect(v!.ok).toBe(false)
    expect(v!.errors[0]).toContain('结构不完整')

    // 逐个字段缺失同样拒绝
    for (const drop of ['courses', 'dutySchedule', 'scheduleSnapshots', 'config'] as const) {
      const file = {
        formatVersion: 1,
        content: {
          assistants: [],
          courses: [],
          dutySchedule: [],
          scheduleSnapshots: [],
          config: [],
          [drop]: undefined,
        },
      }
      expect(validateBackup(JSON.stringify(file)).ok).toBe(false)
    }
  })

  it('校验拒绝：未知新版本 / 篡改内容 / 非 JSON / 重复学号 / 引用缺失', async () => {
    await seed()
    const b = await createBackup()
    const bumped = JSON.parse(b.json)
    bumped.formatVersion = BACKUP_FORMAT_VERSION + 1
    expect(validateBackup(JSON.stringify(bumped)).errors[0]).toContain('更新版本')

    const tampered = JSON.parse(b.json)
    tampered.content.assistants[0].name = '被篡改'
    expect(validateBackup(JSON.stringify(tampered)).errors[0]).toContain('摘要')

    expect(validateBackup('not json').ok).toBe(false)

    const dup = JSON.parse(b.json)
    dup.content.assistants.push({ ...dup.content.assistants[0], id: 99 })
    const vDup = validateBackup(JSON.stringify(dup))
    expect(vDup.errors.some((e) => e.includes('重复学号') || e.includes('摘要'))).toBe(true)

    const dangling = JSON.parse(b.json)
    dangling.content.courses.push({ assistantId: 999, courseNo: '', courseName: '孤儿', kind: 'theory', weekRanges: [[1, 2]], dayOfWeek: 1, sectionText: '第一节', sectionStart: 1, sectionEnd: 1 })
    expect(validateBackup(JSON.stringify(dangling)).errors.some((e) => e.includes('不存在'))).toBe(true)
  })
})

describe('恢复（FE-20）', () => {
  it('待定课程随完整备份恢复，且拒绝非法待定课程字段', async () => {
    const pendingTimeCourses = ['合成项目 [5001]']
    const id = await assistantRepo.add({ studentNo: 'PENDING-COURSE', name: '合成助理', identity: 'undergrad',
      timetableStatus: 'ready', pendingTimeCourses })
    const backup = await createBackup()
    const { content } = JSON.parse(backup.json) as BackupFile
    expect(validateBackup(backup.json).ok).toBe(true)
    for (const invalid of ['not-an-array', [null], ['  ']]) {
      const assistants = [{ ...content.assistants[0], pendingTimeCourses: invalid }]
      expect(validateBackup(encodeBackup({ ...content, assistants })).ok).toBe(false)
    }
    await db.assistant.clear()
    await restoreBackup(backup.json)
    expect(await assistantRepo.get(id)).toMatchObject({ timetableStatus: 'ready', pendingTimeCourses })
    expect(await db.course.count()).toBe(0)
  })

  it('本机时钟回拨也必须保留刚生成的恢复前副本，按创建顺序淘汰最旧副本', async () => {
    const backup = await createBackup()
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const oldIds: number[] = []
    for (let i = 0; i < 5; i++) {
      oldIds.push(await db.recovery_backup.add({ createdAt: future, reason: '回拨前的旧副本', payload: {} }))
    }
    const id = await assistantRepo.add({ studentNo: 'RECOVERY-CLOCK', name: '恢复前唯一助理', identity: 'undergrad' })
    const assistant = await assistantRepo.get(id)

    const restored = await restoreBackup(backup.json)

    expect(await db.assistant.count()).toBe(0)
    expect((await db.recovery_backup.get(restored.recoveryBackupId))?.payload).toMatchObject({ assistants: [assistant] })
    expect(await db.recovery_backup.count()).toBe(5)
    expect(await db.recovery_backup.get(oldIds[0])).toBeUndefined()
  })

  it('恢复旧备份时先核对完整摘要，再忽略已停用的模板设置', async () => {
    await createNamedSnapshot('尚未保存规则的快照')
    expect(validateBackup((await createBackup()).json).ok).toBe(true)
    await seed()
    await createNamedSnapshot('含历史人员的快照')
    const backup = await createBackup()
    const { content } = JSON.parse(backup.json) as BackupFile
    content.config.push({
      key: 'templates',
      value: { imports: [], exports: [], activeExportId: 'legacy-export' },
    })
    const legacy = encodeBackup({ ...content })
    expect(validateBackup(legacy).ok).toBe(true)
    expect(validateBackup(legacy.replace('legacy-export', 'changed-export')).errors).toEqual(
      expect.arrayContaining([expect.stringContaining('摘要')]),
    )
    const restored = await restoreBackup(legacy)
    expect(restored.recovered).toEqual({ assistants: 2, courses: 1, dutySchedule: 2, scheduleSnapshots: 2 })
    expect(await configRepo.get('rules')).toMatchObject({ weekStart: 1, weekEnd: 2 })
    expect(await db.config.get('templates')).toBeUndefined()
  })
  it('另一连接在恢复期间写入的记录必须留在当前库或恢复副本，不能两边都丢失', async () => {
    await seed()
    const backup = await createBackup()
    const other = new CrsmDatabase()
    await other.open()
    let pendingWrite: Promise<number> | undefined
    const addCopy = db.recovery_backup.add.bind(db.recovery_backup)
    const spy = vi.spyOn(db.recovery_backup, 'add').mockImplementationOnce((entry) => {
      pendingWrite = other.assistant.add({ studentNo: 'CONCURRENT', name: '并发写入', identity: 'undergrad', createdAt: 'x', updatedAt: 'x' })
      return addCopy(entry)
    })
    try {
      await restoreBackup(backup.json)
      await pendingWrite
      const current = await db.assistant.where('studentNo').equals('CONCURRENT').first()
      const copies = await db.recovery_backup.toArray()
      const preserved = copies.some((copy) => (copy.payload as { assistants: Array<{ studentNo: string }> })
        .assistants.some((a) => a.studentNo === 'CONCURRENT'))
      expect(Boolean(current) || preserved).toBe(true)
    } finally {
      spy.mockRestore()
      other.close()
    }
  })

  it('成功：数据替换、撤销链重置、版本前进、恢复副本隔离留存', async () => {
    const { a1 } = await seed()
    const revBefore = await getDataRevision()
    const b = await createBackup()

    // 恢复前制造一些"当前脏数据"（会被备份内容替换掉）
    await assistantRepo.add({ name: '临时新人', studentNo: '999', identity: 'undergrad' })

    const r = await restoreBackup(b.json)
    expect(r.recovered.assistants).toBe(2) // 临时新人被替换掉
    expect(await assistantRepo.count()).toBe(2)
    expect(await courseRepo.count()).toBe(1)
    const journal = await configRepo.get('adjustJournal')
    expect(journal).toEqual({ undo: [], redo: [] }) // 撤销链已重置
    expect(r.newRevision).toBeGreaterThan(revBefore)
    // 恢复副本独立留存（含恢复前的"临时新人"）
    const copies = await db.recovery_backup.toArray()
    expect(copies.length).toBe(1)
    const payload = copies[0].payload as { assistants: Array<{ name: string }> }
    expect(payload.assistants.some((a) => a.name === '临时新人')).toBe(true)
    void a1
  })

  it('失败回滚：替换中途抛错 → 原数据完整保持', async () => {
    await seed()
    const b = await createBackup()
    const countsBefore = {
      a: await db.assistant.count(),
      c: await db.course.count(),
    }
    const spy = vi.spyOn(db.duty_schedule, 'bulkAdd').mockRejectedValueOnce(new Error('注入：写入失败'))
    await expect(restoreBackup(b.json)).rejects.toThrow('注入')
    spy.mockRestore()
    // 原数据保持（assistant.clear 已回滚）
    expect(await db.assistant.count()).toBe(countsBefore.a)
    expect(await db.course.count()).toBe(countsBefore.c)
  })

  it('空库（第二台机器）恢复：数据与备份完全一致', async () => {
    await seed()
    const b = await createBackup()
    // 模拟全新机器：删库重开（同一页面内以新连接打开）
    const db2 = new CrsmDatabase()
    await db2.open()
    await db2.close()
    await db.delete()
    await db.open()
    const r = await restoreBackup(b.json)
    expect(r.recovered).toEqual({ assistants: 2, courses: 1, dutySchedule: 2, scheduleSnapshots: 0 })
    const rules = await configRepo.get('rules')
    expect(rules).toBeTruthy()
  })
})

describe('schema v4 升级（FE-21）', () => {
  it('v3 数据在 v4 打开后无损保留，recovery_backup 表可用', async () => {
    // 真正创建仅声明 v3 的旧库，而不是用两个 v4 连接重复打开。
    await db.delete()
    const legacy = new Dexie('crsm')
    legacy.version(3).stores({
      assistant: '++id, &studentNo, name, identity, className',
      course: '++id, assistantId, courseNo, courseName',
      duty_schedule: '++id, &[weekNo+dayOfWeek+timeSlot+assistantId], weekNo, dayOfWeek, timeSlot, assistantId, source',
      config: '&key', operation_log: '++id, operatedAt, action', schedule_snapshot: '++id, createdAt, label',
    })
    await legacy.open()
    await legacy.table('assistant').add({ id: 1, name: '旧库合成助理', studentNo: 'LEGACY', identity: 'undergrad', createdAt: 'x', updatedAt: 'x' })
    await legacy.table('duty_schedule').add({ weekNo: 1, dayOfWeek: 1, timeSlot: 'c1', assistantId: 1, status: 'normal', source: 'auto', createdAt: 'x', updatedAt: 'x' })
    legacy.close()
    const db2 = new CrsmDatabase()
    await db2.open()
    expect(db2.verno).toBe(4)
    expect((await db2.assistant.get(1))?.studentNo).toBe('LEGACY')
    expect(await db2.duty_schedule.count()).toBe(1)
    const id = await db2.recovery_backup.add({ createdAt: new Date().toISOString(), reason: 't', payload: {} })
    expect(await db2.recovery_backup.get(id)).toBeTruthy()
    await db2.close()
  })
})
