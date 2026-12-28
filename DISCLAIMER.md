# 免责声明 / Disclaimer

**最后更新：2026-12-28**
本声明适用于 **Stelaxis** 开源软件及其全部官方内置插件（仓库 `clairwynn/nova-studio`）。下载、安装、运行或基于本项目进行二次开发与分发，即表示你已阅读并理解以下条款。

**简体中文** · [English](#english-disclaimer)

---

## 一、中文免责声明

### 1. 软件“按现状”提供，不作担保
Stelaxis 项目代码基于 [MIT License](./LICENSE) 开源发布。两张侧栏贴纸限非商业使用，字体另有许可，详见[第三方素材说明](./THIRD-PARTY-NOTICES.md)。软件**按“现状（AS IS）”提供**，不附带任何明示或暗示的担保（包括但不限于适销性、特定用途适用性、连续可用性及无缺陷保证）。对于因使用或无法使用本软件而导致的任何直接、间接、附带或后果性损失，项目作者与贡献者均不承担赔偿责任。

### 2. 云端算力计费与账号风险
- 本软件仅作为本地辅助工具，**不对 Google Colab 或任何第三方算力平台的计费结果承担责任，也不承诺平台级费用硬封顶**。
- 虽然软件内置了自动停卡守卫、G4 保护提示与预算检查，但受网络中断、平台接口变更、客户端异常退出、外部脚本或账号策略影响，云端实例仍可能持续计费。请始终以对应平台官方账单与控制台状态为准，并在结束任务后及时核对。
- 使用 Google Colab 或其他云服务前，请自行确认并遵守其官方服务条款（ToS）、使用政策与配额规定；因违规操作、多账号使用或平台风控导致的限制、扣费或封禁风险由用户自行承担。

### 3. 第三方模型、数据集与生成内容合规
- 本软件支持从 HuggingFace / 镜像站、ModelScope、Civitai 及通用链接下载模型资源，并支持 LoRA 训练与 ComfyUI 远程推理。本软件**不托管、不拥有、亦不审核**上述第三方资源。
- 你应对自行下载、导入或训练使用的底模、数据集、提示词及输出产物（包括权重、图片等）享有合法授权，并确保其符合所在国家/地区的法律法规、知识产权、肖像权、隐私权及平台许可条款（如模型本身的开源或商用限制）。
- **严禁**将本软件用于生成、训练或传播任何违法违规、侵犯他人合法权益或违背公序良俗的内容。因用户使用不当引发的一切法律责任与纠纷由用户本人承担。

### 4. 动态插件安全风险
- Stelaxis支持通过本地文件夹或 `.zip` 压缩包动态安装第三方插件。**服务端插件运行于本机 Node.js 进程内，并非操作系统级安全沙箱**；插件清单中的 `permissions` 字段仅用于向用户披露用途。
- 请仅安装来自你完全信任的作者与来源的插件。安装、运行或分发第三方插件所导致的系统损坏、文件修改、数据泄露、网络请求或资金损失，与Stelaxis项目本身无关，由插件作者及安装使用者自行承担。

### 5. 数据与训练权重安全
- 尽管本项目提供了产物完整性校验、按任务隔离目录、优雅早停及撤销保护等安全机制，仍无法绝对排除因硬件故障、断电、网络异常、云端实例回收或平台故障导致的数据/权重丢失。
- 请对重要的数据集、标注文件、配置文件及训练权重做好独立备份。

### 6. 非官方隶属声明
- Stelaxis为独立开源项目，与 **Google / Google Colab、ComfyUI / Comfy Desktop、HuggingFace、ModelScope、Civitai** 或任何其他第三方平台、公司或商标持有人**无任何隶属、合作、授权或官方背书关系**。
- 文中提及的各品牌名称与商标均归其各自所有者所有，仅用于功能说明与兼容性描述。

### 7. 合规提醒与条款更新
- 若你所在地区的法律对 AI 模型训练、生成式内容或云计算服务有特殊要求，请自行评估并履行相关合规义务。
- 项目维护者保留随时更新本免责声明的权利，更新后将在本仓库中发布并自发布之日起生效。

---

<a id="english-disclaimer"></a>

## 二、English Disclaimer

**Last Updated: December 28, 2026**
This disclaimer applies to **Stelaxis** and its official built-in plugins (`clairwynn/nova-studio`). By downloading, installing, running, modifying, or redistributing this software, you acknowledge and agree to the following terms.

### 1. Provided "As Is" Without Warranty
The code is available under the [MIT License](./LICENSE). The two sidebar stickers are limited to noncommercial use and the font has its own license. See the [third-party notices](./THIRD-PARTY-NOTICES.md). The software is provided **"AS IS"**, without warranty of any kind, express or implied, including but not limited to merchantability, fitness for a particular purpose, uninterrupted availability, or freedom from defects. In no event shall the authors or contributors be liable for any direct, indirect, incidental, special, or consequential damages arising from the use of or inability to use this software.

### 2. Cloud Compute Billing & Account Risks
- Stelaxis is a local helper tool and is **not responsible for billing or charges on Google Colab or any third-party compute provider**, and does **not** guarantee platform-level hard spending caps.
- Although the software includes auto-stop guards, G4 protection notices, and budget checks, network failures, API changes, crashes, external scripts, or platform behavior can still leave cloud runtimes running and incurring charges. Always verify active sessions and billing directly in the provider's official console.
- You are solely responsible for reviewing and complying with the Terms of Service (ToS), acceptable use policies, and quota rules of Google Colab or any other cloud service you use. Any account restrictions, suspensions, or unexpected charges are at your own risk.

### 3. Third-Party Models, Datasets & Generated Content
- Stelaxis enables downloading resources from HuggingFace / mirrors, ModelScope, Civitai, and direct URLs, as well as LoRA training and remote ComfyUI workflows. Stelaxis does **not** host, own, verify, or endorse any third-party models, datasets, or outputs.
- You are solely responsible for ensuring that you have the legal rights and licenses to use any datasets, base models, prompts, and outputs (including trained weights and generated images), and that your use complies with applicable laws, copyright, publicity, privacy rights, and model licenses.
- **Illegal, infringing, harmful, or abusive use is strictly prohibited.** All legal responsibility for how you use the software rests solely with you.

### 4. Dynamic Plugin Security Risks
- Stelaxis supports hot-installing third-party plugins from local folders or `.zip` archives. **Server-side plugins execute inside your local Node.js process and are NOT OS-level sandboxed.** The `permissions` field in a plugin manifest is informational disclosure only.
- Only install plugins from sources and authors you fully trust. The Stelaxis maintainers are not responsible for any damage, file modification, data exposure, network activity, or financial loss caused by third-party plugins.

### 5. Data & Training Artifact Safety
- While Stelaxis implements artifact integrity checks, isolated run directories, graceful-stop verification, and undo protections, no software can eliminate the risk of data loss from hardware failure, power loss, network drops, or cloud runtime reclamation.
- Always maintain independent backups of important datasets, captions, configurations, and trained weights.

### 6. No Affiliation or Endorsement
- Stelaxis is an independent open-source project and is **not affiliated with, sponsored by, endorsed by, or officially connected to Google / Google Colab, ComfyUI / Comfy Desktop, HuggingFace, ModelScope, Civitai**, or any other third-party platform or trademark holder.
- All product names, logos, and brands mentioned are the property of their respective owners and are used solely for identification and compatibility descriptions.

### 7. Updates
- Maintainers may update this disclaimer from time to time. Changes take effect upon publication in this repository.
