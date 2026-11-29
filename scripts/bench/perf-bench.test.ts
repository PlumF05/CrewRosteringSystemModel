import { it } from 'vitest'

it('排班与终态评价不超过 5 秒、方案合法，样例解析不超过 3 秒', async () => {
  await import('./perf-bench')
})
