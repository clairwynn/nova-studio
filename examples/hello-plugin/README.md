# 本机示例

在 Stelaxis 仓库根目录使用已准备的工作区依赖。此示例只读本机插件状态，不需要账号或远端服务。它使用 SDK v3 和宿主提供的 React、UI 与构建工具。

```powershell
pnpm build:packages
node examples/hello-plugin/esbuild.config.mjs
node examples/hello-plugin/test-template.mjs
pnpm plugin:verify examples/hello-plugin
$archive = Join-Path $env:TEMP ('hello-' + [guid]::NewGuid().ToString('N') + '.zip')
pnpm plugin:pack --dir examples/hello-plugin --out $archive
pnpm plugin:verify $archive
Write-Output $archive
```

在测试实例的插件页选择生成的 ZIP，核对 ID 为 `example.hello-plugin`、权限为空，再启用它。打开 **本机示例**，点击 **检查状态**，应显示 **服务可用 · 0.1.0**。停用后入口会消失，重新启用后应能再次检查。移除示例不会影响内置插件。

服务端的 `src/server.ts` 注册状态路由和诊断。网页入口在 `src/client.tsx`。修改代码后重新构建。将示例移到仓库外单独开发时，把 `STELAXIS_DEV_ROOT` 指向已构建的 Stelaxis 仓库。桌面候选不携带这个示例。
