import { describe, expect, it } from 'vitest'
import type { Course } from '../../db/schema'
import { parseWeekList } from '../../utils/weekParser'
import { buildTimetableWeek } from './weeklyTimetable'

function course(courseName: string, overrides: Partial<Course> = {}): Course {
  return {
    assistantId: 1,
    courseNo: '',
    courseName,
    dayOfWeek: 1,
    sectionText: '第一节',
    sectionStart: null,
    sectionEnd: null,
    weekRanges: [[1, 7]],
    ...overrides,
  }
}

describe('buildTimetableWeek', () => {
  it('只显示选中周的课程，保留间断区间、单双周和周末列', () => {
    const disjoint = course('分段课程', { weekRanges: [[1, 2], [5, 6]] })
    const odd = course('单周课程', { dayOfWeek: 6, weekRanges: parseWeekList('1-7周单周') })
    const even = course('双周课程', { dayOfWeek: 7, weekRanges: parseWeekList('1-7周双周') })
    const courses = [disjoint, odd, even]
    const week3 = buildTimetableWeek(courses, 3)
    expect(week3.days).toHaveLength(7)
    expect(week3.days.map((day) => day.flatMap((card) => card.courses))).toEqual([
      [], [], [], [], [], [odd], [],
    ])
    expect(buildTimetableWeek(courses, 6).days.map((day) => day.flatMap((card) => card.courses))).toEqual([
      [disjoint], [], [], [], [], [], [even],
    ])
    expect(buildTimetableWeek(courses, 8).days).toEqual([[], [], [], [], [], [], []])
  })

  it('中课和晚课按完整节次序号定位，跨多节的区间包含末节', () => {
    const midday = course('午间课程', { sectionText: '中课1-第六节' })
    const evening = course('晚间课程', { sectionText: '晚课-第十三节' })
    const { days, unplaced } = buildTimetableWeek([midday, evening], 1)
    expect(days[0]).toMatchObject([
      { courses: [midday], start: 6, end: 8 },
      { courses: [evening], start: 13, end: 16 },
    ])
    expect(unplaced).toEqual([])
  })

  it('同日相交的课程并排放置，独立时段和其他日期仍占满整列', () => {
    const first = course('上午班甲', { sectionText: '第一节-第二节' })
    const second = course('上午班乙', { sectionText: '第二节-第四节' })
    const third = course('上午班丙', { sectionText: '第四节-第五节' })
    const afternoon = course('下午班', { sectionText: '第六节-第七节' })
    const tuesday = course('周二班', { dayOfWeek: 2, sectionText: '第一节-第二节' })
    const { days } = buildTimetableWeek([afternoon, third, tuesday, second, first], 1)
    expect(days[0]).toMatchObject([
      { courses: [first], lane: 0, laneCount: 2 },
      { courses: [second], lane: 1, laneCount: 2 },
      { courses: [third], lane: 0, laneCount: 2 },
      { courses: [afternoon], lane: 0, laneCount: 1 },
    ])
    expect(days[1]).toMatchObject([{ courses: [tuesday], lane: 0, laneCount: 1 }])
  })

  it('合并同名且相邻或重叠的理论和实验课卡片，保留各条可编辑记录', () => {
    const lecture = course('分析软件工具', {
      id: 1,
      dayOfWeek: 4,
      courseNo: 'LECTURE',
      kind: 'theory',
      sectionText: '第三节-第五节',
      location: '南院教室',
      weekRanges: [[5, 9]],
    })
    const lab = course(' 分析软件工具 ', {
      id: 2,
      dayOfWeek: 4,
      courseNo: 'LAB',
      kind: 'experiment',
      sectionText: '中课1-中课2',
      location: '北院实验室',
      weekRanges: [[8, 8]],
    })
    const labPart = { ...lab, id: 3, sectionText: '中课2' }
    const courses = [labPart, lecture, lab]
    const week8 = buildTimetableWeek(courses, 8)
    expect(week8.days[3]).toMatchObject([
      { courses: [lecture, lab, labPart], start: 3, end: 7, lane: 0, laneCount: 1 },
    ])
    expect(week8.days[3][0].courses[0]).toBe(lecture)
    expect(week8.days[3][0].courses[1]).toBe(lab)
    expect(week8.days[3][0].courses[2]).toBe(labPart)
    expect(buildTimetableWeek(courses, 7).days[3]).toMatchObject([
      { courses: [lecture], start: 3, end: 5 },
    ])
  })

  it('保留节次空档，并按周次、星期和助理隔离同名课程', () => {
    const first = course('同名课', { sectionText: '第一节-第二节' })
    const second = course('同名课', { sectionText: '第四节-第五节' })
    const anotherDay = course('同名课', { dayOfWeek: 2, sectionText: '第三节' })
    const anotherAssistant = course('同名课', { assistantId: 2, sectionText: '第三节' })
    const anotherWeek = course('同名课', { sectionText: '第三节', weekRanges: [[2, 2]] })
    const courses = [first, second, anotherDay, anotherAssistant, anotherWeek]

    const week1 = buildTimetableWeek(courses, 1)
    expect(week1.days[0].map((card) => card.courses)).toEqual([[first], [anotherAssistant], [second]])
    expect(week1.days[1].map((card) => card.courses)).toEqual([[anotherDay]])

    const week2 = buildTimetableWeek(courses, 2)
    expect(week2.days[0].map((card) => card.courses)).toEqual([[first, anotherWeek, second], [anotherAssistant]])
  })

  it('按相连区间合并时使用已覆盖的最末节，随后对不同课程分配并排列', () => {
    const first = course('连续课', { sectionText: '第一节-第三节' })
    const nested = course('连续课', { sectionText: '第一节-第二节' })
    const middle = course('连续课', { sectionText: '第四节-第五节' })
    const final = course('连续课', { sectionText: '中课1-第六节' })
    const different = course('另一门课', { sectionText: '第三节-第四节' })
    const { days } = buildTimetableWeek([middle, different, final, nested, first], 1)

    expect(days[0]).toMatchObject([
      { courses: [first, nested, middle, final], start: 1, end: 8, lane: 0, laneCount: 2 },
      { courses: [different], start: 3, end: 4, lane: 1, laneCount: 2 },
    ])
  })

  it('单列本周无法定位的课程，保留原始节次和星期供核对', () => {
    const unknownSection = course('节次待核对', { sectionText: '实验室另行通知' })
    const unknownDay = course('星期待核对', { dayOfWeek: 8 })
    const fractionalDay = course('非法星期', { dayOfWeek: 1.5 })
    const anotherWeek = course('其他周次', { sectionText: '待定', weekRanges: [[6, 7]] })
    const { days, unplaced } = buildTimetableWeek([unknownSection, unknownDay, fractionalDay, anotherWeek], 1)
    expect(days).toEqual([[], [], [], [], [], [], []])
    expect(unplaced).toEqual([unknownSection, unknownDay, fractionalDay])
  })
})
