# AI 编程助手协作红线与工程规范（AGENTS.md）

本文档面向所有参与 **Stelaxis** 开发的 AI 编程助手与维护者，改代码前必须通读并严格遵守。

## 1. 架构与代码纪律
1. **严格插件边界**：`plugins/*` 只能依赖 `@stelaxis/plugin-sdk` 与 `@stelaxis/ui`，**严禁**跨插件直接 `import` 内部代码或侵入 `packages/core` 内部文件；跨插件能力一律经 `ctx.registry` 与 `ctx.events` 交互（完整插件开发规范见 [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md)）。
2. **小文件高内聚**：单个业务源码文件建议控制在 **300 行以内**，禁止堆砌千行巨石组件。
3. **零 `any` 强类型**：所有外部输入、API 载荷、插件清单与配方配置均须用 Zod 校验或严格 TypeScript 接口定义。
4. **单条 SSE 原则**：前端禁止新增定时轮询 `setInterval` 刷 `/api/core/*` 或 `/api/plugins/*`；状态变更由服务端通过 `ctx.events.emit(...)` 推送至全局 `/api/core/events` SSE 驱动前端更新。
5. **Tauri 2 极薄壳封板原则**：`apps/desktop/src-tauri/src/main.rs` 仅维护窗口、托盘、对话框、通知与 Node Sidecar 守护，**严禁**将业务逻辑写入 Rust。

## 2. 不可触碰的安全与环境红线
1. **绝不修改本机 `Comfy Desktop\installations.json`**。
2. **Windows PowerShell 5.1 规范**：所有 PowerShell 脚本与命令严禁使用 `&&` 或 `||`；多命令用 `;` 并检查 `$LASTEXITCODE`。
3. **Windows → WSL2 传输规范**：严禁向 `wsl.exe bash -lc` 拼接裸双引号命令，必须复用 `plugins/provider-colab/src/wslTransport.ts` 的 `runWslScript`（纯 ASCII Base64 / stdin 管道）。
4. **零丢数据停卡守卫**：任何对 `trainer-studio` 的改动不得破坏 `shouldAutoStopAfterFinish()` 守卫，也不得移除停止训练 `kill -TERM` 上的 `ignoreCancel: true`。
5. **密钥零泄露**：严禁把任何真实 `HF_TOKEN`、Google OAuth Token、Cookie 或 `data/stelaxis.db` 写入代码或提交进 Git。

## 3. 每次提交前的强制验证门禁
```powershell
pnpm verify
```
必须保证 `pnpm typecheck`（0 错误）、`pnpm test`（Vitest 全通过）与 `pnpm build`（退出码 0）全部通过后，才允许提交推送。
