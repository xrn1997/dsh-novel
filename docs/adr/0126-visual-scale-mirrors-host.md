# 全站视觉标度对齐宿主：圆角、阴影、滚动条与焦点环都按宿主 token 取档

Status: accepted

插件的面板、浮层与阅读器各写了一套圆角 / 阴影 / 滚动条 / 焦点环字面量，摸鱼台又要与宿主的「对话流 + 文件侧栏」同观感：两套标度并排就永远对不齐，宿主换档时也没人知道该改哪一边。决定：这几族标度值改为按宿主 `--dsw-*` 标度取档，结构不动。

## 决定

1. **圆角逐档取宿主标度**：`--novel-r-*` 改读宿主 `--dsw-radius-*`，名字同序（xs / sm / md / lg / xl / panel），fallback 保留同档像素；宿主换档时只重读 fallback 一处。
2. **阴影三档取宿主阴影词表**：贴页 / 卡片浮起 / 模态分别读宿主 `--dsw-shadow-lv1`、`--dsw-shadow-lv2` 与 `--dsw-elevation-prominent`；暗层只在同一 token 上重钉本层派生值（`--novel-shadow-2`），不再另立第二套投影字面量。
3. **滚动条按宿主滚动条口径**：thumb 档位按表面高度取（基面 l1、抬升面重绑 l2），窄条宽收成宿主那一档，标准属性路径关进 `@supports not selector(::-webkit-scrollbar)`（标准属性一旦非 auto，WebKit 就丢伪元素规则）。
4. **焦点环读宿主焦点环 token**：`--novel-ring` 改读 `--dsw-focus-ring-color`（fallback 是宿主的 business 蓝），不再借 brand——宿主词表里 brand 是黑白反色主色，不是环色。
5. **视图只读局部变量**：各样式块继续只消费 `--novel-*`，标度换代不改任何规则结构、次序与几何常量。

## 边界

- 只动标度值、滚动条口径与 token 名，不动样式块的结构与几何；布局读数仍归各块与浏览器门。
- 不把宿主像素值抄成本地新标度：本地只留 fallback，宿主 token 在场时以宿主为准。
- 不为「对齐」新建第二套主题或深浅层；暗层重钉的仍是本层派生值（色与阴影），标度与焦点环两态同名、不重钉。

## 后果

- 圆角、阴影、滚动条与焦点环随宿主主题与宿主版本一起走；宿主升级后只重读 token 名与 fallback，不按记忆改像素。
- 宿主 token 缺席时退回 fallback，观感仍在；但引用不存在的宿主 token 不会报错、只会静默落 fallback——词表与引用仍由样式守卫把（`tests/client/theme-tokens.test.ts` / `tests/client/ui-system.test.tsx`）。
- 圆角与阴影**暂无几何门**：现有浏览器门量的是布局与几何，不量观感；若将来宿主换档改到结构（如滚动条宽影响可用宽度），要另补一条实测读数。

## 被否方案

- **保留本地一套标度、按视图逐个对齐**：每加一个面就要再对一次，宿主换档时逐块手改，两套标度迟早分叉。
- **把宿主像素值抄进本地 token**：抄的那一刻看似对齐，宿主换档即静默过期；抄本还会被后来者当成第二权威。
- **只改摸鱼台、不动全站**：同一插件里两套圆角与阴影，切 tab 就能看出来；维护者下次也无从判断该跟哪一套。

锚点：`src/client/styles/tokens.ts` 的 `TOKENS_CSS`；`src/client/styles/shell.ts` 的滚动条规则与 `.novel-dark` 重钉；`src/client/styles.tsx` 的 `NOVEL_CSS` 拼装；`tests/client/theme-tokens.test.ts`；`tests/client/ui-system.test.tsx`；`tests/browser/moyu-stage-layout.test.tsx`；`docs/ui-spec.md` §1。