/**
 * 当前数据表类型定义；早期选型及字段演进见 docs/adr/ADR-002.md。
 *
 * 约定：
 * - id 均为 IndexedDB 自增主键（Dexie 的 ++id），新增时由调用方省略；
 * - 时间字段统一用 ISO 8601 字符串（便于 JSON 序列化到快照与导出）；
 * - 结构化字段（如 weekRanges）直接存数组——IndexedDB 原生支持结构化克隆，
 *   不需要像 localStorage 那样手工 JSON 序列化。
 */

/** 助理身份类型（字符串字面量联合类型 ≈ 枚举） */
export type Identity = 'undergrad' | 'graduate'

/** 排班来源：auto = 算法生成；manual = 手动调整。重排是否保持由 locked 决定。 */
export type DutySource = 'auto' | 'manual'

/** 兼容存储状态。当前手调不自动改标 conflict，实际冲突由独立评价器实时复算。 */
export type DutyStatus = 'normal' | 'conflict'

/** 助理信息表（ADR-002 5.2 assistant） */
export interface Assistant {
  id?: number
  /** 学号，全表唯一（Dexie 唯一索引 &studentNo 兜底 + 仓储层友好报错） */
  studentNo: string
  name: string
  identity: Identity
  phone?: string
  qq?: string
  className?: string
  /**
   * 个性化值班节数下限（2026-09-13 增补）。缺省（undefined）= 跟随全局规则
   * 的 minSectionsPerAssistant。非索引字段，无需数据库版本升级。
   */
  customMinSections?: number
  /** 个性化值班节数上限；缺省（undefined）= 跟随全局规则的 maxSectionsPerAssistant */
  customMaxSections?: number
  /**
   * 课表提交状态（S1，2026-10-26，见 algorithms/timetableStatus.ts 的四分类语义）。
   * 缺省（undefined）= 从未导入（运行时按"有课程记录→ready"保守回填）。
   * 非索引字段，无需数据库版本升级。
   */
  timetableStatus?: 'ready' | 'confirmed_empty' | 'needs_review'
  /** 学院课表待定区内的课程原文。没有排定具体时段，单独展示。 */
  pendingTimeCourses?: string[]
  createdAt: string
  updatedAt: string
}

/** 课程类别：理论课（样例标记（本）/（研））与实验课（标记（实））；排班占用可分别过滤 */
export type CourseKind = 'theory' | 'experiment'

/** 课程表（ADR-002 5.2 course，2026-09-11 修订：节次支持非数字标签 + 课程类别）。课程是"排班的障碍物"：占用的时间即不可值班时间 */
export interface Course {
  id?: number
  assistantId: number
  /** 课程编号，如 10125121047；实验课为批次号如 20261-07741（同编号可因不同班次重复出现） */
  courseNo: string
  courseName: string
  /** theory=理论课（（本）/（研）），experiment=实验课（（实））；读取侧对旧数据回退：note 存在视为 experiment */
  kind?: CourseKind
  /** 生效周次区间列表，如 [[1,4],[6,17]] 表示第 1~4 周和第 6~17 周有课 */
  weekRanges: [number, number][]
  /** 1 = 周一 … 7 = 周日（约定 1 起始，避免 JS Date 的 0 起始星期歧义） */
  dayOfWeek: number
  /** 节次原文（如 "第三节-中课2"），始终保留用于展示 */
  sectionText: string
  /** 数字节次起止；含非数字标签（中课/晚课）时为 null */
  sectionStart: number | null
  sectionEnd: number | null
  location?: string
  teacher?: string
  /** 补充说明，如实验课的实验项目与批次 */
  note?: string
}

/** 排班记录（ADR-002 5.2 duty_schedule）。一条 = 某周某天某时段安排了一名助理 */
export interface DutySchedule {
  id?: number
  weekNo: number
  dayOfWeek: number
  /** 时段标识（单节化后为 c{节号}，如 c3）。具体时段定义存 config 表 */
  timeSlot: string
  assistantId: number
  status: DutyStatus
  source: DutySource
  /**
   * 锁定（S3，2026-10-26，FE-08/09）：要求重排时保持此安排不变。
   * **与 source 分离**（GLOSSARY）：手动来源 ≠ 锁定——新手调默认锁定，
   * 可显式解锁；auto 项也可锁定。重排时锁定项带 weekNo 进入 keep。
   * 非索引字段，无需数据库版本升级。
   */
  locked?: boolean
  /**
   * 可选短段说明：手调可不填原因并保存；已填写的说明可供自动重排保留短段时
   * 仅豁免连续性，不豁免课程/人数/个人上限。非索引字段。
   */
  continuityExceptionReason?: string
  createdAt: string
  updatedAt: string
}

/** 恢复前副本（S5 / FE-20）：恢复备份前把当前数据整体存档到独立表，与主数据隔离 */
export interface RecoveryBackup {
  id?: number
  createdAt: string
  reason: string
  /** 恢复前的业务内容副本（不是带格式版本及摘要的外部备份文件） */
  payload: unknown
}

/** 系统配置（键值对）。value 走 JSON 结构化存储，schema 由使用方约定 */
export interface ConfigEntry {
  key: string
  value: unknown
}

/** 操作日志（SRS 4.2 可追溯要求） */
export interface OperationLog {
  id?: number
  operatedAt: string
  /** 动作类型，如 assistant.add / duty.assign / duty.remove */
  action: string
  detail?: unknown
}

/** 命名排班快照，用于历史查看、对比、导出与受控恢复；撤销/重做另用操作日志。 */
export interface ScheduleSnapshot {
  id?: number
  createdAt: string
  /** 快照用途说明，如 "自动排班前" / "手动调整" */
  label: string
  /** 快照时刻的整份排班数据（深拷贝） */
  data: DutySchedule[]
  /**
   * 快照元数据（S3，2026-10-26，FE-16）：固定保存当时的规则与人员显示信息，
   * 使历史快照不因删除人员或改规则而损坏、不被当前配置重新解释。
   * 缺省（旧快照）= 无元数据，界面按"有限制"展示。
   */
  meta?: {
    formatVersion: number
    /** 快照时刻的排班规则（SchedulingRules 的序列化形式；消费方经 normalizeRules 归一） */
    rules: unknown
    /** 快照时刻的人员显示信息（id+姓名），恢复对比时避免依赖当前名单 */
    assistants: Array<{ id: number; name: string }>
  }
}
