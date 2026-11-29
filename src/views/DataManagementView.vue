<script setup lang="ts">
/**
 * 数据管理页（S5 第三片 / FE-19/20，2026-10-26）：版本化备份导出与受控恢复。
 *
 * 备份 = 单个 JSON 文件（含助理/课程/排班/快照/规则配置），完整备份含
 * 个人资料（姓名/学号/电话/QQ/班级）——界面明确标注；不含原始课表 xlsx。
 * 恢复 = 校验（版本/摘要/唯一键/引用）→ 展示范围与数量 → 确认 → 当前数据先存
 * 独立恢复副本 → 单事务整体替换 → 重载校验。失败原数据保持。
 */
import { ref } from 'vue'
import { Download, UploadFilled } from '@element-plus/icons-vue'
import { createBackup, restoreBackup, validateBackup, type BackupValidation } from '../db/backupService'
import { isTauri, saveJson } from '../platform/fileAccess'

const exporting = ref(false)
const restoring = ref(false)
const restoreInput = ref<HTMLInputElement>()

/** 校验摘要 + 确认对话框状态 */
const pendingJson = ref('')
const pendingValidation = ref<BackupValidation | null>(null)
const confirmVisible = ref(false)

async function doBackup() {
  exporting.value = true
  try {
    const b = await createBackup()
    const bytes = new TextEncoder().encode(b.json)
    const saved = await saveJson(b.filename, bytes)
    if (saved) {
      ElMessage.success(
        b.summary.includesPersonalInfo
          ? `已保存 ${b.filename}（含个人资料：姓名/学号/联系方式等，请妥善保管）`
          : `已保存 ${b.filename}`,
      )
      return
    }
    if (isTauri) return // 用户取消另存为——不提示成功
    // 浏览器回退：直接下载
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = b.filename
    a.click()
    URL.revokeObjectURL(url)
    ElMessage.success(`已生成 ${b.filename}${b.summary.includesPersonalInfo ? '（含姓名/学号/联系方式等个人资料，请妥善保管）' : ''}`)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '备份失败')
  } finally {
    exporting.value = false
  }
}

async function onRestoreFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const json = await file.text()
    const v = validateBackup(json)
    if (!v.ok) {
      ElMessage.error(`备份文件无法使用：${v.errors.join('；')}`)
      return
    }
    pendingJson.value = json
    pendingValidation.value = v
    confirmVisible.value = true
  } catch (err) {
    // 兜底：任何未预料的解析异常都不应静默（自查修复 2026-10-26）
    ElMessage.error(err instanceof Error ? `无法读取备份文件：${err.message}` : '无法读取备份文件')
  }
}

async function doRestore() {
  restoring.value = true
  try {
    const r = await restoreBackup(pendingJson.value)
    confirmVisible.value = false
    ElMessage.success(
      `已恢复：${r.recovered.assistants} 名助理、${r.recovered.courses} 条课程、${r.recovered.dutySchedule} 条排班（当前数据已另存恢复副本 #${r.recoveryBackupId}）`,
    )
    // 全量数据已替换——整页重载让所有视图基于新数据重建
    setTimeout(() => window.location.reload(), 800)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '恢复失败（原数据未受影响）')
  } finally {
    restoring.value = false
  }
}
</script>

<template>
  <el-card>
    <template #header><h2 class="data-title">备份与恢复</h2></template>
    <div class="data-options">
      <section class="data-option">
        <el-icon class="data-icon" aria-hidden="true"><Download /></el-icon>
        <div class="data-copy">
          <h3>保存本机数据</h3>
          <p>将助理资料、课程、排班、快照和规则保存为一个 JSON 文件，便于留存或换机。</p>
        </div>
        <el-button type="primary" :loading="exporting" @click="doBackup">导出备份</el-button>
      </section>
      <section class="data-option">
        <el-icon class="data-icon restore-icon" aria-hidden="true"><UploadFilled /></el-icon>
        <div class="data-copy">
          <h3>恢复历史数据</h3>
          <p>选择已有 JSON 备份，核对内容后替换本机数据。系统会先保留一份恢复副本。</p>
        </div>
        <input ref="restoreInput" type="file" accept=".json" hidden @change="onRestoreFile" />
        <el-button :loading="restoring" @click="restoreInput?.click()">从备份恢复…</el-button>
      </section>
    </div>
    <p class="backup-note">备份包含助理个人资料，请妥善保管。原始课表文件需另行保存。</p>

    <el-dialog v-model="confirmVisible" title="确认恢复备份" width="520px">
      <template v-if="pendingValidation?.summary">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="助理">{{
            pendingValidation.summary.counts.assistants
          }}</el-descriptions-item>
          <el-descriptions-item label="课程">{{
            pendingValidation.summary.counts.courses
          }}</el-descriptions-item>
          <el-descriptions-item label="排班记录">{{
            pendingValidation.summary.counts.dutySchedule
          }}</el-descriptions-item>
          <el-descriptions-item label="命名快照">{{
            pendingValidation.summary.counts.scheduleSnapshots
          }}</el-descriptions-item>
          <el-descriptions-item label="备份时间" :span="2">{{
            new Date(pendingValidation.summary.exportedAt).toLocaleString()
          }}</el-descriptions-item>
        </el-descriptions>
        <el-alert
          :type="pendingValidation.summary.includesPersonalInfo ? 'warning' : 'info'"
          :closable="false"
          style="margin-top: 10px"
          :title="
            pendingValidation.summary.includesPersonalInfo
              ? '该备份包含个人资料（姓名/学号/联系方式等）'
              : '未检测到助理个人资料，请仍妥善保管备份文件'
          "
        />
        <div class="hint-b">
          恢复将<b>整体替换</b>当前全部业务数据；当前数据会先另存为恢复副本（最多保留 5 份）；
          撤销/重做链将重置。两台电脑通过备份交接后即为独立副本，不会自动同步。
        </div>
      </template>
      <template #footer>
        <el-button @click="confirmVisible = false">取消</el-button>
        <el-button type="warning" :loading="restoring" @click="doRestore">确认恢复</el-button>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.data-title, .data-copy h3 { margin: 0; font-size: 15px; }
.data-options { display: grid; }
.data-option {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  padding: 15px 0;
}
.data-option + .data-option { border-top: 1px solid var(--crsm-line); }
.data-icon { width: 40px; height: 40px; border-radius: 8px; background: var(--crsm-accent-soft); color: var(--el-color-primary); font-size: 20px; }
.restore-icon { background: #edf1f5; color: #4f6277; }
.data-copy p { margin: 4px 0 0; font-size: 13px; color: var(--crsm-muted); }
.backup-note { margin: 10px 0 0; padding: 11px 13px; border-radius: 7px; background: #f3f6fa; color: var(--crsm-muted); font-size: 12px; }
@media (max-width: 520px) {
  .data-option { grid-template-columns: auto minmax(0, 1fr); }
  .data-option :deep(.el-button) { grid-column: 2; justify-self: start; }
}
.hint-b {
  margin-top: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.8;
}
</style>
