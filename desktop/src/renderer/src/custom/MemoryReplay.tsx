import {useRef,useState} from "react";
import type {ReplayFrame} from "../../../shared/knowledge";
const names={send:"初始资料",ack:"送达确认",lookup:"补查返回",end:"轮次结束",learning:"本轮记忆处理"};
const decisions:Record<string,string>={current:"当前会话",excluded:"已排除",duplicate:"内容重复",rank:"排位或名额",without_files:"本轮禁止文件",
  verification_or_relevance:"来源核验或相关性未通过",slots:"条数上限",budget:"大小上限",invalid_or_too_long:"格式或长度限制",
  packed:"已装入",pointer:"沿用先前引用",truncated:"节选",filtered:"过滤",eligible:"备选"};
function Frame({frame}:{frame:ReplayFrame}){
  const {at,kind,body}=frame;
  const {context,candidates,result,refs,...meta}=body;
  const rows=Array.isArray(candidates)?candidates:[];
  return <section>
    <h4>{new Date(at).toLocaleTimeString()} · {names[kind]} {kind==="ack"?body.stage?(body.stage==="lookup"?"补查":"上下文")+(body.matched?"与服务端一致":"与服务端不一致"):body.delivery==="delivered"?"已送达":String(body.delivery):""}</h4>
    {kind==="send"&&<p>{body.sent?(context?"已发出，送达情况见送达确认":"未附记忆"):"未发出"} · {Number(body.bytes)} B {String(body.reason??"")}</p>}
    {context!=null&&<details open><summary>本轮实际附带的资料</summary><pre>{JSON.stringify(context,null,2)}</pre></details>}
    {typeof result==="string"&&<pre>{result}</pre>}
    {!!rows.length&&<details><summary>候选与取舍 · {rows.length} 条</summary>
      {rows.map((r,i)=><details key={i}><summary>{r.rank?"#"+r.rank:""} {r.kind} {r.ref} {decisions[r.reason]??r.reason} {r.score!=null?"· 分值 "+r.score:""}{r.selected===false?" · 未发送":""}</summary>
      <pre>{JSON.stringify(r,null,2)}</pre></details>)}</details>}
    {kind==="learning"&&<p>{String(body.notice??[body.scope,body.operation,body.outcome].filter(Boolean).join(" · "))}</p>}
    <details><summary>来源、范围与记录标识</summary><pre>{JSON.stringify({...meta,refs},null,2)}</pre></details>
  </section>;
}
export function ReplayButton({session,turn}:{session:string;turn:string}){
  const dlg=useRef<HTMLDialogElement>(null);
  const [frames,set]=useState<ReplayFrame[]>([]),[note,message]=useState("");
  async function open(){
    dlg.current?.showModal();message("正在读取本机记录…");
    try{
      const rows=await window.heyclaude.memoryReplay(session,turn);
      if(!dlg.current?.open)return;
      set(rows);message(rows.length?"":"此轮没有可用记录。旧版、隐私会话、已遗忘或过期的记录无法回放。");
    }catch{message("读取失败，请检查本机记录。");}
  }
  return <>
    <button type="button" className="link" data-testid="memory-replay" onClick={()=>void open()}>记忆回放</button>
    <dialog className="replay-dialog" ref={dlg} onClose={()=>set([])}>
      <header><strong>本轮记忆回放</strong><button onClick={()=>dlg.current?.close()} className="secondary">关闭</button></header>
      <p>本机保留 90 天。“一致”表示服务端组装的上下文或补查结果与本机快照校验一致，不能证明模型采纳。缺少送达确认时，只能确认本机已经发出。</p>
      {note&&<p>{note}</p>}{frames.map((frame,i)=><Frame frame={frame} key={i}/>)}
    </dialog>
  </>;
}
