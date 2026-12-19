# 团队协作与安全规范（CONTRIBUTING）

本项目采用 **小团队高效直推 `main` 工作流**，请所有协作者遵守以下约定：

## 1. 邀请协作者加入私人仓库
在 GitHub 仓库页 **Settings → Collaborators → Add people** 添加成员，或运行：
```powershell
gh api -X PUT "repos/clairwynn/nova-studio/collaborators/<github_username>" -f permission=push
```

## 2. 日常同步与提交流程（PowerShell 5.1）
首次克隆后建议开启 rebase 拉取：
```powershell
git config pull.rebase true
```

每次开发与提交：
```powershell
# 1. 拉取他人最新改动
git pull --rebase origin main

# 2. 运行全量类型检查、单测与构建门禁
pnpm verify
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 3. 检查变更清单并扫描暂存区确认零密钥泄露
git status --short
git add <改动文件>
git diff --cached | Select-String -Pattern "hf_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|ya29\.[A-Za-z0-9._-]{20,}|AIza[A-Za-z0-9_-]{25,}|GOCSPX-[A-Za-z0-9_-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----"

# 4. 提交并推送
git commit -m "feat(plugin): 简要说明改动"
git pull --rebase origin main
git push origin main
```

## 3. 禁止提交项
- 任何密钥、Token、`.env*`、`data/`、`*.db`、`colab-playground/`、构建产物 `dist/` 与 `target/`。
- 严禁在代码中硬编码个人本机盘符路径（所有个性化路径通过「系统设置」存入本机 `data/nova.db`）。
