<script setup lang="ts">
import { ref, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { InfoFilled, Odometer, User, Reading, Setting, Calendar, Box, QuestionFilled } from '@element-plus/icons-vue'
import HelpDrawer from '../components/HelpDrawer.vue'
import { APP_META } from '../meta'

const route = useRoute()
const helpVisible = ref(false)
const aboutVisible = ref(false)
const main = ref<HTMLElement>()
watch(() => route.path, () => main.value?.scrollTo(0, 0))
const navigation = [
  { to: '/', label: '仪表盘', icon: Odometer },
  { to: '/assistants', label: '助理管理', icon: User },
  { to: '/courses', label: '课程表管理', icon: Reading },
  { to: '/config', label: '排班配置', icon: Setting },
  { to: '/schedule', label: '排班表', icon: Calendar },
  { to: '/data', label: '数据管理', icon: Box },
]
</script>

<template>
  <el-container class="layout">
    <el-aside class="aside">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true"><span v-for="i in 4" :key="i" /></div>
        <div class="brand-text rail-label">
          <div class="brand-name">行政办助理排班</div>
          <div class="brand-sub">CRSM</div>
        </div>
      </div>
      <nav aria-label="主导航" class="menu">
        <RouterLink v-for="item in navigation" :key="item.to" :to="item.to" :title="item.label" class="menu-link">
          <el-icon aria-hidden="true"><component :is="item.icon" /></el-icon>
          <span class="rail-label">{{ item.label }}</span>
        </RouterLink>
      </nav>
      <div class="aside-footer">
        <button type="button" class="menu-link about-link" title="关于系统" @click="aboutVisible = true">
          <el-icon aria-hidden="true"><InfoFilled /></el-icon>
          <span class="rail-label">关于系统</span>
        </button>
      </div>
    </el-aside>
    <main ref="main" class="main">
      <header class="page-header">
        <div class="header-inner">
          <h1 class="page-title">{{ route.meta.title }}</h1>
          <div class="header-actions">
            <span class="local-status" title="数据仅存本机">本机存储</span>
            <el-button :icon="QuestionFilled" @click="helpVisible = true">使用帮助</el-button>
          </div>
        </div>
      </header>
      <div class="route-content"><router-view /></div>
    </main>
  </el-container>

  <HelpDrawer v-model="helpVisible" />

  <el-dialog v-model="aboutVisible" title="关于系统" width="440px" :append-to-body="true">
    <div class="about">
      <div class="about-name">
        {{ APP_META.name }}（{{ APP_META.shortName }}）
        <el-tag size="small" class="about-version">{{ APP_META.version }}</el-tag>
      </div>
      <el-descriptions :column="1" border size="small">
        <el-descriptions-item label="版本">{{ APP_META.version }}</el-descriptions-item>
        <el-descriptions-item label="作者">{{ APP_META.author }}</el-descriptions-item>
        <el-descriptions-item label="GitHub">
          <a
            v-if="APP_META.repository"
            :href="APP_META.repository"
            target="_blank"
            rel="noopener"
          >{{ APP_META.repository }}</a>
          <span v-else class="about-muted">待填写（占位）</span>
        </el-descriptions-item>
        <el-descriptions-item label="简介">{{ APP_META.description }}</el-descriptions-item>
        <el-descriptions-item label="运行环境">Windows 10+（WebView2）· 数据仅存本机</el-descriptions-item>
      </el-descriptions>
    </div>
    <template #footer>
      <el-button type="primary" @click="aboutVisible = false">关闭</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.layout {
  --workspace-gutter: clamp(16px, 2.75vw, 40px);
  height: 100vh;
}
.aside {
  --el-aside-width: 210px;
  display: flex;
  flex-direction: column;
  background: var(--crsm-rail);
  padding: 0 12px;
  box-sizing: border-box;
}
.brand {
  display: flex;
  align-items: center;
  gap: 11px;
  margin: 0 2px 15px;
  padding: 20px 6px 17px;
  border-bottom: 1px solid #344761;
  color: #fff;
}
.brand-mark {
  width: 37px;
  height: 37px;
  border-radius: 9px;
  display: grid;
  grid-template-columns: repeat(2, 7px);
  grid-template-rows: repeat(2, 7px);
  place-content: center;
  gap: 3px;
  background: #dce6ff;
  flex: none;
}
.brand-mark span { background: #4561a6; border-radius: 2px; }
.brand-mark span:nth-child(2) { background: #8096d2; }
.brand-mark span:nth-child(3) { background: #a5b5e0; }
.brand-name { font-weight: 650; font-size: 14px; line-height: 1.4; }
.brand-sub { color: #b6c8e4; font-size: 12px; margin-top: 3px; }
.menu {
  display: grid;
  gap: 4px;
}
.menu-link {
  position: relative;
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 41px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: 7px;
  color: #c7d5e9;
  font: inherit;
  font-size: 13px;
  text-decoration: none;
  white-space: nowrap;
}
.menu-link .el-icon { font-size: 17px; flex: none; }
.menu-link:hover { color: #fff; background: #263c57; }
.menu-link:focus-visible { outline-color: #b4caff; outline-offset: 1px; }
.menu-link.router-link-exact-active {
  color: #fff;
  background: #324b70;
  border-color: #405b82;
  font-weight: 650;
}
.menu-link.router-link-exact-active::before {
  content: '';
  position: absolute;
  left: 0;
  inset-block: 10px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: #b7caff;
}
.aside-footer { margin-top: auto; padding: 12px 0; }
.about-link { width: 100%; background: transparent; cursor: pointer; }
.main { flex: 1; min-width: 0; overflow: auto; background: var(--el-bg-page); }
.page-header {
  background: var(--crsm-surface);
  border-bottom: 1px solid var(--crsm-line);
}
.header-inner, .route-content {
  max-width: 1540px;
  margin-inline: auto;
  padding-inline: var(--workspace-gutter);
}
.header-inner, .header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}
.header-inner {
  justify-content: space-between;
  min-height: 73px;
}
.route-content { padding-block: var(--workspace-gutter) 32px; }
.page-title {
  font-size: clamp(21px, 2.25vw, 27px);
  font-weight: 720;
  line-height: 1.25;
  color: var(--crsm-ink);
  margin: 0;
}
.local-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--crsm-muted);
  white-space: nowrap;
}
.local-status::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: #3b9277; }
.about-name {
  font-weight: 600;
  margin-bottom: 10px;
}
.about-version { margin-left: 6px; }
.about-muted { color: var(--el-text-color-secondary); }
.about a { overflow-wrap: anywhere; }

@media (max-width: 980px) {
  .aside { --el-aside-width: 64px; padding-inline: 8px; }
  .brand { justify-content: center; margin-inline: 0; padding-inline: 0; }
  .menu-link { justify-content: center; padding-inline: 0; }
  .rail-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
}
@media (max-width: 500px) {
  .layout { flex-direction: column; }
  .aside { --el-aside-width: 100%; flex-direction: row; justify-content: space-between; gap: 5px; }
  .brand { display: none; }
  .menu { grid-template-columns: repeat(6, minmax(0, 1fr)); flex: 1; gap: 2px; }
  .menu-link { min-height: 35px; }
  .aside-footer { padding: 0; margin: 0; }
  .about-link { width: 32px; }
  .header-inner { min-height: 59px; }
  .local-status { display: none; }
}
</style>
