# 通用 AI 桌面端改造调研与验收

调研日期 2026-12-14 · 代码基线 `a38be5cd9e89f5702ed50432291e63aa2b2f98d7` · macOS · Node.js 24.24.0

**当前进度**　桌面端正在采用[统一对话](unified-conversations.md)。全局新建使用独立目录，项目内新建使用项目根目录。以下历史条目保留当时的模式名。[首版设计基线](v1/README.md)以 `custom@1f1b825` 为基线，已纳入轻量项目、跨会话记忆和资料检索。[批次 0](v1/batch0.md) 已完成离线实验。本文保留早期调研与编号。已在本地功能分支上开展[分批实现和验收](v1/development.md)，尚未发布。开发时结合下方 A01–A05、B01 和[新版验收计划](v1/acceptance.md)，完成后在[验收记录](#验收记录)追加证据。

**项目指令（2026-12-17 修订）**　[0.2.4 验收记录](project-instructions/verification.md) · [设计方案](project-instructions/README.md) · [验收标准](project-instructions/acceptance.md)。I08 两阶段已完成并按 14 项标准复核。P0 修复重复提交放行、路径及项目脚本识别。P1 增加后台指令清单、Shell 语法分析、操作范围声明与按预算保守加载。

## 产品方向

参考 Claude Desktop 的使用体验，保留 heyClaude 的远端 Claude Agent SDK 与本机工具执行架构。**不选项目也能启动完整 Agent 会话**，由应用分配独立工作目录，仍可在现有审批规则下创建文件、执行命令和继续任务。

建议让 Chat 承担日常问答和 Cowork 式任务，Code 保留显式选择项目、终端、工作树和改动审阅。平时隐藏服务器细节，连接异常时提供明确入口。侧栏集中放新建、搜索、收藏、项目、作品、定时任务和最近对话。对话中按需展开右侧作品预览。

首版演示路径为「打开应用 → 独立聊天与附件 → Code 生成项目资料 → 重启并新开项目 Chat → 换种问法找回决定 → 核对原文和更正」。优先验证 Mac。视觉参数、目录保留策略和实验默认值见[设计基线](v1/README.md)，排期未定。

## 能力与差距

| 范围 | 基线已有能力 | 后续工作 |
|---|---|---|
| 对话与 Code | 流式输出、模型和思考强度、公式与图表、历史分组、置顶、归档、分叉、终端、改动面板 | 重做入口、侧栏和状态展示，区分普通对话与项目工作区，回归旧会话 |
| 通用任务 | 联网搜索、网页读取、任务清单、子 Agent、并行会话、审批与断线续接 | 调整偏编程的系统提示词和工具选择，验证简单问题、写作、办公和研究行为 |
| 附件与作品 | 图片、工作区导入、PDF 及 Office 文本提取、文件预览、独立网页预览窗口 | 首条消息前导入、成品卡片、安全预览、版本、导出、作品库。Office 原版式预览和专业生成需单独验证 |
| 项目与记忆 | 以目录为主的项目分组、会话记录、草稿、会话内查找 | 项目指令和资料、全文索引、跨会话记忆及关闭、编辑、删除。可先评估本地 SQLite |
| 技能与连接器 | 本机 Skills、内建 MCP 转发、有限的桌面插件接口 | 通用 MCP 配置、凭据管理、授权和撤销。核心界面与会话管理需要改主程序 |
| 自动化与设备 | 本机定时调度、手机配对、网页操作与窗口截图 | 快捷唤起、听写、跨应用操作需系统集成。关机后执行和多设备同步需额外服务与隔离环境 |

## 实现约束

1. **目录分配时机**　[首页](../desktop/src/renderer/src/App.tsx#L140)会沿用当前或最近目录，缺少目录才弹窗。普通新对话应显式绕开这个回退逻辑。[附件](../desktop/src/main/attach-files.ts)依赖工作区，建议首次导入或首次发送时按需分配，草稿、失败重试和正式会话复用同一目录。
2. **存储与恢复**　[主进程](../desktop/src/main/index.ts#L608)要求目录已存在，[路径规则](../src/client/workspace-safety.ts#L97)拒绝应用数据目录及其子目录。用独立受管根目录，按连接和稳定的本地标识分配。在[会话元数据](../desktop/src/shared/types.ts#L346)区分受管目录与用户项目，避免 UUID 污染最近项目列表。[续接](../src/server/server.ts#L1341)和[分叉](../src/server/server.ts#L1388)都核对原路径，不能随意迁移。清理前检查分支、草稿和作品引用。
3. **权限边界**　交互原生 Auto 的独立目录是默认工作位置，普通文件工具可按次访问外部目标，Shell 仍以本机用户权限运行。保留交互、无人值守、原生 Auto 和 Bypass 的区别。自动分配目录不增加权限。网页作品沿用[预览隔离策略](../desktop/src/main/preview/manager.ts#L13)，不得把生成的脚本直接放进主界面执行。详见[安全模型](threat-model.md)。[第二阶段系统沙箱与原生 Bash 接管](execution-sandbox.md)暂缓，独立原型未合入。
4. **两端分工**　[服务端工具配置](../src/server/server.ts#L749)关闭原生文件和 Shell 工具，转发给本机。远端临时目录不能代替本机工作区。可先改桌面端验证独立会话，再评估[系统提示词](../src/server/server.ts#L227)、能力协商与旧服务端兼容。模型相同也不能保证回复与官方一致。
5. **发布边界**　保留上游许可，检查独立应用名称、Bundle ID、数据目录与更新渠道。分发前重新核对[官方认证规则](https://code.claude.com/docs/en/legal-and-compliance)。不预设可复用官方订阅登录或同步官方历史。已有手机配对与本机调度依赖桌面端在线。

## 首版验收清单

以临时目录、虚构数据和本机模拟服务执行。每项勾选代表该场景已验证，附证据后再更新。已有组件测试通过不能代替整条流程验收。

### 第一阶段　新建对话和 Code

- [ ] **A01** 分别从空历史和已有项目进入新对话。发送首条消息不弹选目录窗口，不沿用上一个项目，不往旧项目写入文件。
- [ ] **A02** 同时新建两条普通对话，各自生成同名文件。内容互不覆盖，文件工具拒绝跨目录访问。侧栏显示对话标题，项目选择器不出现受管目录。
- [x] **A03** 在普通对话里测试创建文件和执行无害命令。交互审批允许时观察结果，拒绝时确认没有副作用。不得默认为 Bypass。
- [x] **A04** 草稿添加附件后模拟连接失败再重试。保留文本、附件及原目录，只发送一次。重启后可继续会话并读取旧文件。目录丢失时明确提示，不回退到其他项目。
- [ ] **A05** 打开改造前的会话，再新建 Code 项目会话，检查原连接、目录、终端、差异、分叉与重连。切回 Chat 不改变正在执行的 Code 任务。

### 附件与文件

- [ ] **B01** 首条消息前添加图片、CSV 和 PDF，验证图片发送、文件导入、重名处理、取消及原件不变。简单问答不无故执行命令。

### 延后验收　完整作品体验

- [ ] **B02** 用两行数值 3、4 的 CSV 生成报告，确认结果为 7。继续要求修改标题，检查右侧预览、两个版本、回退和导出文件内容，重启后仍能找到作品。
- [ ] **B03** 用本地测试网页验证交互预览。脚本无法访问主窗口的桌面接口，未授权的网络、弹窗和下载被拒绝，关闭预览后对话可用。

## 后续候选阶段

| 阶段 | 方向 | 建议验收样例 |
|---|---|---|
| C | 已提前纳入首版设计的项目资料、搜索与记忆 | 见[记忆设计](v1/memory.md)和[验收矩阵](v1/acceptance.md)。语义召回为正式研发任务，默认开启与否看独立评测。后台整理延后 |
| D | 深度研究、MCP、办公生成 | 报告关键结论能回溯原文。撤销连接器后调用失败。实际打开导出的文档、表格和演示，核对版式与公式 |
| E | 系统快捷入口、语音、电脑操作、远程任务、同步 | 拒绝系统权限仍能聊天。离线实验区分纯远端任务和需要本机的步骤，重连不重复执行有副作用的操作 |

## 离线基线复现

日常回归运行 `sh scripts/fork-regression.sh`。下方保留调研时的命令，后续新增测试以脚本为准。合并上游时遵循[版本管理流程](fork-workflow.md)。

在仓库根目录、两端依赖已安装的环境执行。服务端用例需要监听本机回环端口。无需真实账号、远端部署或付费请求。

```sh
node --import tsx --test --test-reporter=spec test/workspace-safety.test.ts test/server-resume.test.ts test/server-fork.test.ts
(
  cd desktop && node --import tsx --import ./test/fixtures/host-path.mjs --test --test-reporter=spec \
    test/attach-files.test.ts test/workspace-import.test.ts test/document-preview.test.ts \
    test/drafts.test.ts test/session-connection.test.ts test/scheduler.test.ts test/preview-session.test.ts
)
```

## 验收记录

| 日期 | 版本与环境 | 编号或范围 | 结果与证据 | 尚未覆盖 |
|---|---|---|---|---|
| 2026-12-14 | `a38be5c` · macOS · Node 24.24.0 | 离线基线 | 上述两组分别通过 9/9、47/47，共 56 项。服务端恢复和分叉测试使用本机模拟服务 | 新界面、真实模型效果、实际远端部署、其他平台 |
| 2026-12-14 | 同上 | 独立目录可行性实验 | 临时脚本创建两个目录，调用现有 Workspace、WorkspaceFiles 和导入逻辑。复制 CSV、读入、写入预设 Markdown、预览读取、拒绝另一目录读取、关闭并重新打开均通过，原件不变 | 脚本未纳入回归套件。没有实测模型计算、应用自动分配、完整重启或 Shell 隔离 |
| 2026-12-14 | `1f1b825` + 独立探针 · Mac M5 | 批次 0 | [结果、脚本与复现步骤](v1/batch0.md) | 不含产品联调、封存评测和实账费用 |
| 2026-12-14 | `87a6485` 后的 1A/1B 修订构建 · Mac | A01–A05、B01 | [独立会话窗口测试](../desktop/test/managed-chat.e2e.ts) 和 [导航测试](../desktop/test/surfaces.e2e.ts)。A03、A04 按本机模拟服务验证通过。首轮文件、图片、重名、同名输出互不覆盖、窗口冷启动、旧会话和双入口均有检查 | A01/A02 仍需项目入口联调，A05 部分，B01 真实模型选工具未测 |
| 2026-12-15 | `4b17c17` + 本地增量 · macOS | 长期记忆 V2 M0–M5 | [分批记录、命令与结果](v2/implementation.md)。含 SQLite 迁移、隔离 SDK 和 Electron 模拟、同名项目及连接隔离、历史批次撤回 | 专用测试服务上的真实模型语义质量、真实计费、正式部署和个人历史处理 |
| 2026-12-17 | 0.2.4 · macOS arm64 | I08 P0、P1 及 I01–I16 回归 | [逐项证据及边界](project-instructions/verification.md)。真实模型选命令、临时项目验证实际落盘 | 动态脚本保留范围未知提示，Windows 未实测 |
| 2026-12-16 | 0.2.3 · macOS arm64 | 项目指令 I01–I16 | [验收记录与复现命令](project-instructions/verification.md)。含隔离窗口、真实 SDK、工作树和三轮模型复核 | I08 复杂 Shell 的目标范围仅可部分推断，Windows 未实测 |

后续按日期追加，注明提交或构建号、平台、验收编号、通过或失败、复现命令或脱敏截图链接及遗留问题。保留历史结果，回归失败时重新打开相应检查项。

## 官方参考

调研时查阅了 [Chat 与 Cowork 合并](https://support.claude.com/en/articles/16761823-claude-cowork-and-chat-are-one-claude)、[新版导航](https://support.claude.com/en/articles/18694317-get-started-with-the-new-look-in-claude)、[Claude Code 桌面端](https://code.claude.com/docs/en/desktop)、[Artifacts](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them)、[记忆与搜索](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context)、[MCP](https://code.claude.com/docs/en/agent-sdk/mcp) 和 [跨设备任务](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile)。官方功能随版本和套餐变化，验收以本仓库记录的场景为准。

### 2026-12-15 会话引用与跨会话读取

[设计与验收记录](v1/session-references.md)包含复制、标签、只读工具、跨连接确认和回归结果。当前仅在开发环境验收。
