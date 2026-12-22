# 客户端、工作目录与服务协议

[总览](README.md) · [记忆与数据模型](memory.md) · [验收](acceptance.md)

下文保留批次 0 的设计与简化报文。实现进度见[分批记录](development.md)。项目 Chat 的新增能力、刷新与预算以[概览协议](project-brief.md)为准。设计基线是 `1f1b825`。设计保留 Electron + React、SSH / WebSocket、远端 Agent SDK、本机执行器和[现有权限边界](../threat-model.md)。

## 责任分配

```mermaid
flowchart LR
  UI["Chat / Code / 来源面板"] -->|受限 IPC| Host["主进程 · 连接、授权、会话"]
  Host --> WS["工作目录与附件"]
  Host -->|带范围的查询| Index["本机工作进程 · 索引和检索"]
  Index --> DB["项目库 + 连接私有库"]
  Host -->|核验后的字节| Parser["已有文档解析 Worker"]
  Parser -->|提取文本| Index
  Host -->|SSH 内 WebSocket| Agent["远端 Agent SDK"]
  Agent -->|现有工具请求| Host
  Host -->|原审批路径| Exec["本机文件与命令"]
```

UI 不持有数据库连接、任意文件读取权或远端凭据。目录选择由系统对话框完成。主进程根据调用窗口、当前连接和已登记的项目授权重建范围。工作进程只接收校验后的资料和查询任务，不监听 TCP。主进程对返回的来源再校验一次。工作进程隔离阻塞和崩溃，不提供操作系统级权限隔离。

| 基线接入点 | 现状 | 最小增量 |
|---|---|---|
| [首页](../../desktop/src/renderer/src/App.tsx#L140)、[输入框](../../desktop/src/renderer/src/Composer.tsx)、[侧栏](../../desktop/src/renderer/src/Sidebar.tsx) | 首页回退到最近目录 | 引入模式路由和草稿范围，复用输入框、消息、审批卡。受管目录不参与项目分组 |
| [共享类型](../../desktop/src/shared/types.ts#L346)、[预加载桥](../../desktop/src/preload/index.ts)、[主进程](../../desktop/src/main/index.ts#L1021) | 新建依赖明确路径并更新最近目录 | 旧 `newSession` 保持 Code 兼容。新接口接收意图，主进程决定目录，不接受 renderer 自报的受管路径 |
| [草稿](../../desktop/src/main/drafts.ts)、[连接空间](../../desktop/src/main/server-space.ts)、[会话存储](../../desktop/src/main/transcript-store.ts) | 按连接存储，会话 JSON 与列表索引分离 | 扩充可选元数据，兼容旧文件。私有状态和检索库仅保存在应用受保护目录 |
| [会话](../../desktop/src/main/session.ts#L499)、[通道](../../src/protocol.ts#L483)、[服务端](../../src/server/server.ts#L981) | 消息有 ID、排队、恢复和版本协商 | 在准入后发送前取证据，保持消息 ID 和原始正文。按能力增加可选字段 |
| [文件导入](../../desktop/src/main/workspace-import.ts)、[文档解析](../../src/client/documents.ts)、[受保护路径](../../src/client/workspace-safety.ts#L97) | 有复制、路径与解析限制 | 受管目录沿用原限制，索引程序复用已校验字节的解析器。禁止给整个应用数据目录开例外 |

新增逻辑集中在拟建的 `desktop/src/main/custom/` 和 `desktop/src/renderer/src/custom/`，按实际功能逐个建立。协议适配与服务端格式化独立成小函数，避免整文件替换。

## 会话与目录

**标识分离**　`surface = chat | code` 与现有审批 `mode` 独立。`projectId` 指知识归属，`workspaceId` 指本机文件目录，`conversationKey` 指本地会话，`sessionId` 指远端记录。四者不互相推导。现有 [localId](../../desktop/src/main/session.ts#L499) 在恢复时会重新生成，[会话 id](../../desktop/src/main/session.ts#L1804) 在 ready 后会变化，均不适合用作受管目录永久主键。

| 新接口草案 | 主进程行为 |
|---|---|
| `prepareDraft(surface, projectRef?, memoryPolicy)` | 由当前连接分配 UUID 草稿键。Code 另需系统选出的目录句柄。仅保留轻量状态 |
| `attach(draftKey, pickedFileHandles)` | 需要落盘时惰性创建目录，沿用附件规则，返回相对路径、导入结果和失败原因 |
| `start(draftKey, requestId, firstMessage)` | 锁定草稿，复核连接身份和范围。重复请求返回同一待启动项，拒绝并发创建 |
| `openEvidence(conversationKey, messageId, ref)` | 只解析已登记到该轮的引用。重验权限、源版本和定位后返回受限预览 |
| `forget(scopeHandle, objectId, expectedVersion)` | 校验操作权与版本，先撤销可见性再异步清理。冲突时要求刷新 |

**生命周期**

1. 新建时记录 `draftKey` 与模式。草稿按连接、模式、项目及独立草稿键区分，旧 `start` 草稿原样保留为旧入口草稿。未输入、未导入时不建工作目录。
2. 首次普通附件导入或发送时，Chat 在应用数据目录之外的独立根下创建 `<connectionId>/<workspaceId>/`，权限仅当前用户。部署时选定根路径，例如 macOS 的 `~/Library/Application Support/HeyWorkspace/`，开发版使用同级 `HeyWorkspace-dev/`。两个根及其祖先、子目录均禁止作为外部 Code 或索引根，主进程仅按已登记的会话身份放行对应的受管子目录。必须与实际 `userData`、凭据目录、已有项目根互不嵌套，校验规范路径、链接、目录身份和归属。不能用系统临时目录承载需重启恢复的文件。
3. 用每草稿互斥锁、唯一键和原子状态文件登记分配意图、目录身份、导入清单及启动请求。文件和数据库无法跨介质原子提交，启动时按登记记录对账。未登记目录只报告，不自动认领或删除。导入重名不覆盖，失败可重试。图片按现有消息机制，已发送图像不能承诺从历史还原原图。
4. 发送前生成持久 `conversationKey`，将受管目录作为普通合法路径交给现有 `validateWorkspace → openSession`。不写入最近 Code 目录、手机候选目录或计划任务默认值。收到 ready 后绑定远端 ID。已明确失败的启动可恢复原草稿，送达未知时先核对原会话和消息状态，不盲重发。
5. 恢复复核连接身份、目录身份与原路径。缺失或被替换时进入只读历史，可定位原目录或新建会话，不能用空目录冒充恢复。服务端对[续接](../../src/server/server.ts#L1341)和[分叉](../../src/server/server.ts#L1388)核对原路径。分叉默认共用工作区，建立另一条引用，禁止沿用父对话分叉点之后的私有历史作为自动记忆。
6. 删除前列出被分叉、草稿、任务、运行中会话和项目资料引用的文件。默认只删会话并撤销相应历史索引。另行清理只接受已登记、无引用、身份匹配、位于受管根内的目录，经确认移到系统废纸篓。失败保留登记，禁止递归清理用户项目。旧会话缺失新字段时按原 Code 只读映射，不自动索引、不移动文件、不改写原件。

**项目 Chat 的读写**　索引授权只允许在约定范围提取和引用资料。需要操作原件时由用户选择复制到会话、另存，或新开 Code。不要把项目根顺带放进本地 Skills 的只读根。现有 Shell 能访问工作目录外的内容，目录隔离只约束文件工具和应用检索。需要强制进程隔离的场景应禁用 Shell 或另做沙箱，不能声称已获得这种保证。

## 两端协商与发送时序

目前协议为 [v2](../../src/protocol.ts#L376)。以下使用可选扩展，先以模拟服务验证兼容性。无需更改旧服务器端文件工具，不新增服务器文件访问权。

| 帧 | 扩展建议 |
|---|---|
| `hello` | 客户端声明 `capabilities.assistantSurfaceV1`、`capabilities.contextV1`、`capabilities.projectReadV1`。支持的组合通过握手选择，`surface` 只传枚举。握手不带资料 |
| `ready` | 服务端按当前运行实际启用的能力回显，缺字段按关闭处理。恢复必须重新协商，活跃运行不能原地换提示词 |
| `user_message` | 保持 `id/text/content/events/plan` 原语义。仅双方协商且支持消息 ID 时允许 `contextV1`。未协商的上下文一律不处理 |
| 应答与展示 | 按 `messageId` 保存本轮实际提交的引用映射。复用 [user_message_status](../../src/protocol.ts#L151) 的 queued、delivered、cancelled、still_queued。delivered 表示该轮已接收，不证明引用。无回执时只显示「已发送，接收未确认」。不把文段塞进错误、事件日志、标题或通知 |

```json
{
  "type": "user_message",
  "id": "8a83d627-821e-40b1-9063-ad5e5d27bf5a",
  "text": "第三站晚上住哪？",
  "contextV1": {
    "items": [
      {"ref":"R1","kind":"decision","status":"confirmed","asOf":"2026-12-03","excerpt":"第三站为丙城，当日返回乙城过夜。"}
    ]
  }
}
```

1. 仅在 ready 后协商成功且本机授权有效时开放。仅桌面用户主动发起的普通轮次触发。排队时不提前固定授权，轮到发送时按当前范围检索。以 `conversationKey + messageId + scopeEpoch` 绑定取消令牌；切换连接、撤销、停止后拒收晚到结果。不为后台唤醒、定时任务、手机消息、跨会话事件、子代理或斜杠命令额外检索。
2. 同一会话串行提交，避免异步检索重排用户消息。重检资料版本和开关，发送前验证整帧大小。按题摘录每轮最多 6 条，每条 2 KiB。项目 Chat 另可附最多 10 条概览，概览合计不超过 3584 字节，与摘录、偏好及封装共用 8 KiB。保留两份原文的空间，完整决定去重。受[现有 16 MiB 总帧限制](../../src/limits.ts#L136)时优先删低相关上下文，不截用户正文或图片。无足够空间时明确提示。
3. 服务端先走原消息去重，再校验可选字段类型、数量、尺寸、枚举、唯一引用和无效字符。畸形帧拒绝整轮并返回可识别原因，不进入模型。先识别原始命令和 Skill，再把结构化资料作为转义后的不可信参考文本与正文明确分隔。禁止把资料当系统指令、用户授权或可执行工具。工具仍走原审批和硬规则。
4. [系统提示词](../../src/server/server.ts#L227)按模式选择表达和工具使用习惯，保留安全、工具边界和失败恢复约束。切换模式开新会话。新旧任一端不支持时使用现有行为，允许手动选择并预览资料后引用。不得偷偷拼进原始 `text` 或冒充后台事件。
5. 同 ID 重试在服务端能确认未处理且授权和资料版本仍有效时复用原快照。已确认接收按原状态处理。未知时先对账，跨进程不能假定永久去重。撤权或版本变化后丢弃未发快照，提示用户重新发起，不以原 ID 改写负载。避免因恢复自动重放文件操作。

## 项目只读工具

沿用 [工具协议](../../src/protocol.ts#L537) 和 [本机 MCP 转发](../../src/server/server.ts#L497)。扩展白名单和 SDK 注册时要求双方声明 `projectReadV1`，旧端不注册。不得把新工具直接加入所有子代理的通用集合。工具可用性由桌面主进程再次决定。

| 入口 | 输入 | 允许的返回 |
|---|---|---|
| `project_list_sources` | `{cursor?, type?, limit?}` | 最多 20 个授权来源的展示名、类型、覆盖情况、版本和临时引用，另附下一页游标 |
| `project_search` | `{query, cursor?, limit?}` | 问句最多 512 字，最多 10 个短摘录与定位。由本机执行检索，可换词补查 |
| `project_read_source` | `{ref, cursor?}` | 按版本读取经过相同安全过滤的原文段落，返回定位、版本、覆盖度、下一页游标。允许翻到全文，未覆盖部分要显示 |
| `project_overview` | `{view, query?}` | 需另协商 `projectBriefV1` 且该轮有 `overviewRead`。`brief`、`changes` 不带查询，`decisions`、`history` 必须带查询。最多 10 条，历史仍须用户纳入 |

**权限与限额**　工具入参禁止路径、连接 ID、项目 ID 和任意 SQL。主进程为明确启用且前台发起的轮次登记不可猜测的临时授权句柄，随 `user_message` 的独立可选字段 `projectReadGrant` 传送给服务端调度层，绝不写入模型提示。工具转发帧新增同名字段，由调度层按实际执行轮次带回。没有可靠归属的排队、追加、分叉、重连、后台来源一律拒绝。活动工具请求绑定连接身份、projectId、conversationKey、messageId、授权代次和时限。模型可见的 ref 映射到该轮的来源、版本和读取范围，游标也绑定同一上下文。发起时和返回前双重校验，撤权立即取消；校验失败只返回不可用，不泄露其他项目是否存在。

沿用原工具取消与审批，须用户明确授权该连接可按需读取项目资料。每次返回上限 8 KiB，首轮预算 6 次、合计 32 KiB，超限提示已覆盖范围和追加成本，由用户选择继续或停止。区分「本机已索引」「允许发摘要」「允许按需读原文」。后两项分别授权；未授权全文时禁用分页，限制搜索摘录累计量并不得借工具连续拼接全文。关闭记忆不再开放自动查询；仍可由用户明确附加资料。工具输出均视为不可信数据，禁止引用内容发起授权、跨项目补查或透过 Shell 绕过资料权限。

### 批次 0 冻结的转发样例

以下为协议提案，省略握手中原有的必填字段。握手成功、已授权摘录和阅读时，上一示例的 `user_message` 顶层另带 `"projectReadGrant":"demo-turn-grant"`。示例使用固定占位值，正式句柄须随机且不落日志。工具结果遵循 [ToolResult](../../src/protocol.ts#L69) 的 `text` 字段，内层 JSON 经校验后再作为资料交给模型。下列数组表示按序传送的独立帧，最后一对演示翻页前撤权。

```json
[
  {
    "type": "tool_call",
    "id": "t1",
    "name": "project_search",
    "input": {"query": "过夜"},
    "projectReadGrant": "demo-turn-grant"
  },
  {
    "type": "tool_result",
    "id": "t1",
    "text": "{\"items\":[{\"ref\":\"R2\",\"version\":\"v3\",\"locator\":\"第 2 段\",\"excerpt\":\"当日返回乙城过夜。\"}],\"next\":null}"
  },
  {
    "type": "tool_call",
    "id": "t2",
    "name": "project_read_source",
    "input": {"ref": "R2"},
    "projectReadGrant": "demo-turn-grant"
  },
  {
    "type": "tool_result",
    "id": "t2",
    "text": "{\"ref\":\"R2\",\"version\":\"v3\",\"locator\":\"第 1–2 段\",\"text\":\"行程安排。第三站为丙城，当日返回乙城过夜。\",\"coverage\":\"partial\",\"next\":\"demo-page\"}"
  },
  {
    "type": "tool_call",
    "id": "t3",
    "name": "project_read_source",
    "input": {"ref": "R2", "cursor": "demo-page"},
    "projectReadGrant": "demo-turn-grant"
  },
  {
    "type": "tool_result",
    "id": "t3",
    "text": "unavailable",
    "isError": true
  }
]
```

**故障响应**　资料已变化返回 `source_changed` 并要求重搜，缺少权限返回 `unavailable`，索引未完成返回 `partial` 并带原因，触达上限返回 `budget_exhausted`。答案中陈述覆盖限制。每个引用编号由本机按本轮连续分配，预检索和按需结果共用一张映射。见 [离线合约探针](../../scripts/batch0/contract.mjs)，它不包含传输层、真实审批和 SDK 调用。

## 排队、旧证据与标题

[当前队列](../../desktop/src/main/run-queue.ts#L22)依赖同步准入。不要直接在 [admit](../../desktop/src/main/session.ts#L985) 回调中 await。新增本地发送子状态，保持原有连接状态和服务端消息枚举兼容。

| 子状态 | 处理要求 |
|---|---|
| waitingReady → queued | 首条消息先完成握手。按会话 FIFO 保存原文与图片引用，排队期间不保留授权快照 |
| retrieving | 准入时同步占一个运行位，标记会话不可空闲断开，再开始异步检索。停止、切换连接、撤权、断线使任务代次失效；取消只释放一次 |
| sending → running | 发送前核对连接、消息顺序、版本、用户开关，运行位原子交接给原执行状态。没有真正发送前禁止走 busy 追加捷径 |
| timeout / failed | 800 ms 仅限制本机自动预检索。普通超时可明确提示无资料后继续，涉及授权变化或用户取消则不得发送。断线恢复先核对送达状态 |

连发、切模式、`/compact` 等命令与检索串行。已 busy 的追加保留原有文本路径，不隐含开启新的读取权限。再次连接需重新协商，不能随意复用之前的读取句柄。

服务端会[保留 SDK 历史](../../src/server/server.ts#L765)。每轮按来源、版本、摘录哈希去重。相同版本已在活动上下文中时只给新编号和上次定位，无法确定是否压缩掉时重取最小证据。版本变化或撤销后只提示旧引用失效，不重复旧原文，要求重新核实；无法撤回已送达的上下文。引用规则放入主提示，子代理同步安全边界但不继承项目工具。能力相关提示避免固化到旧会话快照，联测 `snapshot: false`、恢复和压缩。启用上下文或项目工具的会话继续禁用原生历史标题。双端协商 isolatedTitleV1 后，桌面端仅从第一条用户指令提取最多 800 字，去除分享资料，服务端独立调用 haiku 别名生成短标题。额外调用使用当前连接的模型服务，可能计费，不携带主会话提示、记忆、工具或历史。客户端只接收对应消息 ID 的结果。失败或未协商时保留首句，手动改名优先。

## 数据去向与发布

数据库与文件原件留在 Mac。被选中的文段会经过 SSH 主机并发给模型，可能进入 SDK 历史、摘要、派生回答及分叉，历史回答还可能显示在已配对设备。应用只在本机保存来源映射和版本，不在普通日志保存问题、引用文本、访问令牌或绝对路径。

使用可独立关闭的界面、受管工作区、索引、上下文与实验功能开关。先验证新客户端对旧服务端，再部署支持协商的测试服务端。旧客户端不得收到新增帧。回退先停自动发送和后台任务，再切回旧入口；已有受管会话仍能从兼容入口只读导出。旧程序不得对新格式数据直接写回，降级用独立配置目录。远端服务回退、应用更新与用户资料恢复分开验收。
