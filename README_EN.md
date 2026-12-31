<div align="center">

<img src="./docs/stelaxis-3x/assets/stelaxis_icon_master.svg" width="96" alt="Stelaxis">

<h1>Stelaxis</h1>

<p>Plugin-based Windows x64 desktop workspace for cloud GPU training, datasets, and ComfyUI</p>

<p>
  <a href="https://github.com/clairwynn/stelaxis/releases/tag/v3.1.0"><img src="https://img.shields.io/badge/release-v3.1.0-3B82F6" alt="Release v3.1.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0F172A" alt="Windows x64">
  <img src="https://img.shields.io/badge/plugins-9%20official%20(API%20v3)-0EA5E9" alt="9 Official Plugins">
  <img src="https://img.shields.io/badge/license-MIT-10B981" alt="MIT License">
</p>

<p>
  <a href="./README.md">中文</a> ·
  <a href="https://github.com/clairwynn/stelaxis/releases/latest">Download</a> ·
  <a href="./ARCHITECTURE.md">Architecture</a> ·
  <a href="./docs/PLUGIN_DEVELOPMENT.md">Plugin Guide</a> ·
  <a href="./CHANGELOG.md">Changelog</a>
</p>

</div>

---

Stelaxis is a microkernel desktop workspace built with **Tauri 2, Node.js 24, and React**. The core manages plugin lifecycles, local SQLite storage, the capability registry, and a single SSE event stream. All workflows are implemented as 9 independently toggleable `stelaxis.*` plugins.

This branch builds the **Stelaxis 3.1.0 Windows x64 candidate**. It has a separate executable, installer identity, WebView2 profile and data directory. The release badge above and manual update checks refer to stable releases.

The unsigned package includes Node.js `24.21.0`, the web UI, all 9 official plugins, Python training sources, and 3 built-in model packs. Model weights, cloud accounts, and remote Python training environments are supplied separately. Local file inspection requires Python `3.10+`.

## Download & Verify

- Check `Stelaxis 3.1 Candidate_3.1.0_x64-setup.exe` against the `SHA256SUMS.txt` supplied by the same build.
- Requirements: Windows 10/11 x64 with the WebView2 Runtime installed.
- Checksum verification (PowerShell):

```powershell
Get-FileHash -LiteralPath '.\Stelaxis 3.1 Candidate_3.1.0_x64-setup.exe' -Algorithm SHA256
```

> This installer is unsigned. Full weights, live cloud accounts, WSL2, GPU acceleration, and installed Windows behavior require separate verification.

## Official Plugins (9 · SDK API v3)

| Plugin ID | Name | Category | Responsibility |
| :--- | :--- | :--- | :--- |
| `stelaxis.trainer-studio` | 训练 | `workload` | 4-step training setup, metrics, VRAM/gradient logs, resume, and run history |
| `stelaxis.training-engine` | 训练引擎 | `training-engine` | Built-in model packs, custom script mode, lifecycle hooks, and environment checks |
| `stelaxis.dataset-studio` | 数据集 | `dataset` | Local image, video, and paired datasets with caption editing and health checks |
| `stelaxis.dataset-tagger` | 打标 | `dataset` | Local or OpenAI-compatible vision API captioning |
| `stelaxis.dataset-collector` | 采集 | `dataset` | Bilingual tag dictionary and Danbooru filtering/collection |
| `stelaxis.workload-comfyui` | ComfyUI | `workload` | Cloud ComfyUI launch, loopback port forwarding, presets, and read-only workflow/LoRA sync |
| `stelaxis.storage-cloud` | 模型与存储 | `storage` | Model sources, transfer queue, local cache, and artifacts (supports no-Drive mode) |
| `stelaxis.workflow-automation` | 任务队列 | `automation` | Serial queue, multi-stage handoffs, parameter sweeps, and failure logs |
| `stelaxis.provider-colab` | 云端算力 | `compute-provider` | Colab accounts, exclusive session locks, budgets, and billing guards |

## Quick Start

1. **Dataset (`数据集`)**: Import images, videos, or paired data and inspect missing captions or duplicates. Single runs also accept a direct local folder; queued runs require a registered album.
2. **Training Setup (`训练 → 训练参数`)**: Select a model pack, point to a full model directory or component files, and run **检查文件** to validate variant, source, and base-model relation. Re-check after modifying any file.
3. **Compute & Launch (`显卡选择` / `启动`)**: Verify account, GPU, and session ownership. Review blocking issues, risks, and cost estimates before launching (estimates do not cap billing).
4. **Monitor & Delivery (`查看监控`)**: Inspect loss curves, VRAM, gradients, samples, and logs. Verify checkpoints before resuming and confirm each output target before removing temporary copies.

## Built-in Model Packs

| Model Family | Supported Base Variants |
| :--- | :--- |
| Krea 2 | `RAW` |
| MOSS Image | `Base`, `SFT`, `FP16 Healed` |
| Anima | `Base`, `Aesthetic`, `Preview` |

Originals, fine-tunes, and merges must match the declared architecture. Filenames, standalone adapters, incomplete shards, or missing components cannot start training. See the [model inspection guide](./docs/MODEL_PROFILE_DEBUGGING.md).

## Offline vs Online Boundaries

- **Offline**: Browsing local datasets, editing captions and training configs, inspecting files (Python `3.10+`), and viewing local run history and logs.
- **Online (may incur charges)**: Remote collection, asset downloads, Colab connections, cloud training or ComfyUI sessions, and remote artifact delivery.
- **Independent toggles**: `dataset-studio`, `dataset-tagger`, and `dataset-collector` can be toggled independently. In no-Drive mode, local delivery is verified before clearing remote copies.

## Data & Rollback

- The candidate stores data under `%LOCALAPPDATA%\app.stelaxis.desktop.candidate31\data` and logs in the adjacent `logs` directory.
- This desktop profile starts empty. It does not import historical records, credentials, settings, or templates from an existing installation.
- Exit the application and back up the full data directory (plus external albums, scripts, and weights) before upgrading or rolling back. Restore the matching backup when reverting and retain newer data for inspection.

## Develop from Source

Requires Node.js `24+`, the pinned `pnpm@11.25.0`, and a populated package cache (see [ARCHITECTURE.md](./ARCHITECTURE.md) for Windows desktop build requirements):

```powershell
pnpm install --offline --frozen-lockfile
pnpm build
pnpm dev
```

Checks before committing:

```powershell
pnpm verify
pnpm audit:copy
```

## License, Security & Notices

- Plugins, hooks, scripts, and external model packs can execute code; inspect sources and diffs before importing.
- Strip credentials, personal paths, account IDs, and private media before submitting issues.
- Source code is licensed under the [MIT License](./LICENSE). The two sidebar stickers are restricted to noncommercial use, and the bundled font has a separate license; see [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
- See [DISCLAIMER.md](./DISCLAIMER.md) for billing, compliance, and data-safety terms.

<p align="center">
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./docs/stelaxis-3x/README.md">3.x Specs</a> ·
  <a href="./docs/roadmap/README.md">Historical Roadmap</a>
</p>
