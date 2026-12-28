# 贡献与协作指南（CONTRIBUTING）

感谢你关注并参与 **Stelaxis** 开源项目！无论是提交 Bug 反馈、改进文档、修复问题，还是开发社区插件，都非常欢迎。

## 1. 协作工作流（Fork + Pull Request）

1. Fork 本仓库并克隆到本地：
   ```powershell
   git clone https://github.com/<your-name>/nova-studio.git
   cd nova-studio
   pnpm install --frozen-lockfile
   ```
   复现 3.0.0 候选时，使用交付快照、匹配提交或已同步的 `stelaxis-v3-m4-0047` 分支。离线检出使用已备齐依赖的 pnpm store，执行 `pnpm install --offline --frozen-lockfile`。
2. 从匹配的 V3 快照创建功能分支。
   ```powershell
   git checkout -b feat/my-improvement
   ```
3. 开发并运行完整校验门禁（Windows PowerShell 5.1）：
   ```powershell
   pnpm build
   if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
   pnpm audit:copy
   if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
   pnpm verify
   if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
   ```
   > 若本机 `PATH` 中 `Microsoft\WindowsApps\python3.exe` 抢在真实 Python 前面，可先执行：  
   > `$env:PATH = "<你的 Python 安装目录>;$env:PATH"`
4. 确认变更干净且不含任何敏感信息后，提交并推送到你的 Fork，再发起 Pull Request：
   ```powershell
   git status --short
   git diff --cached | Select-String -Pattern "hf_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9._-]{20,}|AIza[A-Za-z0-9_-]{25,}|GOCSPX-[A-Za-z0-9_-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----"
   git commit -m "feat(scope): 简要说明改动"
   git push origin feat/my-improvement
   ```

## 2. 开发与插件协作约定

- **插件隔离**：插件仅依赖 `@stelaxis/plugin-sdk` 与 `@stelaxis/ui`，禁止跨插件直接 `import` 内部代码或引用 `packages/core` 内部模块；第三方插件请使用反向域名 ID（如 `acme.my-plugin`），不要占用 `stelaxis.*` 官方前缀。
- **小文件与强类型**：单个业务文件控制在 300 行以内，外部输入使用 Zod 或显式校验函数做运行时校验。
- **单条 SSE 原则**：前端禁止使用 `setInterval` 轮询后端接口，状态变更通过事件总线推送。
- **外部插件无需改主仓**：如果你只想为社区制作新插件，可在独立仓库开发并通过 `.zip` 发布，详情参考 [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md)。

## 3. 隐私与安全红线

- **严禁提交**：任何真实 API Token、OAuth 凭据、Cookie、`.env*`、`data/`、`*.db`、`dist/`、`target/`、本机用户名或盘符绝对路径。
- **测试数据脱敏**：所有测试夹具与示例均须使用占位符（如 `demo`、`example.com`），绝不使用真实个人账号或邮箱。
- **本机保护**：代码不得修改用户的 `Comfy Desktop\installations.json` 或其他第三方软件配置。
- **漏洞反馈**：如发现涉及凭据泄露或远程执行的安全问题，请勿直接在公开 Issue 贴出可复现的攻击细节或真实敏感信息，可通过 GitHub 私密安全公告（Security Advisory）联系维护者。

## 4. Windows 离线候选

干净检出的第一次 `pnpm build` 会生成测试需要的 Core、SDK、UI 和九个官方插件产物。桌面打包使用核验过的 Node 24.21.0 Windows x64 与配套许可证。GNU x64 构建需要锁定依赖提供的 `WebView2Loader.dll`，并在封包时将其放在应用 EXE 同级。使用 Windows Tauri 配置的开发构建也先准备 Loader 并完成 staging。运行机器须预装 WebView2 Runtime。离线 staging 和锁定构建命令见[架构说明](./ARCHITECTURE.md#从缓存构建-windows-未签名候选)。

## 5. 开源许可

向本仓库提交贡献即表示你同意你的代码在项目的 [MIT License](./LICENSE) 下开源发布。第三方图片和字体的授权范围独立，详见[第三方素材说明](./THIRD-PARTY-NOTICES.md)。
