# 新建项目需要预建全文索引吗？

2026-12-17 · 研究与实施记录。基于当前工作目录（含未提交的 V2 实现），Node 24.24.0，临时合成资料。未访问真实项目资料、线上模型或正式应用数据。

建议新项目直接登记工作目录，默认不扫描、不监听、不要求用户选格式。将“继续上次工作”交给已授权的对话记忆，把文件查证留给 Agent。暂时保留旧索引读取能力，待验证按需查找的效果后再决定是否维护可选的加速功能。

## 问题和证据

[首版实验](../v1/research.md#探针一文件搜索与直接读取)证明了 grep 会跳过 Word。它没有检验 Agent 看过目录后能否挑对文件。Anthropic [上下文工程文章](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)描述了 Claude Code 先加载少量指引、再按需查找文件的做法。可借鉴这种分工，效果仍要在本产品里验证。

本次用现有 Workspace 和 ProjectIndex 做两条路径的对照。每组有一份旧草案、一份带文本层的简单 PDF 和 N 份只有编号的短 Word，只有一份 Word 含最终决定。逐份读取故意模拟无文件名线索的情况。两条路径均命中唯一含“过夜”的 Word。

| Word 数 | 顺序读全体 Word | 返回字符总数 | 初建索引（含另两份） | 建好后三次查询合计 |
|---:|---:|---:|---:|---:|
| 1 | 15 ms | 274 | 83 ms | 0.96 ms |
| 50 | 648 ms | 13,446 | 900 ms | 0.75 ms |
| 200 | 2,574 ms | 53,896 | 3,438 ms | 1.05 ms |

- 直接指定路径能读到 Word 和 PDF。grep 跳过 Word，碰巧命中未压缩 PDF 的明文，不能外推到其他 PDF。
- 索引每组对“过夜”“ZETA”“住哪”分别返回 1、1、0 条。关键词有用，但换种问法仍可能漏检。未启用向量模型。
- 单次本地测量，先读后建可能受缓存影响。读取计时不含列目录，索引查询不含回读核实。字符包含工具提示，未实际发给模型。这些数据不能推算模型耗时、费用或自动选择文件的成功率。反复查大量匿名资料时，预处理有明显价值。

## 对话能否独立运行

在 [运行时测试](../../desktop/test/memory-v2-runtime.test.ts#L58) 的临时副本中，去掉该用例开头的 x.index.scan，令 x.sources.readers.files 的 list、read、validate 均计数并抛错。保留项目登记、授权和数据库，模拟模型仍完成提取、整理、用“继续”召回 overview 和删除会话后的撤回。共触发 3 次被拦截的接口调用。该实验只证明此路径能容忍索引不可用。未证明整个应用可以删除索引模块，也未评估真实模型的理解能力。

原有测试另跑 102 项全部通过。复测命令为：

```sh
node --import tsx --test desktop/test/memory-v2-runtime.test.ts desktop/test/project-index.test.ts desktop/test/memory-v2-recall.test.ts
```

## 改动顺序与验收建议

1. 将项目身份、会话记忆许可、文件索引许可分开。[登记](../../desktop/src/main/custom/memory/service.ts#L56)当前会启动索引，[项目配置](../../desktop/src/main/index.ts#L2703)会使记忆授权失效。不能用暂停项目或移除项目模拟关闭索引。新项目允许无格式，测试空目录、纯代码目录、重启后均无扫描、监听或重试。
2. 在[调度器](../../desktop/src/main/custom/memory/v2/runtime.ts#L139)明确跳过未启用的文件同步，手动整理不等待文件清单。保留对话提取、项目隔离、用户更正及撤权。长期授权已有跳过此轮文件同步的分支，仍须区分本机索引和后台提取。核查概览、历史检索、原文引用各入口，不能让旧的文件核验在无索引时默认为通过。
3. 对旧项目保留原设置和数据，迁移不得自动扩大授权。用户关闭索引后，停止监听及在途读取，文件依据无法核实时标明待复核并停止自动引用。混合来源条目重新核验，单独的会话记忆继续可用。清理旧库需另行决定，先保留回退路径。
4. 文件名清楚时直接读。候选多时，先试在获准目录内按需解析并筛选，只返回少量路径、命中段落或页码，再读原文。限制规模，允许取消，标明跳过或未覆盖文件。沿用文件工具审批，不把本地索引许可转换成模型读取许可。注意直读工具结果可能发往服务器，本机离线搜索仍有独立价值。
5. 后续使用相同模型、权限和材料比较直接读、按需筛选、预建索引。覆盖“继续”、只在对话中更正、同名旧稿与新决定、匿名附件、文件外部修改或删除、跨项目干扰。比较最终答案与出处、漏报、首次及重复查询时间、实际发送量。只有重复查找在真实使用中带来可观收益时，再考虑给用户提供索引开关。

## 文档对照复现

在仓库根目录执行，使用现有测试夹具自动清理临时目录。

```sh
node --import tsx --input-type=module <<'NODE'
import test from 'node:test';
import {Workspace} from './src/client/tools.ts';
import {projectLab} from './desktop/test/fixtures/project-lab.ts';
import {ProjectIndex} from './desktop/src/main/custom/memory/project-index.ts';
import {makeDocx,wordParagraph,makePdf} from './test/fixtures/documents.ts';
for(const n of [1,50,200]) test(String(n),async t=>{
 const {scope,catalog,file,root}=projectLab(t);
 const ws=new Workspace(root);
 file('draft.md','草案：丙城住宿，待确认。');
 file('map.pdf',makePdf([['Final route ZETA']]));
 for(let i=1;i<=n;i++)file('records/'+i+'.docx',makeDocx(wordParagraph(i===n?'已确认：丙城当日返回乙城过夜。':'会务材料，编号 '+i)));
 try{
 const run=async(type,args)=>(await ws.run(type,args)).text;
 const list=await run('glob',{pattern:'**/*.docx'});
 const names=list.split('\n').map(l=>l.trim()).filter(l=>l.endsWith('.docx'));
 const read=path=>run('read_file',{path});
 const start=performance.now();let hits=0,chars=0;
 for(const name of names){const s=await read(name);chars+=s.length;if(s.includes('过夜'))hits++}
 console.log({n,listed:names.length,hits,chars,readMs:Math.round(performance.now()-start)});
 if(n===1)console.log(list,await run('grep',{pattern:'过夜|ZETA',path:'.'}),await read('records/1.docx'),await read('map.pdf'));
 const db=new ProjectIndex(scope,catalog.home);
 try{const s=performance.now();await db.scan();const end=performance.now();
 const counts=['过夜','ZETA','住哪'].map(q=>db.lookup(q).matches.length);
 console.log({scanMs:Math.round(end-s),counts,threeQueriesMs:+(performance.now()-end).toFixed(2),complete:db.coverage().complete});
 }finally{db.close()}
 }finally{await ws.close()}
});
NODE
```

## 本轮实施范围

默认新建项目用空格式列表表示未授权全文索引，项目仍可使用。旧记录保留非空格式列表、原有监听设置、授权和引用。两类项目之间不自动转换。新项目不启动文档进程，项目概览照常使用决定、历史和会话记忆。无索引时禁止用旧文件引用代替核验。项目文件由常规工具按原权限访问。保留兼容入口供旧项目核对原文，不提供新的批量解析工具。

### 兼容性与复测

登记表在原有校验和原子写入机制下新增可选的 `workspaces` 字段。旧的 `projects` 列表继续只含具有非空格式许可的项目，原项目 ID、授权代次及记忆库均不需要迁移。旧版本不认识新增字段，不能用来管理新项目。本轮没有测试安装包降级，也没有改动用户配置。

- [新旧项目共存测试](../../desktop/test/project-workspace.e2e.ts)在独立 Electron 配置下先建旧式项目，再从界面创建无索引项目。保存用户声明后重启，验证新对话的记忆接收回执、无文件引用、没有生成对应索引库，并确认旧项目仍有长期授权且能搜索原文。
- [项目服务测试](../../desktop/test/project-service.test.ts)检查启动、唤醒、拒绝失效引用、索引进程退出和移除新项目时的授权隔离。
- [调度器测试](../../desktop/test/memory-v2-runtime.test.ts)验证无索引项目能手动提取、整理、召回和撤回，文件同步调用次数为零。
- [统一对话测试](../../desktop/test/unified-conversations.e2e.ts)验证通过普通文件工具读取工作目录中的 PDF 和演示文稿。所有模型响应均为模拟结果。

在仓库根目录执行以下命令可复测新流程。

```sh
cd desktop
npm run typecheck
npm run build
node --import tsx test/project-workspace.e2e.ts
node --import tsx test/unified-conversations.e2e.ts
```
