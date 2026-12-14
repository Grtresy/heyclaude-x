# 研究依据与可复现实验

下文三个早期探针用于解释设计由来。当前选型、失败用例和实测门槛见[批次 0 报告](batch0.md)。

2026-12-14 · [设计总览](README.md) · [记忆方案](memory.md) · [验收计划](acceptance.md)

两篇 Anthropic 文章已复核，旧的 `/engineering/` 和 `/news/` 入口分别重定向至下表中的 `/research/` 网址。

**结论**　项目范围解决「能看哪些」，索引解决「能不能找到」，决策记录解决「现在以什么为准」。在本仓库中，优先修补文档发现、中文检索和项目来源定位，同步评测向量，后台提炼延后。单独增加一份摘要无法解决漏检、撤权和失效。

## 外部证据如何影响设计

| 资料 | 能支持什么 | 本项目的选择 |
|---|---|---|
| [Claude 的项目记忆和历史搜索](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) | 项目记忆、工作区以外的偏好和历史检索可以分别管理 | 提供明确项目范围和开关。首版默认隔离，不能直接继承官方账号记忆 |
| [Claude Code 的记忆机制](https://code.claude.com/docs/en/memory) 与 [Agent SDK 提示配置](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts) | 项目指令依赖加载来源和运行目录，自动笔记与项目指令是不同机制 | 当前远端 cwd 和空 `settingSources` 不能保证本地 `CLAUDE.md` 自动可用。显式授权、本机解析、按轮提供 |
| [Anthropic 关于记忆组成的实验](https://www.anthropic.com/research/components-of-agent-memory) | 在其特定资料集上，整理后的知识与搜索配合有益；单用整理结果可能丢失细节 | 用可回查的概览和原始资料双路径。后台整理作为对照实验，外部得分不当成本产品指标 |
| [上下文增强检索](https://www.anthropic.com/research/contextual-retrieval) | 片段缺少出处时可能丢失含义，词法与语义召回可互补 | 先把章节、表头和来源放进片段。只对高价值难题评估额外模型生成的上下文 |
| [LongMemEval](https://arxiv.org/abs/2410.10813) 与 [MINTEval](https://arxiv.org/abs/2605.18565) | 记忆需要覆盖更新、多事件干扰、跨历史推理和信息不足 | 独立计分有效结论、反证与拒答，加入同名跨项目干扰 |
| [SQLite FTS5](https://sqlite.org/fts5.html) | 默认 unicode61 按连续字符分词，trigram 的 MATCH 不能命中不足三个字符的查询 | 采用中文双字补充、标识符精确键与同义扩展。不能只启用 FTS5 就宣布支持中文 |
| [Node SQLite](https://nodejs.org/api/sqlite.html) 与 [Electron 进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model) | DatabaseSync 同步执行，Electron 可将工作移出渲染和主进程 | 单独工作进程持有 SQLite，主进程只调度、授权和校验。发布包另做运行时探测 |
| [BGE small zh](https://huggingface.co/BAAI/bge-small-zh-v1.5) 与 [multilingual E5 small](https://huggingface.co/intfloat/multilingual-e5-small) | 分别作为中文和跨语种候选，模型卡提供使用条件 | [批次 0](batch0.md) 已固定两个量化版本做 CPU 初测。正式分发前另核许可、包体和目标运行时 |

## 仓库核查

- [SDK 会话创建](../../src/server/server.ts#L727) 使用服务器的每会话目录，[工具配置](../../src/server/server.ts#L749) 将本机操作转发到客户端。没有证据表明远程 SDK 自动加载了 Mac 目录中的项目规则。仅在远端启用项目来源仍无法解决客户端目录位置问题。
- [搜索工作线程](../../src/client/search/worker.ts#L176) 会跳过判为二进制的内容；[按名读取](../../src/client/tools.ts#L287) 可以提取 Office 和 PDF。搜索不到与解析不了需要分别呈现。
- [客户端发送](../../desktop/src/main/session.ts#L933)区分显示正文和实际负载，[服务端收取](../../src/server/server.ts#L981)处理去重、事件和斜杠命令。已有事件的含义固定，拼接前缀会干扰命令识别和消息来源归属，因此建议加独立可选字段。
- [服务端内存提示](../../desktop/src/renderer/src/MemoryCard.tsx)处理的是服务器可用内存，不能作为跨会话长期记忆的实现。历史索引、项目决定和偏好分别建模。

## 探针一　文件搜索与直接读取

在仓库根目录、两端依赖已安装的 macOS 环境执行。只在临时目录创建虚构文件，用完清理，无真实账号与模型请求。

```sh
node --import tsx --input-type=module <<'NODE'
import {mkdtemp,realpath,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Workspace} from './src/client/tools.ts';
import {makeDocx,wordParagraph} from './test/fixtures/documents.ts';
const tmp=await realpath(await mkdtemp(join(tmpdir(),'hc-memory-test-')));
const ws=new Workspace(tmp);
try {
 await writeFile(join(tmp,'draft.md'),'12月1日 讨论稿：计划在丙城住宿，待确认。');
 await writeFile(join(tmp,'decision.docx'),makeDocx(wordParagraph('12月3日 已确认：仅在甲城和乙城过夜，丙城当日往返。')));
 for(const pattern of ['住宿','过夜','丙城']) console.log(pattern,(await ws.run('grep',{pattern,path:'.'})).text);
 console.log('DOCX', (await ws.run('read_file',{path:'decision.docx'})).text);
} finally {await ws.close();await rm(tmp,{recursive:true,force:true})}
NODE
```

本轮复测结果为「住宿」和「丙城」只命中旧草稿，「过夜」没有匹配，三次均提示跳过二进制文件。直接读 `decision.docx` 可见 12 月 3 日决定。这说明存在一种可以复现的漏检路径，未据此诊断任何真实历史对话。

## 探针二　中文短词

将以下命令在仓库根目录执行。若要在 macOS 的仓库 Electron 下复测，将第一行的 `node` 替换为 `ELECTRON_RUN_AS_NODE=1 desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`。仅用内存数据库。

```sh
node <<'NODE'
const {DatabaseSync}=require('node:sqlite');
const db=new DatabaseSync(':memory:');
console.log(process.versions.node,process.versions.electron,db.prepare('SELECT sqlite_version() AS version').get());
const body="计划在丙城住宿，待确认";
const pairs=s=>[...s].slice(1).map((c,i)=>s[i]+c);
for(const mode of ['unicode61','trigram','bigram']){
 db.exec("create virtual table docs using fts5(body, tokenize='"+(mode==='bigram'?'unicode61':mode)+"')");
 db.prepare('insert into docs values(?)').run(mode==='bigram'?pairs(body).join(' '):body);
 console.log(mode,['住宿','丙城','丙城住宿','过夜'].map(q=>db.prepare('select count(*) as n from docs where docs match ?').get(mode==='bigram'?pairs(q).join(' AND '):q).n));
 db.exec('drop table docs');
}
NODE
```

在 Node 24.24.0 / SQLite 3.54.1 与 Electron 45.3.2 的 Node 模式（Node 24.22.2 / SQLite 3.53.4）结果相同。1 代表这一行被返回。

| 分词方案 | 住宿 | 丙城 | 丙城住宿 | 过夜 |
|---|---:|---:|---:|---:|
| 默认 unicode61 | 0 | 0 | 0 | 0 |
| trigram | 0 | 0 | 1 | 0 |
| 手工生成相邻双字 | 1 | 1 | 1 | 0 |

双字方案仅验证本例，不是完整中文分词器。生产实现需按 Unicode 码点处理、剔除跨标点组合、限制查询长度和复核词序。Electron 运行输出另有 macOS `task_name_for_pid` 诊断，进程退出码为 0，两组查询均完成。该探针不能验证最终签名应用或工作进程的模块可用性。

## 探针三　跨格式排序、隔离与重建

用临时 SQLite FTS5 表分别写入 A、B 两项目。A 的原件为探针一两份文件和日期更晚的未确认提议。B 放入同主题的已确认干扰项。以 `read_file` 提取正文，手工词表扩展「住宿、过夜、住哪、住在」。先限制项目，再按测试标记和全文排名排序。关闭数据库后重开。

| 输入 | 本轮实际输出 |
|---|---|
| 我们住哪？ / 丙城能住宿吗？ / 哪里过夜？ | 三次均为 `decision.docx → draft.md → later.md`，项目 B 未返回 |
| 替换 Word 并重建 | 可读取「12 月 5 日，只在甲城过夜」 |
| 删除 Word 并重建 | 只剩两份提案，旧文件未返回 |

下方保留完整测试夹具。用 `已确认` 文字模式仅模拟人工标注，故意没有把它作为生产规则。这里是重建索引，不是监听增量更新；关闭再打开的是数据库，不是整套桌面应用。没有检验模型理解、泛化、隐私隔离强度或中文语义向量效果。

<details>
<summary>运行临时测试夹具</summary>

```sh
node --import tsx --input-type=module <<'NODE'
import {mkdtemp,realpath,writeFile,rm,unlink, readdir} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Workspace} from './src/client/tools.ts';
import {makeDocx,wordParagraph} from './test/fixtures/documents.ts';
import assert from 'node:assert/strict';
const tmp=await realpath(await mkdtemp(join(tmpdir(),'hc-memory-test-')));
const dbName=join(tmp,'idx.sqlite');
let db=new DatabaseSync(dbName);
db.exec("CREATE VIRTUAL TABLE idx USING fts5(project UNINDEXED, path UNINDEXED, body UNINDEXED, confirmed UNINDEXED, terms)");
const vocab=['住宿','过夜','住哪','住在','当日往返','丙城','甲城','乙城'];
const tokens=s=>vocab.filter(t=>s.includes(t));
async function scan(){
 const ws=new Workspace(tmp);
 try{
 db.prepare('DELETE FROM idx WHERE project=?').run('A');
 for(const path of (await readdir(tmp)).filter(f=>/\.(md|docx)$/.test(f))){
  const r=await ws.run('read_file',{path});
  assert.ok(!r.isError);
  const str=r.text.split('\n').at(-1).trim();
  db.prepare('INSERT INTO idx VALUES(?,?,?,?,?)').run('A',path,str,/已确认/.test(str)?1:0,tokens(str).join(' '));
 }
 }finally{await ws.close()}
}
function find(query){
 const terms=tokens(query);
 if(terms.some(t=>['住宿','过夜','住哪','住在'].includes(t)))terms.push('过夜','住宿','住在');
 return db.prepare('select path, body from idx where project=? and idx match ? order by confirmed desc, rank').all('A',[...new Set(terms)].join(' OR '));
}
const word=(s)=>writeFile(join(tmp,'decision.docx'),makeDocx(wordParagraph(s)));
try {
 await writeFile(join(tmp,'draft.md'),'12月1日 讨论稿：计划在丙城住宿，待确认。');
 await word('12月3日 已确认：仅在甲城和乙城过夜，丙城当日往返。');
 await writeFile(join(tmp,'later.md'),'12月4日 提议：在丙城住宿一晚？');
 await scan();
 db.prepare('INSERT INTO idx VALUES(?,?,?,?,?)').run('B','private.md','已确认：住宿在其他地方',1,'住宿 过夜');
 db.close();db=new DatabaseSync(dbName);
 for (const q of ['我们住哪？','丙城能住宿吗？','哪里过夜？']){
  const rows=find(q); assert.equal(rows[0].path,'decision.docx');assert.ok(rows.every(x=>x.path!=='private.md'));console.log(q,rows.map(x=>x.path));
 }
 await word('12月5日 已确认：只在甲城过夜。');await scan();
 assert.match(find('住宿')[0].body,/只在甲城/);
 console.log('after reindex',find('住宿')[0]);
 await unlink(join(tmp,'decision.docx'));await scan();
 assert.ok(find('住宿').every(x=>x.path!=='decision.docx'));
 console.log('after delete',find('住宿').map(r=>r.path));
}finally{db.close();await rm(tmp,{recursive:true,force:true})}
NODE
```

</details>

## 选型与可推翻条件

- 单一记忆文件实现简单，但无法单独回答旧决定何时失效，也无法覆盖从未被选进摘要的原文。保留它作为可读概览的导出形式。
- 保留预检索，同时让 Agent 主动列举、改词搜索、按来源分页核对。预检索若大量干扰普通聊天或增加延时，先收紧相关性与预算，提供手动查找退路。
- 先用 SQLite。现有解析器只作为基线，自动索引须通过可见内容过滤验收。若真实目标规模下热检索超出预算，再评估分区、索引服务或向量加速。仅凭小样本不引入额外常驻服务。
- 后台模型整理带来成本、外发和错误固化风险。只有在封存题集上证明收益，且撤销、成本控制、隔离都通过时，才考虑默认开启。参见[实验门槛](acceptance.md)。
