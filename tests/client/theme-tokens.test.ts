import { expect, it } from 'vitest'
import { withoutComments } from '../without-comments.js'
import { must } from '../support/fixture.js'
import { clientSources, clientStyleSources } from '../support/source-scan.js'

/**
 * 宿主设计 token 词表守卫（防「引用了宿主根本不存在的 token」这类静默失败）：不存在的别名
 * 不报错、只静默落回硬编码 fallback，深浅两态都不跟随宿主（深色模式会因此失效）。
 * 本词表是宿主 token 名的冻结快照，家就在这个文件里（不依赖宿主安装路径）；宿主契约改名时
 * 随发布物更新本词表——那是契约变了的信号。光/暗两套同名，故一份名单够用。
 * 收录口径是宿主**主题样式表**里的真名；宿主检查器给出的 token 目录是公开子集，不能当全集用
 * （拿子集当分母会把真 token 全判成违规），所以词表比那份目录宽是正常的。
 * 新增 token 前先在宿主发布物里核实真名（核实经过不入库，词表本身就是结论）。
 */
const HOST_TOKENS = new Set<string>([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-bg-mask-1',
  '--dsw-alias-bg-mask-2',
  '--dsw-alias-bg-mask-3',
  '--dsw-alias-bg-mask-drop',
  '--dsw-alias-bg-mask-photo',
  '--dsw-alias-bg-module-platform',
  '--dsw-alias-bg-multi-select',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-border-inverted',
  '--dsw-alias-border-inverted2',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l2-darkmode-thin',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-l4',
  '--dsw-alias-brand-primary',
  '--dsw-alias-brand-primary-invert',
  '--dsw-alias-brand-primary-new-colorprimary-new-color',
  '--dsw-alias-brand-text',
  '--dsw-alias-button-contrast-fill',
  '--dsw-alias-button-elevated-fill',
  '--dsw-alias-button-floating-fill',
  '--dsw-alias-button-floating-hover',
  '--dsw-alias-button-ghost-active-border',
  '--dsw-alias-button-ghost-active-fill',
  '--dsw-alias-button-ghost-active-hover',
  '--dsw-alias-button-info-fill',
  '--dsw-alias-button-info-hover',
  '--dsw-alias-button-primary-dimmed',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-button-primary-hover',
  '--dsw-alias-button-tool-bar-fill',
  '--dsw-alias-button-tool-bar-fill-invisible',
  '--dsw-alias-button-tool-bar-hover',
  '--dsw-alias-interactive-bg-active',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-hover-accent',
  '--dsw-alias-interactive-bg-hover-danger',
  '--dsw-alias-interactive-bg-hover-solid',
  '--dsw-alias-label-caption',
  '--dsw-alias-label-dimmed',
  '--dsw-alias-label-on-color',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-primary-bluish',
  '--dsw-alias-label-primary-dimmed',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-primary-inverted',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-link',
  '--dsw-alias-markdown-citation',
  '--dsw-alias-markdown-code-block',
  '--dsw-alias-markdown-code-block-banner',
  '--dsw-alias-markdown-code-segment-selected',
  '--dsw-alias-markdown-code-segment-unselected',
  '--dsw-alias-markdown-inline-code',
  '--dsw-alias-markdown-placeholder',
  '--dsw-alias-markdown-tag',
  '--dsw-alias-scrollbar-bg-l1',
  '--dsw-alias-scrollbar-bg-l2',
  '--dsw-alias-scrollbar-hover-l1',
  '--dsw-alias-scrollbar-hover-l2',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-state-business-tertiary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-error-secondary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-success-secondary',
  '--dsw-alias-state-success-tertiary',
  '--dsw-alias-state-warn-label',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-warn-secondary',
  '--dsw-alias-state-warn-tertiary',
  '--dsw-alias-toast-bg',
  '--dsw-alias-tooltip-bg',
  '--dsw-alias-tooltip-key-bg',
  '--dsw-alias-tooltip-label',
  '--dsw-specific-bubble',
  '--dsw-specific-bubble-highlight',
  '--dsw-specific-input-major',
  '--dsw-specific-login-input',
  '--dsw-specific-menu',
  '--dsw-specific-selector',
  '--dsw-specific-sidebar-fill',
  '--dsw-specific-sidebar-nav-item-active',
  '--dsw-specific-sidebar-nav-item-active-accent',
  '--dsw-specific-sidebar-nav-item-hover',
  '--dsw-specific-tip',
  '--dsw-elevation-panel',
  '--dsw-elevation-prominent',
  '--dsw-elevation-soft',
  '--dsw-elevation-stroke',
  '--dsw-elevation-stroke-color',
  '--dsw-focus-ring-color',
  '--dsw-focus-ring-width',
  '--dsw-font-family',
  '--dsw-menu-backdrop-filter',
  '--dsw-menu-surface-fill',
  '--dsw-radius-xs',
  '--dsw-radius-sm',
  '--dsw-radius-md',
  '--dsw-radius-lg',
  '--dsw-radius-xl',
  '--dsw-radius-panel',
  '--dsw-shadow-lv1',
  '--dsw-shadow-lv2',
  '--dsw-shadow-lv3',
  '--dsw-static-amber-100',
  '--dsw-static-amber-400',
  '--dsw-static-amber-500',
  '--dsw-static-amber-600',
  '--dsw-static-amber-900',
  '--dsw-static-blue-100',
  '--dsw-static-blue-300',
  '--dsw-static-blue-400',
  '--dsw-static-blue-450',
  '--dsw-static-blue-50',
  '--dsw-static-blue-500',
  '--dsw-static-blue-50p',
  '--dsw-static-blue-600',
  '--dsw-static-blue-75',
  '--dsw-static-blue-800',
  '--dsw-static-blue-900',
  '--dsw-static-blue-950',
  '--dsw-static-deepseek-100',
  '--dsw-static-deepseek-200',
  '--dsw-static-deepseek-300',
  '--dsw-static-deepseek-400',
  '--dsw-static-deepseek-450',
  '--dsw-static-deepseek-50',
  '--dsw-static-deepseek-500',
  '--dsw-static-deepseek-600',
  '--dsw-static-deepseek-700-delete',
  '--dsw-static-deepseek-800',
  '--dsw-static-deepseek-900',
  '--dsw-static-green-100',
  '--dsw-static-green-400',
  '--dsw-static-green-500',
  '--dsw-static-green-900',
  '--dsw-static-neutral-00',
  '--dsw-static-neutral-100',
  '--dsw-static-neutral-1000',
  '--dsw-static-neutral-150',
  '--dsw-static-neutral-200',
  '--dsw-static-neutral-250',
  '--dsw-static-neutral-300',
  '--dsw-static-neutral-400',
  '--dsw-static-neutral-50',
  '--dsw-static-neutral-500',
  '--dsw-static-neutral-550',
  '--dsw-static-neutral-600',
  '--dsw-static-neutral-700',
  '--dsw-static-neutral-800',
  '--dsw-static-neutral-850',
  '--dsw-static-neutral-900',
  '--dsw-static-neutral-bluish-00',
  '--dsw-static-neutral-bluish-100',
  '--dsw-static-neutral-bluish-1000',
  '--dsw-static-neutral-bluish-150',
  '--dsw-static-neutral-bluish-200',
  '--dsw-static-neutral-bluish-300',
  '--dsw-static-neutral-bluish-400',
  '--dsw-static-neutral-bluish-50',
  '--dsw-static-neutral-bluish-500',
  '--dsw-static-neutral-bluish-60',
  '--dsw-static-neutral-bluish-600',
  '--dsw-static-neutral-bluish-700',
  '--dsw-static-neutral-bluish-75',
  '--dsw-static-neutral-bluish-750',
  '--dsw-static-neutral-bluish-800',
  '--dsw-static-neutral-bluish-850',
  '--dsw-static-neutral-bluish-875',
  '--dsw-static-neutral-bluish-900',
  '--dsw-static-neutral-bluish-950',
  '--dsw-static-red-100',
  '--dsw-static-red-400',
  '--dsw-static-red-50',
  '--dsw-static-red-500',
  '--dsw-static-red-600',
  '--dsw-static-red-900',
])

// 只校验变量引用的完整性，不约束变量名、视觉值或组件选择器。
it('插件与宿主的主题变量引用都能解析', () => {
  const sources = [...clientSources(), ...clientStyleSources()].map(({ file, text }) => ({
    file,
    text: withoutComments(text),
  }))
  const known = new Set(HOST_TOKENS)
  // 宿主在 body 上另行提供的用户代码字体，不属于主题色词表。
  known.add('--ds-font-family-code')
  for (const { text } of sources) {
    for (const m of text.matchAll(/(--novel-[\w-]+)\s*:/g)) known.add(must(m[1], '变量定义'))
  }
  const unresolved: string[] = []
  for (const { file, text } of sources) {
    for (const m of text.matchAll(/var\(\s*(--(?:novel|dsw|ds)-[\w-]+)/g)) {
      const name = must(m[1], '变量引用')
      if (!known.has(name)) unresolved.push(file + ' ' + name)
    }
  }
  expect(unresolved).toEqual([])
})

it('视图不内联配色，纸张与字色预设由偏好层提供', () => {
  const presetFiles = new Set(['app/util.ts', 'reader/prefs-ui.ts', 'app/store.ts'])
  const inline: string[] = []
  for (const { file, text } of clientSources()) {
    if (presetFiles.has(file)) continue
    if (/#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|color-mix)\s*\(/.test(withoutComments(text))) inline.push(file)
  }
  expect(inline).toEqual([])
})
