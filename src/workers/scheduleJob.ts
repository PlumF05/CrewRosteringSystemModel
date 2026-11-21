/**
 * 排班任务的可运行单元（S4 第三片 / FE-15，2026-10-26，计划 §5.5）。
 *
 * 从 Worker 消息协议中剥离出来：**纯函数**（不碰 Worker API、不碰数据库），
 * Worker 内核与主线程回退路径共用同一实现，可在 Vitest 里直接测试。
 * Worker 只做计算与进度上报，**永不写业务数据库**（计划红线）。
 */
import { acceptedKeepLocks, evaluateAllWeeks, keepContinuityExceptions } from '../algorithms/evaluate'
import { scheduleAll } from '../algorithms/greedy'
import { improveWeek } from '../algorithms/improve'
import type { BaseScheduleInput, KeepEntry, WeeklySchedule } from '../algorithms/types'
import type { EvaluationReport } from '../algorithms/evaluate'

export interface ScheduleJobInput {
  rules: BaseScheduleInput['rules']
  assistants: BaseScheduleInput['assistants']
  courses: BaseScheduleInput['courses']
  keep?: KeepEntry[]
  /** 是否做有界局部改良（默认 true；各周相同模式只优化模板） */
  improve?: boolean
}

export type ScheduleJobStage =
  | { stage: 'generating'; detail: string }
  | { stage: 'improving'; detail: string; weekNo: number }
  | { stage: 'evaluating'; detail: string }

export interface ScheduleJobResult {
  weeks: WeeklySchedule[]
  reports: EvaluationReport[]
  legal: boolean
  elapsedMs: number
}

export interface ScheduleJobProgress {
  /** 0~100 */
  percent: number
  message: string
  stage: ScheduleJobStage
}

/** 计算主体；onProgress 由 Worker（或同步调用方）用来上报阶段与百分比 */
export function runScheduleJob(
  input: ScheduleJobInput,
  onProgress: (p: ScheduleJobProgress) => void,
): ScheduleJobResult {
  const t0 = performance.now()
  onProgress({ percent: 5, message: '正在生成基线方案…', stage: { stage: 'generating', detail: '贪心主分配' } })
  const base = { rules: input.rules, assistants: input.assistants, courses: input.courses, keep: input.keep }
  const raw = scheduleAll(base)
  // 各周相同模式只接受起始周模板的保留项；随后按模板语义复制到每一周。
  // 其他周的旧 keep 已被生成器明确拒绝，不能再用它们推导锁定或例外。
  const templateKeep = (input.keep ?? []).filter((k) => k.weekNo === undefined || k.weekNo === input.rules.weekStart)
  const keepForWeek = (weekNo: number) => input.rules.uniformMode
    ? templateKeep.map((k) => ({ ...k, weekNo }))
    : input.keep
  // 独立校验对照优化前的保留项，不能用优化后的结果反推约束。
  const locksByWeek = new Map(raw.map((w) => [w.weekNo, acceptedKeepLocks(keepForWeek(w.weekNo), w)]))

  let weeks = raw
  if (input.improve !== false) {
    if (input.rules.uniformMode) {
      // 统一方案只能优化一次。逐周优化会因保留项所属周不同而产生不同的方案。
      const template = improveWeek(base, raw[0]).week
      weeks = raw.map((w) => ({
        ...template,
        weekNo: w.weekNo,
        assignments: template.assignments.map((a) => ({ ...a })),
        summaries: template.summaries.map((s) => ({ ...s })),
        unmetSlots: template.unmetSlots.map((s) => ({ ...s })),
        rejectedKeeps: template.rejectedKeeps.map((k) => ({ ...k })),
      }))
      onProgress({
        percent: 80,
        message: '统一方案优化完成，已复制至全部周次…',
        stage: { stage: 'improving', detail: '统一方案', weekNo: template.weekNo },
      })
    } else {
      const total = raw.length || 1
      weeks = raw.map((w, i) => {
        const r = improveWeek(base, w)
        onProgress({
          percent: 10 + Math.floor(((i + 1) / total) * 70),
          message: `正在优化第 ${w.weekNo} 周方案…`,
          stage: { stage: 'improving', detail: `第 ${w.weekNo} 周`, weekNo: w.weekNo },
        })
        return r.week
      })
    }
  }

  onProgress({ percent: 90, message: '正在独立校验最终方案…', stage: { stage: 'evaluating', detail: '终态评价' } })
  const { legal, reports } = evaluateAllWeeks(
    weeks.map((w) => ({ ...base, weekNo: w.weekNo, assignments: w.assignments,
      locks: locksByWeek.get(w.weekNo), continuityExceptions: keepContinuityExceptions(keepForWeek(w.weekNo), w.weekNo) })),
  )

  return { weeks, reports, legal, elapsedMs: performance.now() - t0 }
}
