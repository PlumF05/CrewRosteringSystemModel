<script setup lang="ts">
/**
 * 使用帮助侧边面板（2026-09-13 增补）。
 *
 * 入口：MainLayout 顶部的"使用帮助"按钮。内容涵盖系统功能介绍、各模块操作步骤
 * 与常见问题，分条呈现；抽屉支持关闭按钮 / ESC / 点击遮罩，关闭后回到原界面，
 * 不影响任何功能。样式沿用 Element Plus 默认风格。
 *
 * 说明内容为静态文案，集中在本组件内便于维护；若后续需要多语言或外链文档，可再抽取。
 *
 * 图文步骤：「获取课程表文件」分区内嵌操作截图与不含个人课表的查询示意图，
 * 素材位于 `src/assets/help/`，通过 ES import 引入（见下方注释的取舍说明）。
 * 截图替换方式：用同名文件覆盖即可；但 `desc` 文案引用了截图内的标注编号，
 * 若新截图的红框位置或标注编号有变化，需同步更新对应 `desc`。
 */
import { ref, watch } from "vue";

/**
 * 图片素材：从教务系统导出课程表的操作步骤（2026-09-18 增补）。
 *
 * 采用 ES import 而非 public/ 静态目录，原因有三：
 *   ① 构建期校验——文件缺失会直接导致构建失败，不会在运行时静默 404；
 *   ② 由 Vite 自动追加内容哈希，浏览器与 WebView2 的缓存可精确失效；
 *   ③ 不依赖 base / 部署路径，浏览器预览与 Tauri 桌面端表现一致。
 */
import step01 from "../assets/help/step-01-course-menu.png";
import step02 from "../assets/help/step-02-timetable-query.svg";
import step03 from "../assets/help/step-03-export-excel.png";

/** 单条图文步骤 */
interface HelpStep {
  /** 步骤标题；**不含序号**，序号由 <ol> 自动生成，避免插入 / 重排时静默失配 */
  title: string;
  /** 操作说明 */
  desc: string;
  /** 步骤要点；用于图注与图片替代文本，不含序号（序号由模板派生） */
  caption: string;
  /** 已由 Vite 处理过的图片地址 */
  src: string;
}

/**
 * 「从教务系统获取课程表文件」的三步图文流程。
 * 数组顺序即操作顺序，同时决定大图预览时的翻页顺序。
 *
 * 维护提示：`desc` 引用了截图内的标注编号（"标注 1/2/3"、"红框处"），
 * 替换截图后若标注位置或编号有变化，须同步更新对应 `desc`。
 */
const COURSE_FILE_STEPS: HelpStep[] = [
  {
    title: "打开「课程」菜单",
    desc: "登录教务系统，点击顶部「课程」（红框处）。",
    caption: "教务系统顶部导航的「课程」入口",
    src: step01,
  },
  {
    title: "查询学生课表并打印",
    desc: "依次点击「课表查询」（标注 1）、「学生课程表」（标注 2），再点「打印」（标注 3）。",
    caption: "课表查询路径与「打印」入口（操作示意）",
    src: step02,
  },
  {
    title: "导出 Excel",
    desc: "在课表查看页点击「导出 Excel」（红框处），保存 xlsx 后回到本应用导入。",
    caption: "导出 Excel，得到可导入的 xlsx",
    src: step03,
  },
];

/** 大图预览的可翻页地址列表（顺序与步骤一致，可在预览中连续浏览三张图） */
const COURSE_FILE_SRCS: string[] = COURSE_FILE_STEPS.map((s) => s.src);

/**
 * 图片预览层的 z-index —— **必须显式设置，请不要删除**。
 *
 * 依据（element-plus 2.14.5 实码核对）：
 *   · `.el-image-viewer__wrapper` 编译后的 CSS 中不含 z-index，且 `ElImageViewer`
 *     的 `zIndex` prop 没有默认值 ⇒ 不传时预览层为 `z-index: auto`；
 *   · 而抽屉经 `useDialog` → `nextZIndex()` 拿到了行内 z-index
 *     （`defaultInitialZIndex = 2000`，每打开一次浮层全局自增）。
 * 因此不设此值时，预览会被抽屉的遮罩盖住，表现为"点了图片没反应"。
 */
const PREVIEW_Z_INDEX = 3000;

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ "update:modelValue": [boolean] }>();

const visible = ref(props.modelValue);
watch(
  () => props.modelValue,
  (v) => (visible.value = v),
);

/**
 * 图片放大预览是否打开。
 *
 * 为什么需要它：Element Plus 的模态管理（`hooks/use-modal`）在**模块加载时**就于 document
 * 上注册了 keydown 监听，ESC 会关闭"模态栈顶"（此处即本抽屉），而它只调 `stopPropagation()`
 * ——不能阻止同一元素上的其它监听器；image-viewer 同样在 document 上监听 ESC 关闭自己。
 * 两者按注册顺序执行 ⇒ 不干预的话，按一次 ESC 会把预览与整个帮助面板一起关掉。
 * 解法：预览打开期间禁用抽屉的 ESC 关闭，预览关闭后自动恢复。
 */
const previewOpen = ref(false);

watch(visible, (v) => {
  // 抽屉关闭时复位，避免"预览开着 → 抽屉被关 → ESC 永久失效"的状态残留
  if (!v) previewOpen.value = false;
  emit("update:modelValue", v);
});

/** 默认只展开快速上手，其余说明按操作主题展开。 */
const activeNames = ref<string[]>(["quick"]);
</script>

<template>
  <el-drawer
    v-model="visible"
    title="使用帮助"
    direction="rtl"
    size="min(580px, 100vw)"
    :append-to-body="true"
    :close-on-press-escape="!previewOpen"
  >
    <div class="help">
      <el-collapse v-model="activeNames">
        <el-collapse-item name="quick">
          <template #title><b>快速上手</b></template>
          <ol class="steps">
            <li><b>导入课表</b>：在「课程表管理」选择教务系统导出的 xlsx，自动新增或更新助理。</li>
            <li><b>设置规则</b>：在「排班配置」设置周次、工作日、节次和人数。</li>
            <li><b>生成预览</b>：在「排班表」生成全部周方案，查看安排、缺口和变动。</li>
            <li><b>保存并导出</b>：点「写入全部周排班」，再导出单周或多周表。</li>
          </ol>
        </el-collapse-item>

        <el-collapse-item name="course-file">
          <template #title><b>获取课程表文件（3 步图示）</b></template>
          <p class="lead">点击图片放大，左右切换；按 Esc 返回。</p>
          <ol class="steps shots">
            <li v-for="(s, i) in COURSE_FILE_STEPS" :key="s.src">
              <b>{{ s.title }}</b>
              <div class="desc">{{ s.desc }}</div>
              <el-image
                class="shot"
                :src="s.src"
                :alt="s.caption"
                :preview-src-list="COURSE_FILE_SRCS"
                :initial-index="i"
                :z-index="PREVIEW_Z_INDEX"
                :preview-teleported="true"
                @show="previewOpen = true"
                @close="previewOpen = false"
              >
                <template #error>
                  <div class="shot-err">图片未加载：{{ s.caption }}</div>
                </template>
              </el-image>
              <div class="caption">图 {{ i + 1 }}　{{ s.caption }}</div>
            </li>
          </ol>
        </el-collapse-item>

        <el-collapse-item name="courses">
          <template #title><b>助理与课表</b></template>
          <ul class="items">
            <li><b>导入</b>：仅支持学院网格 xlsx。按学号归档，再次导入会替换该生课程，保留已有电话、QQ 和班级。</li>
            <li><b>批量</b>：每批最多 50 份、每份 10 MB。同批重复文件会跳过，同一学号已有成功结果时拒绝用另一份覆盖。</li>
            <li><b>查看与编辑</b>：在「查看课程表」选择助理，切换周次。实验课带标记，点击课程卡片可编辑。「全部课程」可看完整列表。</li>
            <li><b>处理冲突</b>：选中助理后查看其当前课程与已保存排班的冲突。可删除列出的冲突排班，或去排班表重新生成；无法识别的节次需先核对。</li>
            <li><b>课表状态</b>：「未导入」「待核对」者不参与自动排班。确实无课时，在「助理管理」点「确认无课」。</li>
            <li><b>上课时间暂未确定</b>：这类课程单独列出，助理可参与排班。时间确定后可重新导入最新课表。</li>
            <li><b>助理资料</b>：联系方式、个人节数在「助理管理」修改。删除助理会同时删除其课程和排班，请先导出 JSON 备份。</li>
          </ul>
        </el-collapse-item>

        <el-collapse-item name="config">
          <template #title><b>排班规则</b></template>
          <ul class="items">
            <li><b>工作时间</b>：设置周次、工作日和节次，默认周一至周五、上午 1～4 节与下午 6～9 节。</li>
            <li><b>节数与人数</b>：个人上下限按每周节数计算；个别助理可单独设置。同时段人数控制每节在岗人数。</li>
            <li><b>课程占用</b>：选择理论课、实验课是否计入占用。「各周相同」按整个周期的课程占用生成统一安排。</li>
            <li><b>修改后</b>：重新生成、检查预览，再写入；已保存的排班不会自动改动。</li>
          </ul>
        </el-collapse-item>

        <el-collapse-item name="schedule">
          <template #title><b>排班、调整与导出</b></template>
          <ul class="items">
            <li><b>生成与写入</b>：生成只产生预览；「写入全部周排班」才保存并替换对应周的旧安排。导出读取已保存的排班。</li>
            <li><b>手动调整</b>：点已写入表格，选人和目标班次，再「确认调整」。原格单人时自动选中，多人时只移动所选一人；空格可添加。</li>
            <li><b>冲突提示</b>：仅点选或关闭不会修改。业务冲突可忽略并确认，重复安排和过期数据仍会拦截；自动排班仍遵守约束。</li>
            <li><b>其他操作</b>：在「所选人员的其他操作」中锁定、解锁或移除。手调可用「撤销」「重做」；大改前可「创建快照」留存排班。</li>
            <li><b>导出</b>：单周、多周均为标准样式 Excel，按「含电话」开关输出；快照导出不含电话。所有排班工作簿均不含学号或 QQ。</li>
          </ul>
        </el-collapse-item>

        <el-collapse-item name="data">
          <template #title><b>备份与恢复</b></template>
          <ul class="items">
            <li><b>分发与备份</b>：Excel 用于打印分发；完整恢复或换机，请到「数据管理」→「导出备份」保存 JSON。</li>
            <li><b>恢复</b>：点「从备份恢复…」，核对文件与数量后确认。恢复会整体替换当前业务数据，操作前先备份。</li>
            <li><b>数据位置</b>：业务数据保存在本机，开发浏览器与桌面版分别存储。换机需导入 JSON，不会自动同步。</li>
            <li><b>保管</b>：JSON 包含助理资料，请妥善保管。清理浏览器站点数据前先备份。</li>
          </ul>
        </el-collapse-item>

        <el-collapse-item name="faq">
          <template #title><b>遇到问题</b></template>
          <ul class="faq">
            <li><b>空班次较多</b>查看预览中的缺口原因，检查助理数量、每周节数和人数要求后再生成。</li>
            <li><b>只重排几周</b>规则选「各周独立」，再到「排班表」选「增量重排」和目标周次。</li>
            <li><b>提示数据已变化</b>重新加载当前数据后再选择和保存；生成预览过期时需重新生成。</li>
          </ul>
        </el-collapse-item>
      </el-collapse>
    </div>
  </el-drawer>
</template>

<style scoped>
.help {
  padding: 0 2px;
}
.help :deep(.el-collapse-item__header) {
  min-height: 46px;
  height: auto;
  padding-inline: 10px;
  color: var(--crsm-ink);
}
.help :deep(.el-collapse-item__header.is-active) {
  background: var(--el-fill-color-lighter);
  border-radius: 7px 7px 0 0;
}
.help :deep(.el-collapse-item__content) {
  padding: 12px 12px 14px;
  font-size: 13px;
}
.steps {
  margin: 0;
  padding-left: 18px;
}
.steps li {
  margin-bottom: 8px;
  line-height: 1.7;
}
.items,
.faq {
  margin: 0;
  padding-left: 18px;
}
.items li,
.faq li {
  margin-bottom: 8px;
  line-height: 1.7;
}
.faq li b {
  display: block;
  margin-bottom: 2px;
}
/* ---------- 图文步骤（从教务系统导出课程表） ---------- */
.lead {
  margin: 0 0 10px;
  line-height: 1.7;
  color: var(--el-text-color-regular);
}
.shots > li {
  margin-bottom: 18px;
}
.shots .desc {
  margin: 2px 0 8px;
  line-height: 1.7;
}
/* 图片按容器宽度等比铺满；未约束高度 ⇒ 不会产生 object-fit 效果，故不设 fit 属性 */
.shot {
  display: block;
  width: 100%;
  min-height: 80px;
  cursor: zoom-in;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  overflow: hidden;
  background: var(--el-fill-color-lighter);
}
/* EP 默认给 __inner 的是 width:100%;height:100%；容器高度由内容决定时百分比高度会退化为
   auto。此处显式写 height:auto，让"按原图比例显示"成为明确意图，而非依赖该隐式退化 */
.shot :deep(.el-image__inner) {
  display: block;
  width: 100%;
  height: auto;
}
.caption {
  margin-top: 6px;
  text-align: center;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.shot-err {
  padding: 28px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
