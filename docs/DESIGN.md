---
version: alpha
name: Locus · 空间情境智能体
description: 高德地图之上的单文件空间情境智能体。纸白底、品牌墨字、松绿强调；UI 是地图的注脚，不是主角。
colors:
  ink: "#1B1F1A"
  solid: "#1B1F1A"
  primary: "#1B1F1A"
  secondary: "#4A504A"
  tertiary: "#6C726C"
  muted: "#A8ADA6"
  line: "#E4E2DC"
  line-soft: "#F0EEE9"
  paper: "#FAFAF8"
  surface: "#FFFFFF"
  surface-2: "#FAFAF8"
  surface-3: "#FBFAF6"
  surface-4: "#F2F0EA"
  accent: "#2F6B57"
  accent-soft: "#E9F0EC"
  accent-line: "#CFE0D7"
  warn: "#C4663A"
  warn-fg: "#9C4C25"
  warn-soft: "#FBF2EC"
  on-fill: "#FFFFFF"
  stage-bg: "#EDEDEA"
  light:
    ink: "#1B1F1A"
    ink-2: "#4A504A"
    surface: "#FFFFFF"
  dark:
    ink: "#E8EDE9"
    ink-2: "#BEC9C3"
    surface: "#1A2632"
    paper: "#111A23"
    accent: "#2F8064"
    accent-fg: "#7FD3B0"
typography:
  caption:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif'
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 11.5px
    fontWeight: 400
    lineHeight: 1.45
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 12.5px
    fontWeight: 400
    lineHeight: 1.6
  answer:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.72
  input:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 13.5px
    fontWeight: 400
    lineHeight: 1.62
  heading:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1.4
  title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif'
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.35
  mono:
    fontFamily: '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, monospace'
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: 6px
  DEFAULT: 8px
  lg: 12px
  composer: 18px
spacing:
  xs: 4px
  sm: 8px
  md: 10px
  lg: 14px
  xl: 16px
  card-padding: 15px
  bar-gap: 16px
  log-gap: 10px
  unit: 8px
motion:
  fast:
    duration: 130ms
    timingFunction: ease
  base:
    duration: 200ms
    timingFunction: cubic-bezier(.22,.61,.36,1)
  enter:
    duration: 240ms
    timingFunction: cubic-bezier(.22,.61,.36,1)
components:
  button:
    backgroundColor: "{colors.solid}"
    textColor: "{colors.on-fill}"
    rounded: "{rounded.DEFAULT}"
    height: 40px
    typography: "{typography.label}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-fill}"
    rounded: "{rounded.DEFAULT}"
    height: 40px
  composer:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.composer}"
    padding: "{spacing.card-padding}"
    typography: "{typography.input}"
  chat-bubble-ai:
    textColor: "{colors.ink}"
    typography: "{typography.answer}"
    width: 65ch
  chat-bubble-me:
    backgroundColor: "{colors.surface-4}"
    rounded: "{rounded.DEFAULT}"
  link:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
  panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.secondary}"
  divider:
    backgroundColor: "{colors.line}"
    height: 1px
  inner-divider:
    backgroundColor: "{colors.line-soft}"
    height: 1px
  input-field:
    backgroundColor: "{colors.surface-2}"
    rounded: "{rounded.sm}"
    typography: "{typography.input}"
  context-strip:
    backgroundColor: "{colors.surface-3}"
    textColor: "{colors.tertiary}"
    typography: "{typography.body}"
  scope-dot-out:
    backgroundColor: "{colors.warn}"
    width: 6px
    height: 6px
  accent-chip:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.accent}"
    rounded: "{rounded.sm}"
    typography: "{typography.caption}"
  composer-focus:
    backgroundColor: "{colors.accent-line}"
    height: 1px
  warn-note:
    backgroundColor: "{colors.warn-soft}"
    textColor: "{colors.warn-fg}"
    rounded: "{rounded.sm}"
    typography: "{typography.caption}"
  map-stage:
    backgroundColor: "{colors.stage-bg}"
  caption:
    textColor: "{colors.muted}"
    typography: "{typography.caption}"
  light-panel:
    backgroundColor: "{colors.light.surface}"
    textColor: "{colors.light.ink}"
  light-caption:
    textColor: "{colors.light.ink-2}"
    typography: "{typography.caption}"
  night-panel:
    backgroundColor: "{colors.dark.paper}"
    textColor: "{colors.dark.ink-2}"
  night-card:
    backgroundColor: "{colors.dark.surface}"
    textColor: "{colors.dark.ink}"
  night-accent:
    backgroundColor: "{colors.dark.accent}"
    textColor: "{colors.on-fill}"
  night-focus-ring:
    backgroundColor: "{colors.dark.paper}"
    textColor: "{colors.dark.accent-fg}"

---

## Overview

Locus 是一张能对话的地图：左侧清单、中间高德底图、贴底的输入栏，地点信息卡与对话栏共用同一套纸面语言。气质接近一册随身携带的纸质地图册——克制、实用、可查证，不抢地图的视觉重心。

参照物是「地图册的页边注」而不是「SaaS 仪表盘」：白纸底、墨色文字、单一松绿作为交互信号，灰阶只用来分层。所有 UI 都是地图的注脚，任何装饰性发光、渐变、玻璃质感都与这个定位冲突。

产品有明暗两套主题（极夜蓝），但主题切换只重定义语义变量值，不产生第二套组件样式。所有尺寸走 8px 节奏的近似网格，卡片圆角 18px 独立成档，比小控件大方但不显软。

## Colors

- **Primary / 品牌墨 (#1B1F1A)**：标题、核心文本、实心按钮填充。刻意不是纯黑，避免与纸白底产生过硬的切边。
- **Secondary (#4A504A) / Tertiary (#6C726C) / Muted (#A8ADA6)**：三级灰阶，分别给次要正文、说明文字、图标与占位符。
- **Accent / 松绿 (#2F6B57)**：唯一的交互信号色——作用域点、可点文字、任务条完成态、选中态。不要扩展成第二套强调色。
- **Warn (#C4663A)**：只报错与数字缺席原因，不做强调按钮。
- **Line (#E4E2DC) / Line-soft (#F0EEE9)**：卡片描边与内部分隔；1px，不用阴影代替结构线。
- **Surface 系列**：`--surface` 到 `--surface-5` 由白到浅米，供面板、输入常态、上下文条、我方气泡、code 标签依次取用；极夜蓝在 `body.theme-night` 里整体覆盖这些值，字色也随之反转，禁止逐条写 `body.theme-night .xxx` 补丁。
- 文字与底色对比度须满足 WCAG AA 4.5:1；`--accent-fg` 是深色主题下给「强调色作文字」单独提亮的变量，不要用 `--accent` 在深底上写字。

## Typography

系统字体族一族走天下（`-apple-system / PingFang SC`），另有等宽族只给坐标读数、code 标签与编号——**总族数封顶 2**，不要为价格、计时、计数再加第三种字体；需要对齐数字时用 `font-variant-numeric: tabular-nums`。

字号档位固定为 11 / 11.5 / 12.5 / 13.5 / 14 / 16px，另有 13px 专门给 AI 回答正文。层级靠字重（400 / 600）、字色与留白区分，不要发明 20–24px 的中间档。首屏不出现小于 13px 的正文；11–11.5px 只给角标、元数据和计数。

中文正文行长控制在 65ch 以内，行高 1.6–1.72；加粗用 600，与常规 400 拉开但不换成黑体重。UI 标签用句首大写句式，不用全大写微标签与字距拉伸。

## Layout & Spacing

桌面为三区栅格：侧栏 / 地图舞台 / 浮层信息卡；窄屏（≤820px）侧栏折到上方、高度不超过 52dvh。底部输入栏居中，宽度 `min(720px, calc(100% - 24px))`（≥1280px 时）；消息卡与输入卡之间留 `--log-gap: 10px`，输入卡离底 `--bar-gap: 16px`。

`--bar-h` 是折叠态输入栏的高度基准，比例尺与地图 logo 靠它避让；栏内加减行时只改这一处，别把避让值散进各自选择器。间距取自 8px 节奏近似值（4 / 8 / 10 / 14 / 15 / 16px），卡片内边距 14–15px。

## Shapes

三档圆角：小标签 6px、按钮与输入 8px、浮层卡片 12px；消息卡与输入卡共用 18px 独立档，因为大卡按 12px 会显方。**不用 999px 胶囊**做按钮，图标一律线性、stroke 宽度与端点统一，不与圆角档位打架。

## Motion & Micro-interaction

动效只服务状态变化，不做表演：hover / focus 类 130ms，卡片入场 200–240ms，缓动 `cubic-bezier(.22,.61,.36,1)`。入场动画落在卡片这个 flex 子项上而不是整条栏上，位移不影响栏的定位与量高。

尊重 `prefers-reduced-motion`：按组件逐个降级，**不要**用 `* { animation-duration:.01ms !important }` 全局一刀切——那会让某些入场动画反而更突兀；保留显隐与颜色的最终态，只去掉过程。键盘焦点框与地图瓦片不受动效降级影响。

## Voice & Content Strategy

先给结论，再给要点；中文、克制、不堆形容词。会变的事实（店名、营业、数量、当日活动）必须来自工具证据，查不到就说没查到，不要用「一般来说」「通常」糊过去。公开稳定的背景常识可以补充，但要标明不确定的部分。

不复读免责套话，不用「以官网某栏目为准」代替答案，不指向产品里不存在的功能（热力图图层、官网栏目）。涉及企业机构时给可点击的官方链接，URL 必须原样取自检索结果，禁止凭品牌名拼域名。正文不提联网、检索、收录、核验等后台过程。

## Components

- **Button**：40px 同高、8px 圆角、实心墨底白字；一组里只允许一个主按钮。
- **Composer**：18px 圆角、白底、`--shadow-md`；聚焦只把边框描深一档（`--accent-fg`），不做整卡发亮。
- **Chat bubble**：AI 回答不套气泡、限宽 65ch；我方气泡用 `--surface-4`；系统提示走独立浅底条。
- **Link**：品牌墨字 + 下划线，`target="_blank" rel="noopener noreferrer"`，只认 http/https。
- **Focus ring**：仅 `:focus-visible` 出现，2px `--accent-fg`，不加 glow、不引入蓝色。

## Do's and Don'ts

- **Don't** 用纯黑 `#000` 当文字或填充色，一律用品牌墨 `#1B1F1A`（`--ink`）。
- **Don't** 用 `focus-within` 蓝光边框 + glow；焦点只用 2px `--accent-fg` 实线描边。
- **Don't** 硬编码颜色、圆角、字号；改配色只改 `:root` 语义 token，极夜蓝只覆盖变量值。
- **Don't** 引入玻璃拟态、渐变、发光、第二套强调色或第三种字体族——与「地图册页边注」的定位冲突。
- **Don't** 把按钮做成 999px 胶囊，或让同排控件高度不一致（40px 是共同基准）。
- **Don't** 让 AI 回答正文满宽铺开（>65ch）或用 11px 级小字承载正文。
- **Don't** 在回答里指向不存在的图层、栏目或功能；不要给未经检索证据的 URL。
- **Do** 每轮只改一处、给出改前改后对比并跑回归守卫；新样式先在 `design/` 出对比稿再落主链。
