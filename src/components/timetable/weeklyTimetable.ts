import type { Course } from '../../db/schema'
import { sectionOrdinalRange } from '../../utils/sectionOrder'
import { weekInRanges } from '../../utils/weekParser'

interface TimetableCard {
  courses: Course[]
  start: number
  end: number
  lane: number
  laneCount: number
}

function mergeConsecutive(cards: TimetableCard[]): TimetableCard[] {
  cards.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: TimetableCard[] = []
  for (const card of cards) {
    const previous = merged[merged.length - 1]
    if (previous && card.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, card.end)
      previous.courses.push(...card.courses)
    } else {
      merged.push(card)
    }
  }
  return merged
}

// Courses that meet at the same time get separate lanes. Each contiguous
// group of overlaps shares a width, leaving unrelated courses full width.
function placeCards(cards: TimetableCard[]) {
  cards.sort((a, b) => a.start - b.start || b.end - a.end)

  let laneEnds: number[] = []
  let groupStart = 0
  const finishGroup = (end: number) => {
    for (let i = groupStart; i < end; i++) cards[i].laneCount = laneEnds.length
  }

  for (const [index, card] of cards.entries()) {
    if (laneEnds.every((end) => end < card.start)) {
      finishGroup(index)
      groupStart = index
      laneEnds = []
    }
    const freeLane = laneEnds.findIndex((end) => end < card.start)
    card.lane = freeLane < 0 ? laneEnds.length : freeLane
    laneEnds[card.lane] = card.end
  }
  finishGroup(cards.length)
}

export function buildTimetableWeek(courses: readonly Course[], week: number) {
  const groups = Array.from({ length: 7 }, () => new Map<string, TimetableCard[]>())
  const unplaced: Course[] = []

  for (const course of courses) {
    if (!weekInRanges(week, course.weekRanges)) continue
    const sections = sectionOrdinalRange(course.sectionText)
    const day = groups[course.dayOfWeek - 1]
    if (sections && day) {
      // The weekly grid combines contiguous sessions by name. Locations and
      // lab/theory records stay intact so users can edit each source row.
      const key = `${course.assistantId}:${course.courseName.trim()}`
      let cards = day.get(key)
      if (!cards) {
        cards = []
        day.set(key, cards)
      }
      cards.push({ courses: [course], ...sections, lane: 0, laneCount: 1 })
    } else {
      unplaced.push(course)
    }
  }

  const days = groups.map((day) => [...day.values()].flatMap(mergeConsecutive))
  days.forEach(placeCards)
  return { days, unplaced }
}
