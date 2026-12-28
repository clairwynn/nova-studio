# Stelaxis 3

[中文](./README.md) · [Architecture and builds](./ARCHITECTURE.md) · [Plugin guide](./docs/PLUGIN_DEVELOPMENT.md) · [Changes](./CHANGELOG.md)

Stelaxis is a Windows x64 desktop workspace for preparing datasets, validating model files, submitting training jobs and reviewing results. This branch targets an **unsigned 3.0.0 candidate** for Windows 10 and 11 with the WebView2 Runtime installed. Verify the package against its SHA-256 before use.

The desktop payload includes Node, the web UI, nine plugins, Python training sources and three built-in model packs. Supply your own weights and training environment. Local inspection requires Python 3.10 or newer. Preparing local data, editing a draft and viewing local history work offline. Remote collection, asset downloads, cloud compute, remote ComfyUI and online delivery require the relevant service and may incur charges.

## Prepare a run

1. Import an album under 数据集 and check captions. Direct local directories also work for individual runs. Register an album to use the queue.
2. Under 训练 → 训练参数, choose a pack and a complete model directory or individual components. Run 检查文件 and confirm the variant, source and relation to the base model. Repeat after changing a file.
3. Check the device and session in 显卡选择. Review blocking issues, risks and estimates in 启动. Cost estimates do not cap billing.
4. Open 查看监控 to review progress, memory, gradients, samples and logs. Check a saved checkpoint before resuming. Verify each output destination before discarding a working copy. Retired engines appear in read-only history.

| Built-in pack | Source variants |
| --- | --- |
| Krea 2 | RAW |
| MOSS Image | Base, SFT, FP16 Healed |
| Anima | Base, Aesthetic, Preview |

Original weights, fine-tunes and merges must match the declared architecture. A filename or a standalone adapter cannot establish compatibility. See the [model inspection guide](./docs/MODEL_PROFILE_DEBUGGING.md). Offline checks use synthetic files, small networks and simulated services. Full weights, hardware acceleration, live cloud accounts, WSL and installed Windows behavior require separate validation.

## Data and rollback

The desktop stores application data in `%LOCALAPPDATA%\Stelaxis\data` and logs in the adjacent `logs` folder. Only run history and events are imported from the previous database. Close the application before backing up the entire directory. Back up external albums, scripts and outputs separately. Keep new data intact and restore a backup matching the earlier program version when rolling back.

Plugins, hooks, scripts and external model packs can execute code. Inspect them before use. Keep credentials, personal paths, logs and private assets out of public reports. The [MIT license](./LICENSE) covers the project code. The two sidebar stickers are for noncommercial use. Retain the [separate artwork and font notices](./THIRD-PARTY-NOTICES.md). See the [disclaimer](./DISCLAIMER.md).

## Develop from source

Use Node 24 and the pinned pnpm version. With a populated package cache, run from the repository root.

```powershell
pnpm install --offline --frozen-lockfile
pnpm build
pnpm dev
```

The web development server uses a local backend. See the [build notes](./ARCHITECTURE.md) for the Windows toolchain and [contributing](./CONTRIBUTING.md) for checks before submission.
