import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";

import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
    vue(),
    // S6/FE-22：Element Plus 按需引入——模板里的 el-* 组件与 ElMessage 等 API
    // 只打包实际用到的部分（此前全量进首屏，入口 ~1MB）。生成的
    // 生成的声明随仓库保存，首次运行构建也能先通过类型检查。
    AutoImport({ dts: "src/types/auto-imports.d.ts", resolvers: [ElementPlusResolver()] }),
    Components({ dts: "src/types/components.d.ts", resolvers: [ElementPlusResolver()] }),
  ],

  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // 单独打包旧格式编码表，随 Excel 操作按需加载，保留原有解析兼容性。
              name: "xlsx-codepages",
              test: /[\\/]node_modules[\\/]xlsx-js-style[\\/]dist[\\/]cpexcel\.js$/,
            },
          ],
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
