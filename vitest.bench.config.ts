import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['scripts/perf-bench.test.ts'], environment: 'node', disableConsoleIntercept: true },
})
