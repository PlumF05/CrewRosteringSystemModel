<script setup lang="ts">
/**
 * 排班配置页（SRS F03，2026-09-11 修订版）：
 * 周期 / 工时上下限 / 同时段人数 / 工作日 / 上班节次 / 排班模式 / 课程占用过滤。
 * 规则持久化于 config 表 key='rules'；读取时经 normalizeRules 兼容旧版配置。
 * T-008 教训落地：进出响应式边界都用纯对象（JSON 深拷贝）。
 */
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { configRepo, operationLogRepo } from "../db/repositories";
import {
  CANDIDATE_STRATEGIES,
  DEFAULT_RULES,
  normalizeRules,
  rulesDataWarnings,
  validateRules,
  type SchedulingRules,
} from "../algorithms/types";

const form = reactive<SchedulingRules>(
  JSON.parse(JSON.stringify(DEFAULT_RULES)),
);
const saving = ref(false);
/** 存量配置的"待核对"警告（P07：歧义配置不静默改写，交用户确认） */
const dataWarnings = ref<string[]>([]);

const DAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 7, label: "周日" },
];

onMounted(async () => {
  const saved = await configRepo.get<SchedulingRules>("rules");
  Object.assign(form, normalizeRules(saved));
  dataWarnings.value = rulesDataWarnings(saved);
});

function validateIssues() {
  return validateRules(form);
}

async function save() {
  // 校验口径与算法入口共用同一函数（algorithms/types.validateRules），避免两处不一致
  const issues = validateIssues();
  if (issues.length > 0) return ElMessage.error(issues[0].message);
  saving.value = true;
  try {
    const rules: SchedulingRules = JSON.parse(
      JSON.stringify({
        ...form,
        workdays: [...form.workdays].sort((a, b) => a - b),
        workSections: [...form.workSections].sort((a, b) => a.start - b.start),
      }),
    );
    await configRepo.set("rules", rules);
    await operationLogRepo.add("rules.update", {
      weekRange: [rules.weekStart, rules.weekEnd],
      mode: rules.uniformMode ? "uniform" : "perWeek",
    });
    ElMessage.success("排班规则已保存");
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

function resetDefaults() {
  Object.assign(form, JSON.parse(JSON.stringify(DEFAULT_RULES)));
  ElMessage.info("已恢复默认值（尚未保存）");
}

function addSection() {
  form.workSections.push({ start: 13, end: 13, label: "加时" });
}

function removeSection(idx: number) {
  form.workSections.splice(idx, 1);
}
</script>

<template>
  <el-alert v-for="warning in dataWarnings" :key="warning" class="rules-warning" type="warning" :closable="false" show-icon>
    {{ warning }}
  </el-alert>
  <el-form label-position="top" class="rules">
    <el-card class="rule-panel">
      <template #header><h2>工作时间</h2></template>
      <el-form-item label="排班周期">
        <div class="paired-inputs">
          <el-input-number v-model="form.weekStart" aria-label="开始周" :min="1" :max="30" controls-position="right" />
          <span>至</span>
          <el-input-number v-model="form.weekEnd" aria-label="结束周" :min="1" :max="30" controls-position="right" />
          <span>周</span>
        </div>
      </el-form-item>
      <el-form-item label="工作日">
        <el-checkbox-group v-model="form.workdays" class="workdays">
          <el-checkbox-button v-for="day in DAY_OPTIONS" :key="day.value" :value="day.value">{{ day.label }}</el-checkbox-button>
        </el-checkbox-group>
      </el-form-item>
      <el-form-item label="上班节次区间">
        <div class="sections">
          <div v-for="(section, index) in form.workSections" :key="index" class="section-row">
            <el-input v-model="section.label" :aria-label="'区间 ' + (index + 1) + ' 名称'" placeholder="名称" />
            <el-input-number v-model="section.start" :aria-label="'区间 ' + (index + 1) + ' 起始节次'" :min="1" :max="13" controls-position="right" />
            <span>至</span>
            <el-input-number v-model="section.end" :aria-label="'区间 ' + (index + 1) + ' 结束节次'" :min="1" :max="13" controls-position="right" />
            <el-button link type="danger" :disabled="form.workSections.length <= 1" @click="removeSection(index)">删除</el-button>
          </div>
          <el-button link type="primary" @click="addSection">＋ 添加节次区间</el-button>
        </div>
      </el-form-item>
    </el-card>

    <el-card class="rule-panel">
      <template #header><h2>值班节数与人数</h2></template>
      <el-form-item label="每人每周值班节数">
        <div class="paired-inputs">
          <el-input-number v-model="form.minSectionsPerAssistant" aria-label="每人最少值班节数" :min="0" :max="40" controls-position="right" />
          <span>至</span>
          <el-input-number v-model="form.maxSectionsPerAssistant" aria-label="每人最多值班节数" :min="1" :max="60" controls-position="right" />
          <span>节</span>
        </div>
        <span class="hint">个别助理的节数可在「助理管理」单独设置。</span>
      </el-form-item>
      <el-form-item label="每节在岗人数">
        <div class="paired-inputs">
          <el-input-number v-model="form.minPerSlot" aria-label="同时段最少人数" :min="0" :max="10" controls-position="right" />
          <span>至</span>
          <el-input-number v-model="form.maxPerSlot" aria-label="同时段最多人数" :min="1" :max="10" controls-position="right" />
          <span>人</span>
        </div>
      </el-form-item>
      <el-form-item label="最少连续值班节数">
        <div class="paired-inputs">
          <el-input-number v-model="form.minConsecutiveSections" aria-label="最少连续值班节数" :min="1" :max="8" controls-position="right" />
          <span>节</span>
        </div>
        <span class="hint">设为 2 节及以上时，自动排班会避开不足该长度的班次。</span>
      </el-form-item>
    </el-card>

    <el-card class="rule-panel strategy-panel">
      <template #header><h2>排班策略</h2></template>
      <div class="strategy-fields">
        <div>
          <el-form-item label="排班模式">
            <el-radio-group v-model="form.uniformMode" class="mode-options">
              <el-radio :value="false">各周独立排班</el-radio>
              <el-radio :value="true">各周排班相同</el-radio>
            </el-radio-group>
            <span class="hint">{{ form.uniformMode ? "按整个周期的课程占用生成一份统一安排。" : "按每周课表分别计算可用班次。" }}</span>
          </el-form-item>
          <el-form-item label="课程占用">
            <el-checkbox v-model="form.countTheory">理论课计入占用</el-checkbox>
            <el-checkbox v-model="form.countExperiment">实验课计入占用</el-checkbox>
          </el-form-item>
        </div>
        <div>
          <el-form-item label="候选策略">
            <el-select v-model="form.candidateStrategy" class="rule-select">
              <el-option v-for="strategy in CANDIDATE_STRATEGIES" :key="strategy.value" :value="strategy.value" :label="strategy.label" />
            </el-select>
            <span class="hint">{{ CANDIDATE_STRATEGIES.find((strategy) => strategy.value === form.candidateStrategy)?.hint }}。</span>
          </el-form-item>
          <el-form-item label="每日均衡排班">
            <el-switch v-model="form.balanceDaily" />
            <span class="hint">在符合排班约束时，优先改善无人值班的工作日。</span>
          </el-form-item>
        </div>
      </div>
    </el-card>

    <div class="rule-actions">
      <el-button @click="resetDefaults">恢复默认</el-button>
      <el-button type="primary" :loading="saving" @click="save">保存规则</el-button>
    </div>
  </el-form>
</template>

<style scoped>
.rules-warning { margin-bottom: 12px; }
.rules {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  align-items: start;
  gap: 14px;
  max-width: 1050px;
}
.rule-panel h2 { margin: 0; font-size: 15px; }
.rule-panel :deep(.el-form-item:last-child) { margin-bottom: 0; }
.rule-panel :deep(.el-form-item__label) { font-weight: 650; }
.rule-panel :deep(.el-form-item__content) { line-height: 1.5; }
.paired-inputs { display: flex; align-items: center; gap: 7px; }
.paired-inputs :deep(.el-input-number) { width: clamp(70px, 10vw, 95px); }
.hint { width: 100%; margin-top: 5px; color: var(--crsm-muted); font-size: 12px; }
.workdays { display: flex; flex-wrap: wrap; gap: 5px; }
.workdays :deep(.el-checkbox-button__inner) { padding-inline: 9px; border: 1px solid var(--el-border-color); border-radius: 6px; }
.workdays :deep(.is-checked .el-checkbox-button__inner) {
  background: var(--crsm-accent-soft);
  border-color: #b8c7eb;
  color: var(--el-color-primary-dark-2);
  box-shadow: none;
}
.sections { width: 100%; }
.section-row {
  display: grid;
  grid-template-columns: minmax(65px, 104px) minmax(62px, 88px) auto minmax(62px, 88px) auto;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
}
.section-row :deep(.el-input-number) { width: 100%; }
.strategy-panel, .rule-actions { grid-column: 1 / -1; }
.strategy-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.mode-options { column-gap: 12px; }
.mode-options :deep(.el-radio) { margin: 0; }
.rule-select { max-width: 295px; }
.rule-actions { display: flex; justify-content: flex-end; }
@media (max-width: 745px) {
  .rules, .strategy-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>
