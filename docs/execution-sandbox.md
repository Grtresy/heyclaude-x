# 第二阶段 · 本机沙箱与原生 Bash 跨机执行

**第二阶段暂缓。** 保留[第一阶段的交互原生 Auto](unified-conversations.md)和现有 MCP 转发。2026-12-18 完成的独立原型仅用于验证，未合入客户端或服务端。恢复研究前先看下文的反例与重启条件。

## 为什么停在第一阶段

最初故障发生在独立对话。用户指定 Downloads 里的 CSV，客户端项目指令复核却连续拒绝了 `wc`、`head`，甚至 `pwd; ls -la`。目标是让项目和独立对话都能处理用户指定的文件、运行命令和使用系统 SSH，同时减少重复审批。

当前[远端 SDK 配置](../src/server/server.ts#L877)关闭内置 Shell 和文件工具，通过本地 MCP 工具转发。[客户端](../desktop/src/main/session.ts#L3001)在交互原生 Auto 下不再用指令索引否决已放行的普通调用。[文件工具](../src/client/tools.ts#L144)按次核对真实目标，[Shell](../src/client/shell.ts#L162)以本机用户权限运行。SDK 主动请求确认、非原生回退、无人值守和专用权限仍按各自规则处理。第一阶段已覆盖原问题，新增沙箱会带来工具兼容和维护成本，当前没有决定改变默认行为。

**仍有风险。** 审批可以判断用户意图，无法保证安装脚本、子进程和远端命令只产生预期效果。普通 Shell 能接触工作目录外的数据。远端服务的可信性仍是前提。Mac 上的沙箱也不能限制 SSH 登录后远端账户本来拥有的权限。详见[安全模型](threat-model.md)。

## 调研结论与保留的选择

- [Codex 的审批与安全机制](https://developers.openai.com/codex/agent-approvals-security)将默认执行范围与审批者分开。此前本机 Desktop 主会话抽样中，50 个项目目录样本与 13 个自动分配目录样本都记录了 `workspace-write`、`on-request`、`auto_review`。分组依据是路径，样本只能说明本机当时的配置。
- [Claude Code 的 Bash 沙箱](https://code.claude.com/docs/en/sandboxing)约束实际进程，远端的沙箱不会自动约束 Mac。若重启，优先评估方案 B。该方案为两类会话采用相同策略，普通文件默认可读，敏感位置另行保护，默认可写工作目录和专属临时目录，其他写入尽量按次自动审批。没有明确额外授权时保留限制。上述范围尚未实现。
- **SSH 沿用系统 OpenSSH**。保留 Host 别名、IdentityFile、ProxyJump 和系统认证方式，暂不另建 SSH 执行服务或服务器清单。当前 Shell 函数曾经由跳板机只读连接成功，这不代表启用沙箱后同样可用。[官方 SSH 排障说明](https://code.claude.com/docs/en/sandbox-troubleshooting)指出普通 SSH 可能忽略网络代理。开放整个密钥目录或 Agent Socket 会扩大其他进程的访问能力。不能仅凭命令名自动解除沙箱。
- **两个决定可以分开。** 若只需要限制本机读写，先评估在现有 MCP 执行端增加系统沙箱，并覆盖文件工具、前后台 Shell、monitor 和子进程。若要保留内置 Bash 的专用审批语义，再评估下述接管路线。两者都暂缓。

## SDK 的接管位置

以 Claude Agent SDK `0.3.322`、配套 CLI `2.1.322` 为准。以下包含原型之前的接口调研和单机探测，未计入后面的 52 组。

| 接口 | 能与不能做的事 |
|---|---|
| [Hooks](https://code.claude.com/docs/en/agent-sdk/hooks) 与 [权限回调](https://code.claude.com/docs/en/agent-sdk/permissions) | PreToolUse 能看到结构化输入，但发生在完整审批前。预授权调用可能跳过 canUseTool。PostToolUse 对前台命令已经太晚，后台命令还可能只完成了任务登记。 |
| [toolAliases 与 spawnClaudeCodeProcess](https://code.claude.com/docs/en/agent-sdk/typescript) | 别名在工具解析前生效。单机对照中，Hook 看到的是 MCP 身份，原生 Bash 参数级拒绝规则没有等价生效。自定义启动函数控制整个 CLI 进程。 |
| [CLAUDE_CODE_SHELL_PREFIX](https://code.claude.com/docs/en/env-vars) | 可以在原生 Bash 放行后包装 Shell 启动，取回输出和退出码。也可能包装其他 Shell 调用。内置 Read、Write 不经此入口。不可将整段 Linux 初始化脚本搬到 Mac。 |
| SDK 内部远程消息 | 运行时代码出现 remote_tool_call、remote_plumbing_call 等名称。该版本未找到公开的第三方执行端注册与授权契约。当前服务端的 [autoModeVerdictTools](../src/server/server.ts#L805) 也是内部字段，不能作为独立的提权凭证。 |

## 独立原型与五项判定

远程测试机上的 Linux CLI → 原生权限流程 → Prefix 包装器 → 实验中继 → SSH 标准流 → Mac 固定样例执行器 → CLI 工具结果。另在 Mac 运行同版 CLI 对照。模型由回环 API 模拟，需要人工判断的提示由测试回调回答。Mac 只运行预定义样例，在临时目录限制写入并禁用网络。没有开放任意远程命令执行。

Linux 与 macOS 各 26 组，分别产生 14、15 次 Mac 样例调用。**52 组记录与预期相符，其中包含拒绝、失败和反例。** 下列英文名对应日志中的 test 字段。

| 要验证的问题 | 实际观察 | 判定 |
|---|---|---|
| 1. 能否取得最终批准的纯命令 | approved、revised 可借助回调与测试标记关联原始及改写后输入。preallowed、auto 跳过提示回调。Prefix 收到包含环境快照、工作目录处理的脚本。 | 部分可行。缺少覆盖每次调用的审批后结构化输入。 |
| 2. 能否确认获批沙箱外执行 | outside 与 box-restricted 都请求 dangerouslyDisableSandbox 且回调允许，后者仍观察到 SANDBOX_RUNTIME。auto-outside 因模拟环境缺少真实安全分类器而被拒绝。 | 不能仅凭申请字段、allow 或环境变量推断本机权限。真实 Auto 正向提权未验证。 |
| 3. 能否保证命令绝不在服务器执行 | denied、missing、disconnect、cancel 未生成 CLI 侧样例文件。missing 返回 127。prefix-omitted 漏配包装器时在 Linux 创建了文件。write-control 也由 CLI 直接写入。 | **未通过。** 包装器存在但启动失败和根本没有配置包装器，结果不同。 |
| 4. 并发、子代理、后台能否准确关联 | concurrent 两条调用逆序返回且正确匹配。duplicate 的相同命令出现两个候选，原型拒绝。tagged-pair 加不同注释后可区分简单 echo。child 取得子代理 ID。background 的 PostToolUse 可早于包装器进场。 | 部分可行。Prefix 未携带原生调用 ID。测试注释可能改变命令或审批语义，不能推广。 |
| 5. Linux 到 Mac 能否往返 | approved 返回 Darwin、本地路径与文件标记。exit7 回传错误输出和退出码。sandbox 的 Unix Socket 在 Mac 成功，在 Linux 报 PermissionError。box 通过专用测试目录交换数据后成功，Linux 仍有临时 .bashrc 访问警告。 | 固定样例可行。未证明任意脚本、交互终端或真实 SSH 管理兼容。 |

disconnect 只切断包装器和中继，cancel 发生在 Mac 执行前。没有验证 SSH 物理断线、执行中断网后的重放、后台任务重启恢复，也没有验证所有服务端系统调用。

## 何时重启，先验证什么

出现需要隔离陌生代码或无人值守作业的实际需求，或 SDK 提供正式的审批后执行接口时，再与用户确认是否重启。不要将本节当作已排期开发任务。

1. **先复核版本和证据。** 对照 package-lock.json、SDK 类型和实际运行时，重查原生工具接管、调用 ID、权限结果。保留遗漏 Prefix、相同命令并发、沙箱外请求仍受限三个反例。
2. **接管路线先解决远端隔离。** 在独立环境验证漏配、启动失败、断线和升级时均无法在服务器执行本地任务。继续关闭不受控的内置文件工具。不能只依赖环境变量。
3. **验证授权绑定。** 经用户同意使用真实分类器做可逆的允许和拒绝对照。最终参数、会话、子代理、调用 ID、目录和沙箱范围须能逐次核对。未知结果不扩权，已发生副作用的命令不自动重跑。
4. **再验证日常兼容。** 在两类会话复测外部 CSV、保存到桌面、SSH 别名与跳板机、Git、后台命令、并发同参、取消和断线恢复。若接管条件仍不满足，继续使用 MCP。

## 离线复核

原型在同级目录 `../claude-approval-lab`，独立于仓库。换机或新建检出时需要单独保留该目录。从 heyClaude X 仓库根目录运行以下命令，无需连接服务器或模型。

```sh
cd ../claude-approval-lab &&
shasum -a 256 -c SHA256SUMS &&
python3 verify.py
```

先读 README.md、observations.txt，再按场景查 linux.jsonl 和 darwin.jsonl。linux-before-deps.jsonl 是缺依赖时的诊断，不计入 52 组。observe.mjs 驱动 SDK，prefix.py 记录包装器输入特征，run.py 核对固定样例并回传结果，isolate.sh 负责 Linux 隔离启动。重跑前复制原型目录，避免覆盖原始日志。服务器临时运行环境已清理。
