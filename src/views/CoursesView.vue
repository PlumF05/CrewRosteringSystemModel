<script setup lang="ts">
/**
 * 课程表管理页（SRS F05 导入侧 + F06）。
 *
 * 流程（2026-09-13 修订：全自动归档，去掉人工确认步骤）：
 *   选择文件 → 解析 → 按学号自动归属 → 落库（两种情况）→ 结果报告。
 *   情况一「已存在」：用解析结果更新该助理的姓名与身份类型，保留电话/QQ/班级，再导入课程表；
 *   情况二「不存在」：直接新建助理，再导入课程表。
 *   两种情况最终都收口到同一动作 replaceForAssistant（整体替换该助理课程表），故结果一致、可重复导入。
 *
 * 设计要点：
 * - 解析逻辑全部在 utils/courseParser（纯函数，已被真实样例单测覆盖），本组件只做编排；
 * - 学生姓名与学号是自动归属的唯一依据：缺失则直接报错、不落库（避免建错档案）；
 * - 导入是幂等的：重复导入同一文件 = 用同样结果覆盖，不会产生重复记录；
 * - 落库前逐字段构造纯对象：存进 ref 的对象是响应式 Proxy，
 *   直接传给 IndexedDB 会因 structuredClone 不支持 Proxy 抛 DataCloneError（T-008）。
 */
import { computed, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { ElMessage } from "element-plus";
import { Plus, Upload } from "@element-plus/icons-vue";
import WeeklyTimetable from "../components/timetable/WeeklyTimetable.vue";
import { assistantRepo, courseRepo } from "../db/repositories";
import { StaleDataError } from "../db/dataRevision";
import { importParsedTimetable } from "../db/importService";
import { importTimetableBatch, type BatchFileSource, type BatchItemResult } from "../db/batchImportService";
import {
  addCourse,
  updateCourse,
  removeCourse,
  validateCourseEdit,
  analyzeCourseImpact,
  removeCourseConflicts,
  type CourseChangeImpact,
  type CourseEditInput,
} from "../db/courseService";
import type { Assistant, Course, Identity } from "../db/schema";
import type { ParseProblem, ParsedCourse } from "../spreadsheets/courseParser";
import { DAY_LABELS } from "../schedule/scheduleGrid";
import { formatWeekRanges } from "../utils/weekParser";
import { isTauri, openXlsxMultiple } from "../platform/fileAccess";
import { IDENTITY_LABEL } from "../utils/dict";

const router = useRouter();

const assistants = ref<Assistant[]>([]);
const importing = ref(false);
const fileInput = ref<HTMLInputElement>();
/** 查看"已存储课程表"所选的助理——与导入流程解耦（导入是自动归档的） */
const viewAssistantId = ref<number>();
const storedCourses = ref<Course[]>([]);
const courseView = ref<"week" | "list">("week");
const storedLoading = ref(false);
const storedLoadFailed = ref(false);
let storedRequest = 0;

/** 最近一次导入的结果（导入自动完成，此处仅作结果报告与明细查看） */
interface ImportOutcome {
  /** created = 新建助理；updated = 已存在，已更新其信息 */
  action: "created" | "updated";
  studentName: string;
  studentNo: string;
  identity: Identity;
  /** 更新分支下，姓名 / 身份类型是否真的发生了变化 */
  nameChanged: boolean;
  identityChanged: boolean;
  semester: string;
  courses: ParsedCourse[];
  pendingTimeCourseCount: number;
  problems: ParseProblem[];
}
const lastImport = ref<ImportOutcome | null>(null);

const impact = ref<CourseChangeImpact>();
const impactLoadFailed = ref(false);
let impactRequest = 0;
const selectedAssistant = computed(() => assistants.value.find((assistant) => assistant.id === viewAssistantId.value));
const pendingTimeCourses = computed(() => selectedAssistant.value?.pendingTimeCourses ?? []);
const conflicts = computed(() => impact.value?.conflicts ?? []);
const needsReview = computed(() => impact.value?.needsReview ?? []);
const clearing = ref(false);

const ACTION_TEXT: Record<ImportOutcome["action"], string> = {
  created: "新建助理",
  updated: "更新已有助理",
};

async function refreshAssistants() {
  assistants.value = await assistantRepo.list();
}

async function loadStored() {
  const id = viewAssistantId.value;
  const request = ++storedRequest;
  storedLoadFailed.value = false;
  storedLoading.value = id !== undefined;
  if (id === undefined) {
    storedCourses.value = [];
    return;
  }
  try {
    const courses = await courseRepo.listByAssistant(id);
    if (request === storedRequest && id === viewAssistantId.value) {
      storedCourses.value = courses;
    }
  } catch {
    if (request === storedRequest) storedLoadFailed.value = true;
  } finally {
    if (request === storedRequest) storedLoading.value = false;
  }
}

watch(viewAssistantId, () => {
  storedCourses.value = [];
  loadStored();
  runImpact();
});
onMounted(refreshAssistants);

// ---------- F06 手动编辑（S2，2026-10-26）：新增 / 修改 / 删除 + 影响分析 ----------

const emptyCourseForm = (): CourseEditInput => ({
  courseNo: "",
  courseName: "",
  kind: "theory",
  dayOfWeek: 1,
  sectionText: "",
  weeksText: "",
  location: "",
});

const courseDialogVisible = ref(false);
/** null = 新增；有值 = 编辑该课程行 */
const editingCourse = ref<Course | null>(null);
const courseForm = ref<CourseEditInput>(emptyCourseForm());
const courseSaving = ref(false);

/** 删除确认（声明式对话框，行为与助理管理一致） */
const courseRemoveVisible = ref(false);
const courseRemoveTarget = ref<Course | null>(null);

const DAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" },
];

/** 编辑表单回填：周次区间转回文本（"1-4周,6-17周"风格） */
function openCourseCreate() {
  if (!viewAssistantId.value) {
    ElMessage.warning("请先选择要新增课程的助理");
    return;
  }
  editingCourse.value = null;
  courseForm.value = emptyCourseForm();
  courseDialogVisible.value = true;
}

function openCourseEdit(row: Course) {
  editingCourse.value = row;
  courseForm.value = {
    courseNo: row.courseNo ?? "",
    courseName: row.courseName,
    kind: row.kind ?? (row.note ? "experiment" : "theory"),
    dayOfWeek: row.dayOfWeek,
    sectionText: row.sectionText,
    weeksText: formatWeekRanges(row.weekRanges),
    location: row.location ?? "",
  };
  courseDialogVisible.value = true;
}

async function saveCourse() {
  const errors = validateCourseEdit(courseForm.value);
  if (errors.length > 0) {
    ElMessage.error(errors[0]);
    return;
  }
  courseSaving.value = true;
  try {
    if (editingCourse.value) {
      await updateCourse(editingCourse.value.id!, courseForm.value);
      ElMessage.success(`已修改课程「${courseForm.value.courseName}」`);
    } else {
      await addCourse(viewAssistantId.value!, courseForm.value);
      ElMessage.success(`已新增课程「${courseForm.value.courseName}」`);
    }
    courseDialogVisible.value = false;
    await loadStored();
    await refreshAssistants(); // 课表状态可能变化（如待核对 → 已导入）
    await runImpact();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "保存失败");
  } finally {
    courseSaving.value = false;
  }
}

function askRemoveCourse(row: Course) {
  courseRemoveTarget.value = row;
  courseRemoveVisible.value = true;
}

async function handleCourseRemoveConfirmed() {
  const row = courseRemoveTarget.value;
  if (!row) return;
  try {
    await removeCourse(row.id!);
    courseRemoveVisible.value = false;
    ElMessage.success(`已删除课程「${row.courseName}」`);
    await loadStored();
    await refreshAssistants();
    await runImpact();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "删除失败");
  }
}

/** 课表变化对当前排班的影响（与导入路径同一套冲突/待核对判定，F06 第 3 条） */
async function runImpact() {
  const id = viewAssistantId.value;
  const request = ++impactRequest;
  impact.value = undefined;
  impactLoadFailed.value = false;
  if (id === undefined) return;
  try {
    const result = await analyzeCourseImpact(id);
    if (request === impactRequest && id === viewAssistantId.value) impact.value = result;
  } catch {
    if (request === impactRequest && id === viewAssistantId.value) impactLoadFailed.value = true;
  }
}

async function clearConflicts() {
  const current = impact.value;
  if (clearing.value || !current?.conflicts.length || current.assistantId !== viewAssistantId.value) return;
  clearing.value = true;
  try {
    const count = await removeCourseConflicts(current.assistantId, current.revision);
    ElMessage.success(`已删除 ${count} 条与课程表冲突的排班记录`);
    await runImpact();
  } catch (err) {
    if (err instanceof StaleDataError) {
      ElMessage.warning("数据已更新，正在重新核对课程冲突");
      await loadStored();
      await runImpact();
    } else {
      ElMessage.error(err instanceof Error ? err.message : "删除失败");
    }
  } finally {
    clearing.value = false;
  }
}

function goReschedule() {
  router.push("/schedule");
}

async function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = ""; // 允许重复选择同一文件
  if (files.length === 0) return;
  // 浏览器环境回退入口；Tauri 桌面端走 pickAndImport（系统文件对话框）
  if (files.length === 1) {
    try {
      await handleBuffer(await files[0].arrayBuffer());
    } catch (err) {
      ElMessage.error(err instanceof Error ? `读取失败：${err.message}` : "读取文件失败");
    }
    return;
  }
  // S2 批量导入（FE-05）：多文件逐项处理，逐项报告
  await runBatch(
    files.map((f) => ({ fileName: f.name, size: f.size, read: async () => new Uint8Array(await f.arrayBuffer()) })),
  );
}

/** Tauri 桌面端仅选择文件；读取交给单文件或批量流程，避免选择时预读整批。 */
async function pickAndImport() {
  try {
    const picked = await openXlsxMultiple({ lazy: true });
    if (!picked || picked.length === 0) return; // 用户取消
    if (picked.length === 1) {
      await handleBuffer((await picked[0].read()).buffer as ArrayBuffer);
      return;
    }
    await runBatch(picked.map((p) => ({ fileName: p.name, read: p.read })));
  } catch (err) {
    ElMessage.error(err instanceof Error ? `读取失败：${err.message}` : "选择或读取文件失败");
  }
}

// ---------- S2 批量导入（FE-05）：逐项结果 ----------
const batchResults = ref<BatchItemResult[]>([]);
const batchDialogVisible = ref(false);

/** 惰性读取：逐文件取内容、处理完即释放（计划 §8：不同时读取无限文件） */
async function runBatch(files: BatchFileSource[]) {
  importing.value = true;
  lastImport.value = null;
  try {
    const results = await importTimetableBatch(files);
    batchResults.value = results;
    batchDialogVisible.value = true;
    const ok = results.filter((r) => r.status === "ok").length;
    const bad = results.filter((r) => r.status === "failed").length;
    const skip = results.filter((r) => r.status === "skipped").length;
    ElMessage[bad > 0 ? "warning" : "success"](
      `批量导入完成：成功 ${ok}、失败 ${bad}、跳过 ${skip}`,
    );
    await refreshAssistants();
    await loadStored();
    await runImpact();
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "批量导入失败");
  } finally {
    importing.value = false;
  }
}

/** 解析 + 自动归档 + 冲突检测的公共主体（浏览器与 Tauri 两种取文件方式收口于此） */
async function handleBuffer(buf: ArrayBuffer) {
  importing.value = true;
  lastImport.value = null;
  try {
    const { parseTimetableWorkbook } = await import("../spreadsheets/courseParser");
    const result = parseTimetableWorkbook(new Uint8Array(buf));
    const outcome = await importParsedTimetable(result);

    lastImport.value = {
      action: outcome.action,
      studentName: result.studentName,
      studentNo: result.studentNo,
      identity: outcome.identity,
      nameChanged: outcome.nameChanged,
      identityChanged: outcome.identityChanged,
      semester: result.semester,
      courses: result.courses,
      pendingTimeCourseCount: outcome.pendingTimeCourseCount,
      problems: result.problems,
    };
    await refreshAssistants();
    if (viewAssistantId.value === outcome.assistantId) {
      await Promise.all([loadStored(), runImpact()]);
    } else {
      viewAssistantId.value = outcome.assistantId;
    }

    const pendingDetail = outcome.pendingTimeCourseCount ? `，另有 ${outcome.pendingTimeCourseCount} 门时间待定` : "";
    ElMessage.success(`已导入「${result.studentName}」的课表，共 ${outcome.courseCount} 条已定时间课程${pendingDetail}`);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "导入失败");
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <!-- 导入区：选文件即自动解析 + 自动归属 + 自动落库，无二次确认（支持一次多选） -->
  <el-card class="card import-card">
    <input
      ref="fileInput"
      type="file"
      accept=".xlsx,.xls"
      multiple
      class="hidden-input"
      @change="onFileChange"
    />
    <div class="import-bar">
      <div class="import-intro">
        <span class="import-icon" aria-hidden="true"><el-icon><Upload /></el-icon></span>
        <div>
          <h2 class="section-title">导入课程表</h2>
          <p class="hint">选择学院标准 Excel 课表。系统按学号归档，并整体替换已有课表。</p>
        </div>
      </div>
      <el-button
        type="primary"
        :loading="importing"
        @click="isTauri ? pickAndImport() : fileInput?.click()"
      >
        {{ importing ? "正在解析并导入…" : "选择课程表文件（可多选）" }}
      </el-button>
    </div>
  </el-card>

  <!-- 导入结果报告（导入已自动完成） -->
  <el-card v-if="lastImport" class="card">
    <template #header>
      <div class="result-heading">
        <h2 class="section-title">导入结果</h2>
        <el-tag :type="lastImport.action === 'created' ? 'success' : 'warning'" size="small">
          {{ ACTION_TEXT[lastImport.action] }}
        </el-tag>
      </div>
    </template>
    <el-descriptions :column="2" border size="small">
      <el-descriptions-item label="学生">{{
        lastImport.studentName
      }}</el-descriptions-item>
      <el-descriptions-item label="学号">{{
        lastImport.studentNo
      }}</el-descriptions-item>
      <el-descriptions-item label="身份类型">
        {{ IDENTITY_LABEL[lastImport.identity] }}
        <span v-if="lastImport.identityChanged" class="note">（已更新）</span>
      </el-descriptions-item>
      <el-descriptions-item label="学期">{{
        lastImport.semester || "（未识别）"
      }}</el-descriptions-item>
    </el-descriptions>

    <el-alert
      v-if="
        lastImport.action === 'updated' &&
        (lastImport.nameChanged || lastImport.identityChanged)
      "
      type="warning"
      :closable="false"
      class="block"
      :title="`已按课程表更新助理信息：${[lastImport.nameChanged ? '姓名' : '', lastImport.identityChanged ? '身份类型' : ''].filter(Boolean).join('、')}`"
    />
    <el-alert
      v-else-if="lastImport.action === 'updated'"
      type="success"
      :closable="false"
      class="block"
      title="助理信息已一致，仅重新导入了课程表"
    />
    <el-alert
      v-else
      type="success"
      :closable="false"
      class="block"
      :title="`已新建助理「${lastImport.studentName}」（${lastImport.studentNo}）`"
    />

    <el-alert
      v-for="(p, i) in lastImport.problems"
      :key="i"
      type="warning"
      :closable="false"
      :title="p.reason"
      :description="p.text.slice(0, 80)"
      class="block"
    />

    <el-alert
      v-if="lastImport.pendingTimeCourseCount"
      type="info"
      :closable="false"
      :title="`${lastImport.pendingTimeCourseCount} 门课程上课时间暂未确定，排班按已定节次检查冲突`"
      class="block"
    />

    <el-table
      v-if="lastImport.courses.length"
      :data="lastImport.courses"
      border
      size="small"
      max-height="360"
      class="block"
    >
      <el-table-column prop="courseName" label="课程" min-width="140" />
      <el-table-column prop="courseNo" label="课程号" width="120" />
      <el-table-column label="类别" width="70">
        <template #default="{ row }">
          <el-tag
            :type="row.kind === 'experiment' ? 'warning' : 'primary'"
            size="small"
          >
            {{ row.kind === "experiment" ? "实验" : "理论" }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="星期" width="70">
        <template #default="{ row }">{{ DAY_LABELS[row.dayOfWeek] ?? "未知" }}</template>
      </el-table-column>
      <el-table-column prop="sectionText" label="节次" width="130" />
      <el-table-column label="周次" min-width="110">
        <template #default="{ row }">{{
          formatWeekRanges(row.weekRanges)
        }}</template>
      </el-table-column>
      <el-table-column prop="location" label="地点" min-width="150" />
    </el-table>
  </el-card>

  <!-- 已存储课程表（F06：查看 + 手动编辑） -->
  <el-card class="card timetable-card">
    <template #header>
      <div class="course-toolbar">
        <h2 class="section-title">查看课程表</h2>
        <div class="course-controls">
          <el-select
            v-model="viewAssistantId"
            placeholder="选择助理查看课程表"
            aria-label="选择助理"
            class="assistant-select"
            filterable
          >
            <el-option
              v-for="a in assistants"
              :key="a.id"
              :value="a.id!"
              :label="`${a.name}（${a.studentNo}）`"
            />
          </el-select>
          <el-button
            :icon="Plus"
            :disabled="!viewAssistantId"
            @click="openCourseCreate"
          >新增课程</el-button>
        </div>
      </div>
    </template>
    <el-alert
      v-if="impactLoadFailed"
      title="暂时无法核对课程与排班"
      type="warning"
      :closable="false"
      class="block first-block"
    >
      <el-button link type="primary" @click="runImpact">重新核对</el-button>
    </el-alert>

    <el-alert
      v-if="conflicts.length > 0"
      type="error"
      :closable="false"
      class="block first-block"
    >
      <template #title>
        {{ selectedAssistant?.name ?? "当前助理" }}有 {{ conflicts.length }} 条值班与课程冲突
      </template>
      <div class="conflict-list">
        <div
          v-for="c in conflicts"
          :key="`${c.weekNo}-${c.dayOfWeek}-${c.timeSlot}`"
        >
          第{{ c.weekNo }}周 {{ DAY_LABELS[c.dayOfWeek] }} 第{{ c.timeSlot.slice(1) }}节
          —— 课程「{{ c.courseName }}」（{{ c.sectionText }}）
        </div>
      </div>
      <div class="conflict-actions">
        <el-button
          type="danger"
          size="small"
          :loading="clearing"
          @click="clearConflicts"
        >
          删除这些冲突排班
        </el-button>
        <el-button size="small" @click="goReschedule"
          >去排班表重新生成</el-button
        >
      </div>
    </el-alert>

    <!-- P05（2026-10-26）：节次无法识别的课程 × 当天有排班 → 无法判定，必须"待核对"，
         空冲突清单不等于安全 -->
    <el-alert
      v-if="needsReview.length > 0"
      type="warning"
      :closable="false"
      class="block first-block"
    >
      <template #title>
        有 {{ needsReview.length }} 条排班与"节次无法识别"的课程同日，无法自动判定是否冲突，请人工核对
      </template>
      <div class="conflict-list">
        <div
          v-for="n in needsReview"
          :key="`${n.weekNo}-${n.dayOfWeek}-${n.timeSlot}-${n.courseName}`"
        >
          第{{ n.weekNo }}周 {{ DAY_LABELS[n.dayOfWeek] }} 第{{ n.timeSlot.slice(1) }}节
          —— 课程「{{ n.courseName }}」（节次原文：{{ n.sectionText }}）
        </div>
      </div>
    </el-alert>

    <el-empty
      v-if="!viewAssistantId"
      :description="assistants.length ? '请选择要查看的助理' : '暂无助理，请先导入课表或新增助理'"
      :image-size="60"
      class="course-empty"
    />
    <div v-else-if="storedLoadFailed" class="block">
      <el-alert title="无法加载该助理的课表" type="error" :closable="false" show-icon />
      <el-button class="block" @click="loadStored">重新加载</el-button>
    </div>
    <p v-else-if="storedLoading && !storedCourses.length" class="hint course-empty" role="status">正在加载课表…</p>
    <el-empty
      v-else-if="!storedCourses.length && !pendingTimeCourses.length"
      description="暂无课表记录，可新增课程或导入课表"
      :image-size="60"
      class="course-empty"
    />
    <template v-else-if="storedCourses.length">
      <el-tabs v-model="courseView" class="course-tabs">
        <el-tab-pane label="周课表" name="week">
          <WeeklyTimetable :courses="storedCourses" @edit="openCourseEdit" />
        </el-tab-pane>
        <el-tab-pane label="全部课程" name="list" lazy>
          <el-table
            :data="storedCourses"
            border
            size="small"
            max-height="360"
          >
            <el-table-column prop="courseName" label="课程" min-width="140" />
            <el-table-column label="类别" width="60">
              <template #default="{ row }">
                <el-tag
                  :type="row.kind === 'experiment' ? 'warning' : 'primary'"
                  size="small"
                >
                  {{ row.kind === "experiment" ? "实验" : "理论" }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="星期" width="70">
              <template #default="{ row }">{{ DAY_LABELS[row.dayOfWeek] ?? "未知" }}</template>
            </el-table-column>
            <el-table-column prop="sectionText" label="节次" width="130" />
            <el-table-column label="周次" min-width="110">
              <template #default="{ row }">{{
                formatWeekRanges(row.weekRanges)
              }}</template>
            </el-table-column>
            <el-table-column prop="location" label="地点" min-width="140" />
            <el-table-column label="操作" width="110" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="openCourseEdit(row as Course)"
                  >编辑</el-button
                >
                <el-button link type="danger" size="small" @click="askRemoveCourse(row as Course)"
                  >删除</el-button
                >
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </template>
    <section v-if="pendingTimeCourses.length" class="pending-courses" aria-labelledby="pending-course-heading">
      <h3 id="pending-course-heading">上课时间暂未确定</h3>
      <p>排班按已定节次检查冲突。课程时间确定后，请更新课表。</p>
      <ul>
        <li v-for="course in pendingTimeCourses" :key="course">{{ course }}</li>
      </ul>
    </section>
  </el-card>

  <!-- F06 课程编辑对话框（声明式，行为与助理表单一致） -->
  <el-dialog
    v-model="courseDialogVisible"
    :title="editingCourse ? '修改课程' : '新增课程'"
    width="min(480px, calc(100vw - 32px))"
  >
    <el-form label-width="90px">
      <el-form-item label="课程名" required>
        <el-input v-model="courseForm.courseName" placeholder="如：软件工程" />
      </el-form-item>
      <el-form-item label="课程号">
        <el-input v-model="courseForm.courseNo" placeholder="选填" />
      </el-form-item>
      <el-form-item label="类别">
        <el-radio-group v-model="courseForm.kind">
          <el-radio value="theory">理论（本/研）</el-radio>
          <el-radio value="experiment">实验（实）</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item label="星期" required>
        <el-select v-model="courseForm.dayOfWeek" style="width: 140px">
          <el-option
            v-for="d in DAY_OPTIONS"
            :key="d.value"
            :value="d.value"
            :label="d.label"
          />
        </el-select>
      </el-form-item>
      <el-form-item label="节次" required>
        <el-input
          v-model="courseForm.sectionText"
          placeholder="如：第三节-中课2 / 第一节-第三节"
        />
        <div class="hint-inline">
          节次写原文；无法识别的写法会把该助理课表标记为"待核对"
        </div>
      </el-form-item>
      <el-form-item label="周次" required>
        <el-input
          v-model="courseForm.weeksText"
          placeholder="如：1-4周,6-17周 或 5-17周单周"
        />
      </el-form-item>
      <el-form-item label="地点">
        <el-input v-model="courseForm.location" placeholder="选填" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="courseDialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="courseSaving" @click="saveCourse"
        >保存</el-button
      >
    </template>
  </el-dialog>

  <!-- 课程删除确认（声明式对话框） -->
  <el-dialog v-model="courseRemoveVisible" title="删除课程" width="min(380px, calc(100vw - 32px))">
    <span
      >确定删除课程「{{ courseRemoveTarget?.courseName }}」吗？删除后将立即重新分析对当前排班的影响。</span
    >
    <template #footer>
      <el-button @click="courseRemoveVisible = false">取消</el-button>
      <el-button type="danger" @click="handleCourseRemoveConfirmed"
        >删除</el-button
      >
    </template>
  </el-dialog>

  <!-- S2 批量导入逐项结果（FE-05） -->
  <el-dialog v-model="batchDialogVisible" title="批量导入结果" width="min(720px, calc(100vw - 32px))">
    <el-table :data="batchResults" border size="small" max-height="380">
      <el-table-column prop="fileName" label="文件" min-width="160" />
      <el-table-column label="结果" width="90">
        <template #default="{ row }">
          <el-tag
            :type="row.status === 'ok' ? 'success' : row.status === 'skipped' ? 'info' : 'danger'"
            size="small"
          >
            {{ row.status === "ok" ? "成功" : row.status === "skipped" ? "跳过" : "失败" }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="归属" width="150">
        <template #default="{ row }">
          {{ row.studentName ? `${row.studentName}（${row.studentNo}）` : "—" }}
        </template>
      </el-table-column>
      <el-table-column prop="message" label="说明" min-width="240" />
    </el-table>
    <template #footer>
      <el-button type="primary" @click="batchDialogVisible = false"
        >知道了</el-button
      >
    </template>
  </el-dialog>
</template>

<style scoped>
.card {
  margin-bottom: 16px;
}
.section-title {
  margin: 0;
  color: var(--crsm-ink, #243654);
  font-size: 16px;
  font-weight: 690;
  line-height: 1.45;
}
.import-card :deep(.el-card__body) {
  padding: 16px 18px;
}
.import-bar, .import-intro, .result-heading {
  display: flex;
  align-items: center;
  gap: 12px;
}
.import-bar {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 20px;
}
.import-intro { flex: 1 1 310px; min-width: 0; }
.import-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border-radius: 9px;
  background: var(--crsm-accent-soft, #eef1fd);
  color: var(--el-color-primary-dark-2);
  font-size: 22px;
}
.hidden-input {
  display: none;
}
.hint {
  margin: 3px 0 0;
  color: var(--crsm-muted, #526077);
  font-size: 13px;
  line-height: 1.55;
}
.block {
  margin-top: 12px;
}
.first-block:first-child {
  margin-top: 0;
}
.timetable-card :deep(.el-card__header) {
  padding: 13px 16px;
}
.timetable-card :deep(.el-card__body) {
  padding: 12px 16px 16px;
}
.course-toolbar, .course-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
}
.course-toolbar {
  justify-content: space-between;
}
.course-controls { flex-wrap: nowrap; max-width: 100%; }
.assistant-select {
  width: 240px;
  min-width: 0;
}
.course-controls > .el-button {
  margin: 0;
}
.course-empty {
  margin: 0;
  padding: 24px 12px;
  text-align: center;
}
.course-tabs {
  --el-tabs-header-height: 34px;
}
.course-tabs :deep(.el-tabs__header) {
  margin-bottom: 10px;
}
.course-tabs :deep(.el-tabs__nav-wrap::after) {
  height: 1px;
  background: var(--crsm-line, #e5eaf2);
}
.pending-courses {
  margin-top: 12px;
  padding: 12px 14px;
  border: 1px solid #d9e4f7;
  border-radius: 8px;
  background: #f4f7fd;
}
.pending-courses:first-child { margin-top: 0; }
.pending-courses h3 { margin: 0; font-size: 14px; }
.pending-courses p { margin: 4px 0 0; color: var(--crsm-muted, #526077); font-size: 12px; }
.pending-courses ul { margin: 8px 0 0; padding-inline-start: 20px; overflow-wrap: anywhere; }
.note {
  color: var(--el-color-warning);
  font-size: 12px;
}
.conflict-list {
  font-size: 12px;
  color: var(--el-text-color-regular);
  line-height: 1.8;
}
.conflict-actions {
  margin-top: 8px;
  display: flex;
  gap: 8px;
}
.hint-inline {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
  margin-top: 2px;
}
@media (max-width: 520px) {
  .import-bar > .el-button { width: 100%; }
  .course-controls { width: 100%; }
  .assistant-select { flex: 1; width: auto; }
}
</style>
