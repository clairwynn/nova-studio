# 01 · 通知层、壳层布局、视觉细节与前端渲染

本文档覆盖 `apps/web` 与 `packages/ui` 中所有已检出的通知遮挡/重排、壳层对齐、图标、无障碍、表单输入与首包体积问题。

## 1. 通知层重构（P0 · 彻底消除遮挡、重排与丢报错）

### 1.1 现状根因

| 文件与行号 | 现状问题 | 实际影响 |
| :--- | :--- | :--- |
| `apps/web/src/lib/toast.tsx:90-94`、`apps/web/src/index.css:6-10` | `.stelaxis-toast-rail` 以普通 flex 子项渲染在 `<AppShell>` 下方，无 Portal、无 `z-index` | 每次弹/关通知都会缩放整个应用高度造成整屏重排（CLS）；任何 `Modal` / `InspectorDrawer` / `SpotlightModal` 打开时通知被完全遮盖 |
| `apps/web/src/lib/toast.tsx:79-82` | 所有级别统一 `4200ms` 自动消失，无悬停/聚焦暂停 | `error` 与 `warning` 几秒后丢失 |
| `apps/web/src/components/QuitGuardModal.tsx:191` | 停卡失败（非 409）只调 `toast('error', '停卡失败，已中止退出以防漏卡计费', msg)`，不更新 `checkError` | 涉及计费安全的关键失败被弹窗遮罩盖住且 4.2s 后消失 |
| `apps/web/src/pages/PluginsPage.tsx:81-101` | `doInstall` 抛出非回滚错误时不关闭 `upload` 弹窗 | 报错 toast 被 `upload` 弹窗遮挡 |
| `apps/web/src/lib/toast.tsx:21-25` | 队列上限 3 条；存在 3 条 error 时静默丢弃后续普通通知 | 连续操作后反馈失踪 |
| `apps/web/src/lib/toast.tsx:89` | `value={{ toast }}` 未用 `useMemo` | `items` 变更时所有 `useToast()` 消费组件全部重渲染 |
| `apps/web/src/lib/desktopBridge.ts:144-159` | 窗口聚焦时仍调用 `sendDesktopNotification`，且未授权时反复调 `requestPermission()` | 应用内已弹窗又弹系统通知（双弹） |
| `plugins/trainer-studio/src/workbench/Parameters.tsx:56` | 3s 撤销条用 `fixed z-40 bottom-24 left-1/2` | 容易压住底部参数卡片与操作区 |
| `plugins/workload-comfyui/src/ui/FleetPanel.tsx:41,96,136` | 同一动作失败同时渲染内联 `<p role="alert">` 与 `host.toast('error')` | 双重报错噪声 |

### 1.2 目标规格

1. **Portal 浮动层**：通过 `createPortal(..., document.body)` 挂载到 **`fixed top-12 right-4`**（避开 40px 顶栏），宽度 `min(360px, calc(100vw - 2rem))`，`pointer-events-none` 容器 + `pointer-events-auto` 卡片，**绝对不占文档流高度**。
2. **统一 `z-index` 层级表**（写入 `packages/ui/src/tokens.css`）：
   - 页面吸顶栏 / 悬浮操作条：`20`
   - 下拉菜单 / Popover：`40`
   - `SpotlightModal` / `Modal` / `InspectorDrawer` 栈：`100 + stackIndex * 2`（修复 `SpotlightModal.tsx:127` 的 `z-[80]` 低于 `.stelaxis-overlay` `100` 的冲突）
   - 全局通知层（Toast Portal）：`300`（永远高于所有弹窗与抽屉）
3. **分级别留存与交互**：
   - `info` / `success`：`3000ms` 自动收起；
   - `warning`：`6000ms` 自动收起，鼠标悬停或键盘聚焦期间暂停倒计时；
   - `error`：**常驻不自动消失**，直到用户点击关闭或触发同一 `subject` 的成功状态自动清除；
   - 队列拆分：`error` 最多显示 4 条（折叠超出为「还有 N 条错误 · 清空」），`info/success/warning` 独立槽位最多 2 条，**错误不得挤掉当前操作成功反馈**。
4. **弹窗内联错误契约**：
   - `QuitGuardModal.tsx:191` 停卡失败同步写入 `checkError` 并在弹窗内常驻展示；
   - `PluginsPage.tsx:81-101` 失败写入 `uploadError` 并在弹窗内显示；
   - 涉及计费安全、插件激活失败、数据删除冲突的动作一律双写「弹窗内联错误 + 通知层（仅无内联容器时）」。
5. **去重与 Context 稳定**：
   - `ToastProvider` 使用 `useMemo(() => ({ toast, dismiss }), [toast, dismiss])`；
   - `sendDesktopNotification` 仅在 `!document.hasFocus() || document.hidden` 时发送系统原生通知，且权限仅由用户在设置中显式开启时请求；
   - `Parameters.tsx:56` 3s 撤销提示改到第 2 步顶部工具栏右侧轻量内联条；
   - `FleetPanel.tsx` 移除重复报错，保留操作所在卡片的单一明确反馈；
   - 顶部状态细条仅用于 SSE 断连重连（`ShellFeedback.tsx`）。

## 2. 壳层、视觉与交互修复

| 文件与行号 | 问题 | 整改方案 |
| :--- | :--- | :--- |
| `apps/web/src/components/AppShell.tsx:246` | `<aside>` 使用 `transition-all` | 改为 `transition-[width]` 并关闭非必要重排属性 |
| `apps/web/src/components/AppShell.tsx:255` | `<nav className="... overflow-y-auto">` 不是 `flex flex-col`，`ul.mt-auto` 失效 | `<nav>` 补 `flex flex-col`，使 `插件` / `设置` 真正固定在侧栏底部 |
| `apps/web/src/components/AppShell.tsx:180` | `训练` 仍使用 `Flame` 火焰图标 | 替换为 `SlidersHorizontal` 或 `Activity` 波形/调参几何图标；保持「算力与任务」合并入口不变 |
| `packages/ui/src/tokens.css:139`、`apps/web/src/components/SpotlightModal.tsx:127` | 全屏 `backdrop-filter: blur(3px)` / `backdrop-blur-sm` 在低配核显/WebView2 上拖慢动画 | 移除全屏模糊，仅使用高对比半透明遮罩 `--stelaxis-overlay-scrim`；将 `SpotlightModal` 接入 `@stelaxis/ui` 统一 Overlay 栈 |
| `apps/web/src/components/ShellFeedback.tsx:14-38` | 监听全局 `contextmenu` 并 `preventDefault()` 拦截 `[data-stelaxis-copy]` 右键菜单；点击未跳过嵌套按钮/链接 | 移除对 `contextmenu` 的拦截，保留显式点击/键盘复制并忽略 `button/a/input` 子元素 |
| `apps/web/src/pages/SettingsPage.tsx:161,173` | `Ctrl+S` 仅在聚焦单个卡片内有效；`savingScope !== null` 禁用全部 scope 保存按钮 | 提升为页级 `Ctrl+S` 保存当前有脏改动的 scope；按钮仅按 `busy`（本 scope 正在保存）禁用 |
| `apps/web/src/pages/DashboardPage.tsx:136` | `business.isFetching ? undefined : business.data` | 改为保留上一次 `business.data`（stale-while-revalidate），仅在首次无数据时显示骨架或 `—`，消除每次 SSE 刷新闪回 `未知` |
| `plugins/provider-colab/src/ui/TopbarWidget.tsx:217-218` | 残留 `${""}` / 渲染多余字面量 `$`（如 `$1 条活跃隧道`） | 删除多余 `$`，改为 `{tunnelsCount} 条活跃隧道` |
| `packages/ui/src/schemaForm.tsx:99,111` | 数字 `<Input>` 输入中立刻强转 `+v`，吞掉负号 `-` 与小数点 `.`；布尔 `<Switch>` 无 `aria-label`，`<label>` 无 `htmlFor` | 数字输入保留本地原始字符串草稿，仅在 `blur` 或提交时校验转型；补齐 `id`/`htmlFor`/`ariaLabel` |
| `packages/ui/src/StepWizard.tsx:22-24` | 硬编码 `rgba(...)` 背景 | 改用 `--stelaxis-*-soft` CSS 变量 |
| `plugins/dataset-studio/src/CleanPane.tsx:79` | 线上活跃 UI 含 `<Badge tone="success">建议保留</Badge>` | 改为客观状态词（如 `分辨率最高` 或 `基准副本`），并纳入 `audit-ui-copy.mjs` |
| `plugins/dataset-studio/src/DatasetImportModal.tsx` | 残留 `'零拷贝联接'` 文案 | 统一改为 `'目录联接'` 或 `'原地引用'` |

## 3. 首包体积压回 `< 150 KB gz` 与渲染优化

当前实测 `apps/web/dist/assets/` 首屏 JS：`index`（`89.2 KB gz`）+ `react-runtime`（`69.1 KB gz`）= **`158.3 KB gz`**，超出 `08` §5 的 `< 150 KB gz` 目标；另含 `SidebarVisitor` 彩蛋资源 `174 KB`（`gemini-07-celebrate.png` `75 KB`、`gpt-04-happy.png` `86 KB`、`orbit-pop.woff` `13.5 KB`）及 `index.html` 内联 `37,275 B`（`14.1 KB gz`）完整 `stelaxis_icon_master.svg`。

整改要求：
1. **`SidebarVisitor` 彻底懒加载或剥离**：改为按需动态 `import()` 且移出默认 `dist` 预加载图（或仅开发构建保留），释放 `174 KB` 静态体积。
2. **开屏 SVG 瘦身**：`index.html` 内联仅使用简化几何开屏版（去掉 `feTurbulence` 大面积滤镜动画，`< 4 KB`），降低首帧栅格化开销。
3. **代码拆包**：非首屏组件（`SpotlightModal`、`QuitGuardModal`、`ReleaseCheck`）改按需加载，目标首屏 JS 合计 **`<= 135 KB gz`**。
4. **`TerminalLog` 虚拟化**（`packages/ui/src/components.tsx:249-277`）：当前全量 `lines.map(...)` + 每次强制 `scrollTop = scrollHeight`；改为固定行高虚拟滚动（或可折行测量缓存）+ 仅当用户原本处于底部 `<= 40px` 时自动滚底（向上查看历史日志时不再强拉到底）。
5. **`MetricSparkline` 缓存**（`packages/ui/src/MetricSparkline.tsx:31-41`）：使用 `useMemo` 缓存过滤、排序与 SVG `path` 字符串，鼠标 hover 时仅更新高亮游标坐标。
6. **主题与退出检查小瑕疵**：`apps/web/src/lib/theme.tsx:25` 的 `localStorage.getItem` 补 `try/catch`；合并 `theme.tsx:35`、`AppShell.tsx:157`、`QuitGuardModal.tsx:87` 三处重复的 `/api/core/settings` 首屏请求至单一 React Query 缓存；`quitGuardCheck.ts:212-214` 改为 `Promise.all([sessionsRes, healthRes])` 并行请求。
