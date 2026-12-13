import { configDefaults, defineConfig } from 'vitest/config'

const setupFiles = ['tests/setup.ts']

/**
 * 单一配置源：`node`（Node 端）与 `client`（jsdom）是默认门的两条腿；
 * `compat`（回放）与 `pack`（构建产物自检）需要显式选跑，免得 `pnpm test` 依赖先构建或抓取。
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          include: ['tests/**/*.test.{ts,tsx}'],
          exclude: [
            ...configDefaults.exclude,
            'tests/client/**',
            'tests/replay/**',
            'tests/bench/**',
            'tests/packaging-build.test.ts',
          ],
          benchmark: {
            include: ['tests/bench/**/*.bench.ts'],
            exclude: [...configDefaults.exclude, 'tests/bench/client-*.bench.{ts,tsx}'],
          },
          environment: 'node',
          // `tests/browser/**` 从 client 半的 `styles.tsx` 取 `NOVEL_CSS`（`.css?inline` 字符串）；
          // 不开这一档，CSS 模块会被当空模块，真浏览器几何门读到零样式后全线假红。
          css: true,
          setupFiles,
        },
      },
      {
        test: {
          name: 'client',
          include: ['tests/client/**/*.test.{ts,tsx}'],
          benchmark: {
            include: ['tests/bench/client-*.bench.{ts,tsx}'],
          },
          environment: 'jsdom',
          setupFiles,
          // 样式以 `.css?inline` 字符串进包；不开这一档 Vitest 会把 CSS 模块当空模块，
          // 断言样式的测试会读到 undefined（不是样式回归）。
          css: true,
        },
      },
      {
        test: {
          name: 'compat',
          include: ['tests/replay/**/*.test.{ts,tsx}'],
          environment: 'node',
          setupFiles,
        },
      },
      {
        test: {
          name: 'pack',
          include: ['tests/packaging-build.test.ts'],
          environment: 'node',
          setupFiles,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['e2e/**/*.test.{ts,tsx}'],
          environment: 'node',
          setupFiles,
        },
      },
    ],
  },
})
