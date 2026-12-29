# 09 · 抢卡机制、账号轮换、档位回退与对账策略

本文档覆盖 `plugins/provider-colab/src/{provisioner,provisionerOps,provisionerPostAlloc,pendingReconcile,pendingAllocStore,accountRouter,accountCooldown,allocErrorClassify,wslTransport,ledger}.ts` 以及各调用方（`trainer-studio`、`workload-comfyui`、`workflow-automation`、`packages/core`）。

## 1. P0 阻断缺陷（防止漏卡、误停卡与死锁）

| # | 位置 | 根因与风险 | 修复要求 |
| :---: | :--- | :--- | :--- |
| 1 | `workload-comfyui/src/deployment.ts:67-71`、`comfyProviderInspect.ts:108-123` | 直接从 `globalGrabLock` 外获取的缓存 `ovBefore` 返回 `{ ...sess, reused: true }`，绕过 `provider.acquire()` 与 `protectReusedSession()`；旧 VM 看门狗未被取消，**可能在使用 ComfyUI 中途自动停卡**；且忽略 `lockOwner`/`hardware` 与空 `activeAccountId` | 一律经 `provider.acquire({ reuseSession, expectedAccountId })` 复用并在 `globalGrabLock` 内拉取最新 `overview` |
| 2 | `trainer-studio/src/v3/compute.ts:80-93`、`v3/lifecycle.ts:50-72` | 传入 `maxRuntimeSec: null`、`idleTimeoutSec: null`、`maxSpendCu: null`；`acquire()` 成功后若发生中止、VRAM 不符或 `acquireSessionLock()` 冲突，**从不释放新开的非 G4 卡**（无限计费泄漏） | 传兜底安全 `maxRuntimeSec`；在 `try/catch` 内对非 G4、非复用新卡调用 `releaseConfirmedSession` |
| 3 | `pendingReconcile.ts:222,274-289`、`serverRoutes.ts:54`、`ui/types.ts:100-109`、`SessionsTab.tsx` | `pendingAllocations` 为只写死锁：0 个 HTTP 对账/清理路由、`WslColabDriver` 未封装 `clearPendingAllocation`、`ComputeOverview` 未暴露字段、启动未执行对账、UI 完全不渲染；且后台账号 `cliSessionsByEndpoint` 为空导致无法自动补全 | 补齐 `GET /pending-allocations`、`POST /pending-allocations/reconcile` 与核验后 `POST /pending-allocations/clear`（含采纳纳管/确认已停）；SDK 暴露 `listPendingAllocations`；启动执行无损对账；后台账号经 `fetchAccountAssignments` + 各账号状态文件核对；`SessionsTab` 顶部渲染醒目待核验横幅 |
| 4 | `provider-colab/src/wslTransport.ts:76-94`、`provisionerOps.ts:69,81`、`slotLock.ts:26` | Windows `child.kill()` 只结束 `wsl.exe`，**杀不死 WSL2 内层正在跑的 `colab new`**（取消后仍可能悄然开卡计费）；单次分配 `timeoutMs: 900_000`（15 分钟）持 `slotLock` 与全局 `allocationChain`，阻塞所有 `8s` 超时的切号/登录/删除操作 | 用 Linux `timeout --signal=TERM --kill-after=10 <150s>` + `setsid` / PID 文件包裹 `colab new`；取消时向 WSL2 进程组发信号终止；`allocationChain` 改为按账号/任务细粒度锁，保留 `COLAB_CLI_ASSIGN_RETRIES=0` |
| 5 | `provisionerOps.ts:29-36` | 缺省 `expectedAccountId` 时跳过 `stelaxis_bound_alloc.py`，退回裸 `colab new` | 确定目标账号后始终通过 `stelaxis_bound_alloc.py` 绑定凭据分配 |
| 6 | `provisionerPostAlloc.ts:193,195` | G4 的 `upsertManaged` 与 `clearPendingAllocation` 分两次 `saveLedger()` | 合并进单次原子 `saveLedger()` 事务 |
| 7 | `provider-colab/src/server.ts:18-41`、`trainer-studio/src/v3/compute.ts:80`、`trainLaunch.ts:67` | `POST /sessions/start` 未抢 `ctx.runs.acquireGlobalGrabLock`；`acquireFresh` 中 `assertNoDup` 与 `activeTasks.set` 存在竞态；Trainer 未向 `provider.acquire()` 传 `idempotencyKey` | 全部入口统一持 `globalGrabLock` 并将判重与占位合并为原子段；Trainer 透传 `idempotencyKey` |

## 2. 错误分类、指数退避与抖动重构

### 2.1 新错误分类表（`allocErrorClassify.ts`）

将原本混杂的错误拆分为 7 类确定性策略，并严格区分 `stelaxis_bound_alloc.py` 的 **`exit 77`**（发请求前本地终止）与 **`exit 78`**（已进入 `Client.assign` 后的不确定态）：

| 类别 | 触发信号 | 重试 / 冷却 / 切号 / 对账行为 |
| :--- | :--- | :--- |
| **`local_pre_http`** | `exit 77`、`keyring_unavailable`、`wsl_unavailable`、`ENOTFOUND`、`EAI_AGAIN`、`ECONNREFUSED`、`ProxyError` | **不写 `pendingAllocations`**、不等待 `10s` 孤儿宽限；尝试一次代理自愈或快速失败并给出客观定位 |
| **`capacity_503`** | HTTP `503` / 无可用 GPU | 严格递增 `attempt` 并遵守 `maxAttempts`；**指数退避 + 20%–30% 随机抖动**；按 `(accountId, tier)` 记冷却；有健康备选账号立即轮换 |
| **`rate_429`** | HTTP `429` | 退避冷却 `(accountId, 'global')` + 轮换下一健康账号 |
| **`limit_412`** | HTTP `412` / 并发或用量上限 | 记 `(accountId, tier)` 冷却 + 轮换（禁盲目原地狂试） |
| **`auth_reject`** | HTTP `401` / `403` | 填充并激活 `authInvalid = true` + 冷却 + 轮换，提示重新授权 |
| **`quota_insufficient`** | `quota_exceeded` / 余额低于底线 | 标记额度不足 + 轮换 |
| **`ambiguous_in_flight`** | `exit 78`、`ReadTimeout`、`RemoteDisconnected`、`500/502/504`、发起后用户取消 | 写 `pendingAllocations`，拉长对账探活超时（不再仅 `1,000ms`），执行安全查验与孤儿回收判定 |

- 修复 `provisioner.ts:234-245`：`is503` 循环忽略 `maxAttempts` 且每次循环无限延长同一个账号冷却的问题。
- 修复 `provisioner.ts:224`：取消检查置于对账分类前（已确认 `exit 77` 或未发请求时直接退出，发起后才进安全对账）。

## 3. 账号轮换、冷却持久化与显式降级备选档位

```mermaid
flowchart TD
    S["抢卡请求（目标档位 / 可选备选档位 / minVramMib / estimatedCu）"] --> P["前置校验：余额/代理/模型鉴权/体积/无 pending 冲突"]
    P --> F["过滤候选账号：无 authInvalid、无 (accountId,tier) 冷却、有并发余量、无重名/pending 冲突"]
    F --> R["打分排序：1. 余额 >= estimatedCu + minBalanceCu  2. 活跃会话最少  3. 余额降序"]
    R --> A["锁定并执行 stelaxis_bound_alloc.py（timeout 150s + 进程组强杀）"]
    A -->|成功| G["原子探活 nvidia-smi（3 次退避重试）+ 写入台账 + 清除 pending"]
    A -->|503 / 412 / 429| C["记录 (accountId, tier) 持久化冷却 + 指数退避抖动 → 切下一账号或下一已勾选降级档位"]
    A -->|exit 78 / 不明结果| Q["写入 pendingAllocations → 对账确认 / UI 提示"]
```

1. **持久化冷却**（`accountCooldown.ts:10-14`）：写入 `ledger.json`（重启不丢），键为 **`(accountId, tier)`**（H100 `503` 不再把该账号的 L4/T4/CPU 一并封禁）；连续失败阶梯升温，成功后立即清空该键。
2. **清理死字段**：真实写入并消费 `authInvalid`；删除或正式接入 `allowUnknownBalance`（`accountRouter.ts:38,148,193-198`）。
3. **打分排序**（`accountRouter.ts:222-231`）：弃用「仅按余额降序（集中压爆大号）」；改为 **`(健康无冲突, 有并发余量, 余额 >= estimatedCu + minBalanceCu, 活跃会话最少, 余额降序)`**。
4. **防过期误杀与切号前预检**：
   - `provisionerOps.ts:75-78` 与 `balances.ts:3`：在发送分配前若余额超过 `USAGE_STALE_AFTER_MS (5m)`，**主动强制刷新 1 次**，不再直接抛未捕获异常打断排队重试；
   - `usageBalances.ts:41-48`：单次 RPC 瞬时失败不直接把有效余额擦成 `null`/`stale`，允许 1 次重试并保留最后成功时间；
   - `provisionerOps.ts:187`：先排除有重名/pending 冲突的候选账号，再执行 `switchAccount()`，杜绝切完号关闭隧道后才发现冲突且不回滚；修复 `driver.ts:168-172` 吞掉 `refreshAll()` 异常。
5. **边界与队列对齐**：
   - 对齐 `workflow-automation/src/computeAccountGate.ts:61`（`>=`）与 `provider-colab`（`<=` 拒绝）的 off-by-one 死循环（统一 `balanceCu > minBalanceCu`）；
   - `computeAccountGate.ts:13-33` 切号前必须核验 `overview.sessionsFresh === true`；SDK `ComputeAccount` 暴露 `cooldownUntilMs`；`pendingSwitch` 落盘防瞬时失败锁死队列；
   - **`workflow-automation/src/runFailure.ts:19-68`**：将 `503` / `412` / 无可用 GPU 归类为**可重试排队（带退避抖动）**，绝不计入训练崩溃熔断或直接永久标 `failed`。
6. **显式勾选有序降级备选档位**：
   - 新增可选 `fallbackTiers?: GpuTier[]`（例：`H100 → A100 → L4`）；
   - **硬约束**：仅按用户显式勾选顺序尝试，逐档核验 `tierVram >= minVramMib`；**严禁静默降到低于显存门槛的卡，严禁静默升档至更高单价卡或切入 `G4`**。
   - 不自动复用未指定的空闲会话（保持显式选择并一律走 `protectReusedSession`）。

## 4. 分配后探活、前置检查与抢卡进度 UI

- **`nvidia-smi` 重试**（`provisionerPostAlloc.ts:102-147`）：冷启动探活超时（`45s`）改为 3 次退避重试（`5s / 10s / 15s`）再判定 `vramInsufficient` 毁卡；避免 `vramMib === undefined` 按 40G 计费 80G；`deployWatchdog` 抛错与返回 `false` 行为统一（不误毁新卡）。
- **ComfyUI 前置探测**（`comfyRunner.ts:95-169`）：开卡前补齐余额、`sessionsFresh`、代理/网络、`HF_TOKEN` 与 `cloudModelAssets` 可达/鉴权及自定义节点校验，分配失败或取消时对非 G4、非复用新卡执行释放；补传 `minVramMib`/`minBalanceCu`/`idleTimeoutSec`/`maxSpendCu` 与 `idempotencyKey`。
- **遗留 `trainLaunch.ts:70,80` / `trainRunner.ts:58`**：移除写死 `retryIntervalSec: 15, maxAttempts: 20`，复用检核改 `bypassCache: true` 并检查 `unmanaged`/`lockOwner` 与独占锁。
- **抢卡进度实时 UI**（`ui/types.ts:53-62`、`SessionsTab.tsx:86-98`、`server.ts:30`）：
  - 接通轻量事件增量（取消 `client.tsx:66-71` 每 `300ms` 触发全量 `getEnvironment` 重探）；
  - `ActiveProvisionView` 补齐 `accountEmail`、`lastError`、`nextRetryAtMs`、`cooldownUntilMs`、`attemptedAccounts`、`fallbackFrom`；
  - `SessionsTab` 渲染独立阶段徽章（`补丁检查 / 申请分配 / 排队重试 / 探活`）、实时已耗时、冷却/下次重试倒计时、尝试过的账号轨迹、上次失败客观原因；取消弹窗补充「发起后取消可能产生待核验会话」说明；`formatCooldownBadge` 接本地 `1s` tick；展示 `pendingAllocations` 横幅及「对账 / 采纳纳管 / 确认已停并清除」动作。
