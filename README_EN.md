<div align="center">

# Stelaxis

**A lightweight, plugin-driven desktop workspace for cloud GPU compute, LoRA training, and ComfyUI tunneling.**

[![Release](https://img.shields.io/github/v/release/clairwynn/nova-studio?label=release&color=0071e3)](https://github.com/clairwynn/nova-studio/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078d4.svg)](https://github.com/clairwynn/nova-studio/releases/latest)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24c8db.svg)](https://v2.tauri.app/)

[简体中文](./README.md) · **English** · [Published Releases](https://github.com/clairwynn/nova-studio/releases/latest) · [Plugin Guide](./docs/PLUGIN_DEVELOPMENT.md) · [Contributing](./CONTRIBUTING.md)

</div>

---

## Overview

**3.0.0 offline release candidate.** The Windows 10/11 x64 candidate includes an unsigned NSIS installer and a runtime that can be verified separately. Installation, live cloud validation, and publication are separate milestones. [Changelog](./CHANGELOG.md)

**Stelaxis** is a clean, extensible desktop client built with **Tauri 2 (thin Rust shell) + Node.js TypeScript microkernel + React UI**. It brings cloud GPU session management, dataset preparation, LoRA training monitoring, remote ComfyUI workflows, and model asset management into one calm, focused workspace.

- **Ready to use**: Ships with a Windows installer — no heavy local training environment needed.
- **Minimal & calm**: Light-first macOS-inspired design (with optional dark mode) and progressive disclosure.
- **Truly pluggable**: Every major capability runs as a hot-pluggable extension that community creators can build, package, and distribute independently.

---

## Key Features

- **Native Desktop Experience**: Slim sidebar, frameless title bar, system tray guard, native file dialogs, and `Ctrl+K` Spotlight command palette.
- **3-Step Training Wizard**: Dataset & Model → Parameters (with live VRAM/time estimates) → Compute & Launch, paired with a focused monitoring view, real-time loss chart, and sample gallery.
- **Safety & Reliability Guards**: Graceful stop with checkpoint verification, artifact integrity checks, per-run isolated output folders, resume support, and protected GPU release guards.
- **Remote ComfyUI Tunneling**: Declarative presets, safe local port forwarding, workflow and LoRA hot-sync, and read-only local asset browsing (never modifies `Comfy Desktop\installations.json`).
- **Cloud Model Downloads & Caching**: Supports HuggingFace / mirrors, ModelScope, Civitai, and direct URLs with opt-in SHA-256 caching and multi-target atomic archiving.
- **Workflow Automation**: Task queueing, grid sweeps (up to 12 combinations), auto-relay on disconnects, and redacted notifications.
- **Hot-Pluggable Ecosystem**: Install plugins from local folders or `.zip` archives with live reload and error isolation.

---

## Built-in Official Plugins

| Plugin | ID | Description |
| --- | --- | --- |
| Compute Pool | `stelaxis.provider-colab` | Multi-account Google Colab sessions, smart routing, and proxy bridge |
| Dataset Studio | `stelaxis.dataset-studio` | Image health checks, safe UTF-8 caption editing, dedupe, and undo |
| Headless LoRA Engine | `stelaxis.engine-headless-lora` | Declarative model profiles, VRAM estimation, and config compiler |
| Custom Script Engine | `stelaxis.engine-custom-script` | Bring any training script via the JSONL telemetry protocol |
| Trainer Studio | `stelaxis.trainer-studio` | 3-step wizard, live monitor, sample preview, and history resume |
| ComfyUI Workload | `stelaxis.workload-comfyui` | Standalone remote ComfyUI workflow and LoRA hot-sync |
| Storage Cloud | `stelaxis.storage-cloud` | Multi-source model downloads, caching, and artifact archiving |
| Workflow Automation | `stelaxis.workflow-automation` | Queue scheduler, grid sweeps, circuit breaker, and alerts |

---

## Quick Start

### Desktop Releases and the 3.0.0 Candidate

[GitHub Releases](https://github.com/clairwynn/nova-studio/releases/latest) lists published versions. The 3.0.0 candidate is built locally and can be checked against its delivery SHA-256.

- Windows 10/11 x64 requires the Microsoft Edge WebView2 Runtime to be present. The candidate installer does not download it.
- The candidate includes the Node.js 24.21.0 Windows x64 runtime and its license. The desktop runs its bundled Node without a global Node, Python, or editor installation.
- Google Colab cloud GPUs require WSL2 (`Ubuntu-24.04`), `google-colab-cli >= 0.8.1`, and an authorized account.

### Option 2: Run from Source

Use the delivered 3.0.0 source snapshot or matching commit. After synchronization, the `stelaxis-p20-0042` branch provides the candidate shown below.

```powershell
git clone --branch stelaxis-p20-0042 https://github.com/clairwynn/nova-studio.git
cd nova-studio
pnpm install
pnpm build

# Web dev mode (no Rust required, http://localhost:5173)
pnpm dev

# Tauri 2 desktop development is an alternative to Web development.
# Put the verified x64 WebView2Loader.dll in apps/desktop/src-tauri/resources/loader/.
# Set STELAXIS_NODE_RUNTIME_DIR to the Node 24.21.0 x64 distribution with node.exe and LICENSE.
pnpm stage:desktop -- --node-dir $env:STELAXIS_NODE_RUNTIME_DIR
# Stop the Web dev process so the desktop can start its own kernel on 8675.
pnpm dev:desktop

# Run typecheck, tests, and build verification
pnpm verify
```

For an offline Windows build, prepare the locked Cargo cache, NSIS tools, and the WebView2 Loader for the chosen target. Run `pnpm verify` and `node scripts/bench-runtime.mjs` to validate a candidate before packaging. [Locked offline build, WebView2Loader.dll placement, and verification](./ARCHITECTURE.md#5-桌面运行时与发布验证)

---

## Privacy & Security

- Stelaxis does **not** collect or upload telemetry about your accounts, datasets, logs, or models.
- All credentials and tokens stay locally in your SQLite database / OS keyring and are automatically redacted from UI and diagnostics.
- Local third-party configs (such as `Comfy Desktop\installations.json`) are never modified.
- Please do not include real tokens, cookies, local private paths, or private datasets in issues, PRs, or plugin packages.

---

## Documentation

From the root of a clean Stelaxis checkout, use a populated pnpm store and run `pnpm install --offline --frozen-lockfile`, followed by `pnpm build:packages`. This builds the Core, SDK, and UI outputs used by `plugin:verify` and `plugin:pack`. Run `pnpm create-plugin --id ext.my-tool --category utility` for a server and client scaffold with a host-backed build and lifecycle test. Use `pnpm plugin:verify <dir-or-zip>` to check a trusted plugin in an isolated offline Node process. Use `pnpm plugin:pack --dir <dir> --out <file.zip>` to build an installable archive through static validation. Run `pnpm build:plugins` from the Stelaxis root before `plugin:verify --official all` to build all eight official plugins.

The SDK v2 guide covers model profiles (`ModelProfile`), cloud storage providers (`StorageCloudProvider`), workflow ports (`WorkflowAutomationPort`), and navigation grouping (`contributes.group`). [Scaffold and SDK v2 guide](./docs/PLUGIN_DEVELOPMENT.md#5-从脚手架到热安装)

- [Plugin Development Guide](./docs/PLUGIN_DEVELOPMENT.md) *(Chinese)* — Manifest schema, SDK contracts, shared UI exports, packaging, and hot-install workflow
- [Architecture Overview](./ARCHITECTURE.md) *(Chinese)* — Microkernel, Tauri shell, database schema, and SSE event bus
- [Contributing Guide](./CONTRIBUTING.md) *(Chinese)* — PR workflow, plugin collaboration guidelines, and security rules

---

## License & Disclaimer

- Released under the [MIT License](./LICENSE) (Copyright (c) 2026 clairwynn).
- Provided **"AS IS" without warranty**. Cloud GPU usage may incur charges with no hard spending cap; you are solely responsible for complying with third-party platform Terms of Service (Google Colab, HuggingFace, ModelScope, Civitai, etc.) and ensuring lawful use of models, datasets, and generated outputs. Third-party plugins execute locally without OS-level sandboxing — only install plugins from trusted sources. Stelaxis is not affiliated with any third-party platform mentioned above.
- Please read the full **[Disclaimer (DISCLAIMER.md)](./DISCLAIMER.md)** before use.
