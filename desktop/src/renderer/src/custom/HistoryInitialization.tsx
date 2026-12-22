import { useLayoutEffect, useRef, useState } from "react";
import type { HistoryPreview } from "../../../shared/memory-v2";
import type { MemoryPanel } from "./LongTermMemory";
import { expired, useMemoryExpiry } from "./useMemoryExpiry";

const when = (time:number) => new Date(time).toLocaleString("zh-CN", { dateStyle:"medium", timeStyle:"medium" });

function LegacyPanel({owner,project}:{owner:string;project:string}) {
  const [data,set]=useState<Awaited<ReturnType<typeof window.heyclaude.legacyHistory>>>();
  const [chosen,choose]=useState<string[]>([]);
  const [batch,batchId]=useState("");
  const [busy,wait]=useState(false);
  const [error,fail]=useState(false);
  async function run(action?:{select:string[]}|{undo:string}){
    if(busy)return;
    wait(true); fail(false);
    try{
      const next=await window.heyclaude.legacyHistory(owner,project,action);
      set(next); choose([]);
      if(next.batch)batchId(next.batch);
      else if(action&&"undo" in action)batchId("");
    }catch{fail(true);set(undefined);choose([]);}
    finally{wait(false);}
  }
  return <details><summary>从旧版 heyClaude 迁入你说过的话</summary>
    <p>按项目文件夹匹配，只迁入已完成对话里你的发言，不恢复服务器上的会话。旧版里可能混有快捷操作，导入前请核对。</p>
    <button disabled={busy} onClick={()=>void run()}>预览旧版</button>
    {error&&<p role="alert">已取消或无法核对。请刷新后检查授权、冲突和撤回编号。</p>}
    {data&&<><p>匹配 {data.rows.length} 个，跳过 {data.skipped} 个。</p>
      <div className="lt-sessions">{data.rows.map(r=><label key={r.id}>
        <input type="checkbox" disabled={busy||r.status!=="new"} checked={chosen.includes(r.fingerprint)}
          onChange={e=>choose(e.target.checked?[...chosen,r.fingerprint]:chosen.filter(i=>i!==r.fingerprint))}/>
        <span>{r.title}<small>{r.count} 条 · {({new:"待选择",same:"已迁入",conflict:"有变更，保留两边原件"})[r.status]}</small></span>
      </label>)}</div>
      <button disabled={busy||!chosen.length} onClick={()=>void run({select:chosen})}>迁入所选对话</button>
    </>}
    <p>记下这次迁入的撤回编号，需要时可以撤回。迁入后，请重新预览下面的对话。</p>
    <input aria-label="迁入的撤回编号" value={batch} onChange={e=>batchId(e.target.value.trim())}/>
    <button disabled={busy||!batch} onClick={()=>void run({undo:batch})}>撤回这次迁入</button>
  </details>;
}

export function HistoryInitialization({view, owner, project, change}: MemoryPanel & {owner:string; project:string}) {
  const [preview, show] = useState<HistoryPreview>();
  const [loading, wait] = useState(false);
  const [error, fail] = useState("");
  const [ids, select] = useState<string[]>([]);
  const generation = useRef(0);
  useLayoutEffect(() => () => { ++generation.current; }, []);
  const expire = () => { show(undefined); select([]); fail("预览已过期，请重新预览并选择会话。"); };
  useMemoryExpiry(preview?.expires, expire);
  const {policy} = view;
  if (view.folder || view.level !== "full") return <p>要从以前的对话导入，整个项目的发送范围需要是「摘要＋按需查询」。</p>;
  async function load() {
    if (loading || !policy.contribute) return;
    const seq = ++generation.current;
    wait(true); show(undefined); fail(""); select([]);
    try {
      const data = await window.heyclaude.memoryV2Preview(owner, project);
      if (seq === generation.current) {
        if (expired(data.expires)) expire();
        else show(data);
      }
    } catch {
      if (seq === generation.current) fail("无法核对会话或授权已变化。请刷新后重新预览。");
    } finally {
      if (seq === generation.current) wait(false);
    }
  }
  const selected = new Set(ids);
  const sessions = preview?.sessions.filter(s => s.newMessages > 0 && selected.has(s.id)) ?? [];
  return <>
    {policy.contribute&&<LegacyPanel key={JSON.stringify([owner,project])} owner={owner} project={project}/>}
    <h3>从以前的对话导入</h3>
    <p>只列出本项目在当前服务器上、能确认来源的对话。预览在本机完成，不调用模型，也不改动原来的记录。</p>
    {!policy.contribute ? <p className="lt-caution">请先打开上面的「记下新对话」。</p> : <>
      {(!policy.background || policy.paused) && <p className="lt-caution" role="status">
        现在只在本机排队；打开或恢复「空闲时用模型整理」后，服务器可用且有额度时才会发送。</p>}
      <div className="library-buttons">
        <button data-testid="lt-preview" disabled={loading} className="secondary" onClick={() => void load()}>
          {loading ? "正在核对…" : preview ? "重新预览" : "预览可导入的对话"}</button>
        {preview && <button className="link" onClick={() => { show(undefined); select([]); }}>关闭预览</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {preview && <div className="lt-preview" data-testid="lt-history-preview">
        <p>可选 {preview.sessions.length} 个对话 · 无法确认来源 {preview.unclassified} 个 · 已跳过 {preview.skipped} 个</p>
        {!!preview.sessions.length && <>
          <p>全部导入预计调用模型 {preview.estimatedCalls} 次，约 {preview.estimatedInputTokens} 个输入 token（粗略估算，不含输出、后续整理和重试，实际费用以服务计费为准）。</p>
          <div className="lt-sessions">{preview.sessions.map(s => <label key={s.id}>
            <input type="checkbox" data-testid="lt-history-session" checked={selected.has(s.id)} disabled={!s.newMessages}
              onChange={e => select(e.target.checked ? [...ids,s.id] : ids.filter(id => id !== s.id))}/>
            <span>{s.title}<small>{when(s.at)} · {s.turns} 回合 · {s.messages} 条消息 · 新增 {s.newMessages} 条</small></span>
          </label>)}</div>
          <p>已选 {sessions.length} 个对话，新增 {sessions.reduce((n,s) => n + s.newMessages,0)} 条消息。
            确认前会再核对一次范围和用量；预览过期或内容变化后要重新选。</p>
          {preview.expires !== undefined && <p>本次预览有效至 {when(preview.expires)}。</p>}
          <div className="library-buttons">
            <button className="primary" data-testid="lt-import" disabled={!sessions.length} onClick={() => {
              if (expired(preview.expires)) return expire();
              show(undefined); select([]);
              change({op:"import", ticket:preview.ticket, sessions:sessions.map(s => s.id)});
            }}>核对并导入所选对话…</button>
          </div>
        </>}
      </div>}
    </>}
    <h3>导入记录</h3>
    {!view.batches.length ? <p>还没有导入过。</p> : <>
      <p>撤回会删掉这次导入新增的记忆和由它整理出的内容；原来的对话保留，已发送的内容无法收回。</p>
      {view.batches.map(batch => <article data-testid="lt-batch" key={batch.id}>
        <div className="library-buttons">
          <strong>{when(batch.created)}</strong>
          <span>已处理 {batch.processed} / {batch.total} 条消息</span>
          <button className="link danger" data-testid="lt-undo-batch" aria-label={"撤回 " + when(batch.created) + " 导入的 " + batch.total + " 条消息"}
            onClick={() => change({op:"undoBatch",id:batch.id})}>撤回这次导入…</button>
        </div>
        <progress value={batch.processed} max={batch.total} aria-label="导入进度"/>
      </article>)}
    </>}
  </>;
}
