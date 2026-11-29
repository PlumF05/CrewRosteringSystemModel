<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight } from '@element-plus/icons-vue'
import type { Course } from '../../db/schema'
import { DAY_LABELS } from '../../schedule/scheduleGrid'
import { SECTION_SEQUENCE } from '../../utils/sectionOrder'
import { formatWeekRanges } from '../../utils/weekParser'
import { buildTimetableWeek } from './weeklyTimetable'

const props = defineProps<{ courses: Course[] }>()
const emit = defineEmits<{ edit: [course: Course] }>()

const week = ref(1)
const lastWeek = computed(() => {
  let last = 1
  for (const course of props.courses) {
    for (const [, end] of course.weekRanges) last = Math.max(last, end)
  }
  // Match the supported course week range and bound the dropdown for legacy data.
  return Math.min(last, 30)
})
watch(lastWeek, (last) => { week.value = Math.min(week.value, last) })

const recordPickerVisible = ref(false)
const selectedRecords = ref<Course[]>([])
let pendingEdit: Course | undefined

const timetable = computed(() => {
  const { days, unplaced } = buildTimetableWeek(props.courses, week.value)
  return {
    unplaced,
    days: days.map((day) => day.map((card) => {
      const name = card.courses[0].courseName.trim()
      const locations = [...new Set(card.courses.map((course) => course.location?.trim()).filter(Boolean))]
      const experiments = card.courses.filter(isExperiment)
      const experimentLabel = experiments.length === card.courses.length
        ? '实验课'
        : experiments.length > 0 ? '含实验' : undefined
      const sections = card.start === card.end
        ? sectionLabel(SECTION_SEQUENCE[card.start - 1])
        : `${sectionLabel(SECTION_SEQUENCE[card.start - 1])}至${sectionLabel(SECTION_SEQUENCE[card.end - 1])}`
      return {
        ...card,
        name,
        tone: courseTone(name),
        location: locations.length > 1 ? `${locations.length} 个上课地点` : locations[0],
        experimentLabel,
        label: [name, experimentLabel, sections, ...locations].filter(Boolean).join('，'),
      }
    })),
  }
})
const hasClasses = computed(() => timetable.value.days.some((day) => day.length))
const palette = [
  { fill: '#e6eeff', edge: '#6a88c1' },
  { fill: '#eee8fb', edge: '#9176bb' },
  { fill: '#e1f1ec', edge: '#5c9784' },
  { fill: '#f8ebd8', edge: '#b88a52' },
  { fill: '#f7e6ee', edge: '#b77a96' },
  { fill: '#eef0dc', edge: '#8b9761' },
]

function courseTone(name: string) {
  let hash = 0
  for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0
  return palette[hash % palette.length]
}

function sectionLabel(section: string) {
  return /^\d+$/.test(section) ? `第 ${section} 节` : section
}

function isExperiment(course: Course) {
  return (course.kind ?? (course.note ? 'experiment' : 'theory')) === 'experiment'
}

function openCard(courses: Course[]) {
  if (courses.length === 1) {
    emit('edit', courses[0])
  } else {
    selectedRecords.value = courses
    recordPickerVisible.value = true
  }
}

function editRecord(course: Course) {
  pendingEdit = course
  recordPickerVisible.value = false
}

function finishRecordSelection() {
  selectedRecords.value = []
  if (pendingEdit) emit('edit', pendingEdit)
  pendingEdit = undefined
}
</script>

<template>
  <div class="week-toolbar">
    <el-button :icon="ArrowLeft" aria-label="上一周" :disabled="week <= 1" @click="week--" />
    <el-select v-model="week" aria-label="选择周次" class="week-select">
      <el-option v-for="number in lastWeek" :key="number" :label="`第 ${number} 周`" :value="number" />
    </el-select>
    <el-button :icon="ArrowRight" aria-label="下一周" :disabled="week >= lastWeek" @click="week++" />
  </div>

  <p v-if="!hasClasses" class="week-message" role="status">
    {{ timetable.unplaced.length ? '本周课程的时间需要核对，请查看下方列表。' : '本周暂无课程。' }}
  </p>
  <div v-else class="timetable-scroll" tabindex="0" role="region" :aria-label="`第 ${week} 周课表`">
    <div class="timetable" :style="{ '--sections': SECTION_SEQUENCE.length }">
      <div class="week-head section-head">节次</div>
      <div v-for="day in 7" :key="day" class="week-head" :class="{ weekend: day >= 6 }">
        {{ DAY_LABELS[day] }}
      </div>

      <div class="section-axis">
        <div v-for="section in SECTION_SEQUENCE" :key="section" class="section-label">
          {{ sectionLabel(section) }}
        </div>
      </div>
      <div v-for="(cards, day) in timetable.days" :key="day" class="day-column" :class="{ weekend: day >= 5 }">
        <button
          v-for="card in cards"
          :key="card.courses[0].id"
          type="button"
          class="course-card"
          :class="{ 'multi-section': card.start < card.end }"
          :style="{
            gridRow: `${card.start} / ${card.end + 1}`,
            '--lane': card.lane,
            '--lanes': card.laneCount,
            '--course-fill': card.tone.fill,
            '--course-edge': card.tone.edge,
          }"
          :title="card.label"
          :aria-label="`${DAY_LABELS[day + 1]}，${card.label}`"
          @click="openCard(card.courses)"
        >
          <span class="course-name">{{ card.name }}</span>
          <span v-if="card.experimentLabel || card.location" class="course-meta">
            <span v-if="card.experimentLabel" class="experiment-tag">{{ card.experimentLabel }}</span>
            <span v-if="card.location" class="course-location">{{ card.location }}</span>
          </span>
        </button>
      </div>
    </div>
  </div>

  <section v-if="timetable.unplaced.length" class="unplaced">
    <h3>时间待核对</h3>
    <ul>
      <li v-for="course in timetable.unplaced" :key="course.id">
        <el-button link type="primary" @click="emit('edit', course)">{{ course.courseName }}</el-button>
        <span v-if="isExperiment(course)" class="experiment-tag">实验课</span>
        <span>{{ DAY_LABELS[course.dayOfWeek] ?? '星期未知' }} · {{ course.sectionText || '节次未知' }}</span>
      </li>
    </ul>
  </section>

  <el-dialog
    v-model="recordPickerVisible"
    :title="selectedRecords[0]?.courseName || '课程记录'"
    width="min(520px, 92vw)"
    append-to-body
    @closed="finishRecordSelection"
  >
    <p class="record-hint">这张卡片包含多条课程记录，可选择其中一条编辑。</p>
    <ul class="record-list">
      <li v-for="course in selectedRecords" :key="course.id">
        <div>
          <strong>{{ course.sectionText }} · {{ isExperiment(course) ? '实验课' : '理论课' }}</strong>
          <span>{{ [course.location, formatWeekRanges(course.weekRanges), course.note].filter(Boolean).join(' · ') }}</span>
        </div>
        <el-button link type="primary" :aria-label="`编辑${course.sectionText}的课程记录`" @click="editRecord(course)">编辑</el-button>
      </li>
    </ul>
  </el-dialog>
</template>

<style scoped>
.week-toolbar {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 3px 0 12px;
}

.week-toolbar .el-button {
  margin: 0;
  padding-inline: 10px;
  color: var(--crsm-ink, #243654);
}
.week-toolbar .el-button:disabled { color: var(--el-button-disabled-text-color); }
.week-select { width: 112px; }
.week-select :deep(.el-select__selected-item) { font-weight: 650; }
.week-message {
  margin: 0;
  padding: 30px 12px;
  border: 1px dashed var(--crsm-line, #e5eaf2);
  border-radius: 9px;
  background: #f8fafc;
  color: var(--crsm-muted, #526077);
  font-size: 13px;
  text-align: center;
}

.timetable-scroll {
  container-type: inline-size;
  max-height: min(70vh, 760px);
  overflow: auto;
  border: 1px solid var(--crsm-line, #e1e6ef);
  border-radius: 10px;
}

.timetable {
  --section-height: clamp(42px, 5.2cqw, 53px);
  --section-width: 54px;
  --day-min-width: 79px;
  --grid-line: #e6ebf3;
  display: grid;
  grid-template-columns: var(--section-width) repeat(7, minmax(var(--day-min-width), 1fr));
  min-width: calc(var(--section-width) + 7 * var(--day-min-width));
  color: var(--crsm-ink, #243654);
}

.week-head {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 10px 4px;
  border-bottom: 1px solid var(--grid-line);
  background: #f1f4f9;
  font-size: 13px;
  font-weight: 650;
  text-align: center;
}

.section-head, .section-axis { position: sticky; left: 0; }
.section-head { z-index: 3; }
.section-axis { z-index: 1; background: #f7f9fc; }

.section-label {
  display: grid;
  box-sizing: border-box;
  place-items: center;
  height: var(--section-height);
  border-bottom: 1px solid var(--grid-line);
  font-size: 12px;
  color: var(--crsm-muted, #4c5970);
  white-space: nowrap;
}

.day-column {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: repeat(var(--sections), var(--section-height));
  border-left: 1px solid var(--grid-line);
  background: repeating-linear-gradient(
    to bottom, transparent 0 calc(var(--section-height) - 1px),
    var(--grid-line) calc(var(--section-height) - 1px) var(--section-height)
  ) #fff;
}

.week-head.weekend { color: #4a5e82; background-color: #eaf0f9; }
.day-column.weekend { background-color: #f8fafd; }

.course-card {
  grid-column: 1;
  box-sizing: border-box;
  width: calc(100% / var(--lanes) - 6px);
  margin: 3px 0;
  margin-inline-start: calc(100% / var(--lanes) * var(--lane) + 3px);
  padding: 3px 5px;
  border: 0;
  border-inline-start: 2px solid var(--course-edge);
  border-radius: 5px;
  background: var(--course-fill);
  color: #243654;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  text-align: left;
  font: inherit;
  cursor: pointer;
}

.course-card:hover { box-shadow: inset 0 0 0 1px var(--course-edge); }
.course-card:focus-visible, .timetable-scroll:focus-visible {
  outline: 2px solid var(--el-color-primary-dark-2);
  outline-offset: -2px;
}

.course-name, .course-location {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.course-name { font-size: 13px; line-height: 16px; font-weight: 660; }
.course-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-width: 0;
}
.experiment-tag {
  flex: none;
  padding-inline: 3px;
  border-radius: 3px;
  background: #fff4d2;
  color: #694613;
  font-size: 10px;
  line-height: 13px;
  white-space: nowrap;
}
.course-location { font-size: 11px; line-height: 13px; color: #43536e; }
.multi-section { padding-block: 6px; }
.multi-section .course-name {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
  overflow-wrap: anywhere;
}

.record-hint { margin: 0 0 8px; color: #526077; }
.record-list { margin: 0; padding: 0; list-style: none; }
.record-list li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
  border-top: 1px solid #e8edf4;
}
.record-list span { display: block; margin-top: 3px; color: #526077; font-size: 12px; overflow-wrap: anywhere; }

.unplaced {
  margin-top: 12px;
  padding: 12px 14px;
  border: 1px solid #f2e5c7;
  border-radius: 8px;
  background: #fffbf1;
}

.unplaced h3 { margin: 0; color: #805415; font-size: 13px; }
.unplaced ul { margin: 6px 0 0; padding-left: 16px; font-size: 12px; }
.unplaced li span { margin-left: 8px; }
</style>
