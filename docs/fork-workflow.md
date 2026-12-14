# heyClaude Fork 版本管理

日常工作使用 [Grtresy/custom](https://github.com/Grtresy/heyclaude-desktop/tree/custom)。[原作者 main](https://github.com/CosmoFrontProject/heyclaude-desktop/tree/main) 通过 `upstream` 获取，自己的 GitHub 仓库通过 `origin` 推送。GitHub 默认页保留原版基线，打开 PR 时核对仓库和目标分支。

| 分支 | 起点与用途 | 合入方式 |
|---|---|---|
| `main` | 上游镜像，无定制提交 | 仅快进到核对过的 `upstream/main` |
| `custom` | 长期产品主线，保存可用版本 | 审阅和验收后合入，禁止强推 |
| `feature/*`、`fix/*` | 从最新 `custom` 创建，一次解决一件事 | PR 到本 Fork 的 `custom` |
| `sync/*` | 从最新 `custom` 创建，一次同步一个上游版本 | 保留合并提交，禁止 Squash 或 Rebase 合入 |

自动化开发可在临时分支前加 `codex/`。下文以此为例。分支合入并核对远端后可以删除临时分支。不要在已发布的长期分支上 rebase 或用强推纠正历史。

## 新克隆初始化

以下适用于 `origin` 已指向本 Fork、初始分支为 `main` 的新克隆。已有仓库先检查 `git remote -v` 和 `git branch -vv`，跳过已完成的步骤。配置仅针对当前仓库。

```sh
git remote add upstream https://github.com/CosmoFrontProject/heyclaude-desktop.git
git remote set-url --push upstream disabled://upstream
git config --local remote.pushDefault origin
git config --local push.default simple
git config --local pull.ff only
git config --local branch.main.mergeOptions --ff-only
git config --local rerere.enabled true
git config --local rerere.autoupdate false
git fetch --no-tags upstream main
git fetch --no-tags origin
git switch --track origin/custom
```

禁用上游推送地址可防止误推。`rerere` 可以在工作区复用冲突解法，仍需人工核对和暂存。上述本地设置不会随克隆传播，也不会阻止直接在 `main` 提交。开始改动前先看 `git status -sb`。

## 开发与评审

1. 在干净工作区执行 `git switch custom`、`git pull --ff-only origin custom`，再执行例如 `git switch -c codex/feature/managed-workspace`。如果本地有未发布的提交，先确认是否属于本次开发。
2. 将定制逻辑放在独立模块。上游入口只保留必要接线。涉及协议、权限、存储或恢复时覆盖旧版本和拒绝分支。每个提交保持单一目的，按路径暂存，检查 `git diff --cached` 和 `npm run check`。
3. 按[贡献指南](../CONTRIBUTING.md)检查类型和两端构建，再运行 `sh scripts/fork-regression.sh`。新增定制测试时同步更新[回归脚本](../scripts/fork-regression.sh)。在 PR 中写明影响范围、测试平台、证据和未覆盖项，关联[验收编号](desktop-roadmap.md#首版验收清单)。
4. 推送临时分支时使用 `git push -u origin HEAD`。若使用 GitHub CLI，创建草稿 PR 时显式指定 `--repo Grtresy/heyclaude-desktop --base custom --head 分支名`，避免默认投向原作者或镜像分支。

## 检查与同步上游

每天检查一次，有重要修复时优先评估。日常检查与实际合并分开。在 `custom` 或包含下列脚本的分支运行：

```sh
sh scripts/fork-status.sh --fetch
```

[检测脚本](../scripts/fork-status.sh)仅获取上游 main 并比较已提交历史，省略 `--fetch` 可离线检查本地引用。它分别报告镜像和产品尚未包含的提交，即使镜像已更新也能发现产品遗漏。预合并使用 Git 2.38+ 的 `merge-tree`，可能写入临时 Git 对象，保持分支、暂存区和工作区不变。若历史异常、远端获取失败或检测报错，先调查原因。文本合并无冲突仍需行为验收。

### 1. 更新镜像

确认工作区干净，当前没有进行中的合并。逐行执行，任一步失败即停。先核对两条长期分支的本地与远端差异，发现额外提交或分叉时先调查，不能强制对齐。

```sh
git fetch --no-tags origin
git switch custom
git merge --ff-only origin/custom
git rev-list --left-right --count custom...origin/custom
sh scripts/fork-status.sh --fetch
git merge-base --is-ancestor origin/main upstream/main
git switch main
git merge --ff-only upstream/main
git push origin main
git switch custom
```

上面的 `custom...origin/custom` 应为两个零。若预判有冲突，先审查冲突清单，决定继续后仅在下一步的临时分支解决。镜像已一致时跳过更新镜像。若 `custom` 已包含目标提交，无须再创建同步分支。

### 2. 临时分支集成

```sh
git switch -c "codex/sync/$(date +%Y%m%d)-$(git rev-parse --short main)" custom
git merge --no-ff --no-commit main
git status --short
git diff --name-only --diff-filter=U
```

每个冲突分别检查上游修复与定制行为，复核 `git rerere diff`，按文件执行 `git add -- 文件路径`。避免整批选用 ours 或 theirs。重点核查会话目录、附件导入、审批、断线续接、协议兼容、更新渠道和 CI。需要放弃尚未提交的合并时，在该临时分支执行 `git merge --abort`。

### 3. 验收与合入

确认已无未解决条目。先审阅依赖、工作流及脚本差异，锁文件变化时重新安装依赖。执行以下检查，并回归受影响的手动场景。

```sh
git diff --cached --stat
git diff --cached --check
npm run check
npm run typecheck
npm --prefix desktop run typecheck
npm run build:server
npm --prefix desktop run build
sh scripts/fork-regression.sh
```

验收通过后在临时分支提交合并，消息中记录上游 SHA。向本 Fork 的 `custom` 提 PR 时选择 **Create a merge commit**。若采用本地合入，先刷新 `custom` 再对已验证的同步分支执行 `git merge --ff-only 分支名`，随后 `git push origin custom`。如主线已前进，在临时分支合入最新主线后重新验收。推送后执行 `git fetch origin` 和 `git merge-base --is-ancestor 上游目标SHA origin/custom` 核对历史。

[Fork 回归](../scripts/fork-regression.sh)包含项目 Chat 新会话的[合成交接对照](v1/project-brief.md)。复测不需要模型文件或服务器。同步上游涉及会话、工具、连接或索引时，同时核对[试用版](v1/trial.md)的授权、原文跳转和撤权路径。模拟回答、自动送达和真实模型效果分别记录。

本 Fork 的[源码检查](../.github/workflows/test.yml)对 `custom`、同步分支的推送及 PR 执行回归。[Windows 检查](../.github/workflows/test-windows.yml)按变更路径触发。完整离线套件仍需在 Linux 执行或手动调度。每次合并以实际检查结果为准。

## 回退与发布

- 合并前发现问题，保留临时分支调查，继续使用原 `custom`。已发布后从 `custom` 建修复分支，检查 `git show --no-patch --pretty=raw 合并SHA`。确认第一父提交为合入前产品主线后，使用 `git revert -m 1 合并SHA` 并重新验收。普通提交使用 `git revert 提交SHA`。
- 回退合并后 Git 仍记得已合入的祖先。恢复时先处理回退提交或单独补修，不要指望再次合并同一上游提交就能恢复代码。存储迁移和远端服务另做兼容验证，回退 Git 不会回退用户数据。
- 仅在正式发版时从已验收的 `custom` 创建独立带注释标签，例如 `custom-v0.1.0`。发布记录写明产品 SHA、上游 SHA、平台、验收记录和回退版本。只推指定标签。保持应用名、Bundle ID、数据路径、签名与更新源独立，尚未配置时保持普通构建不自更新，详见[打包说明](handbook.md#打包与自动更新)。
