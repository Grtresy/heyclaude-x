import { createContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ShareBatch, SharePreview } from "../../../shared/share";
import type { SessionMeta } from "../../../shared/types";
import type { Project } from "../../../shared/projects";
import { Icon } from "../Icon";
import { shortTime } from "./Surfaces";

/**
 * 「收到的文件」：从微信或访达分享来的文件（每次分享一组）。侧栏只显示未处理的数量，不自动弹出；
 * 点开后选好去向，放进输入框或直接发送。文件复制到目标文件夹，文字内容随消息发给服务器。
 */
const api=window.heyclaude;
export type Selection={ids:string[];instruction:string;expand:boolean;send:boolean};
export type ShareJob=Selection & {owner:string;key:string;claim:()=>boolean};
export const IncomingShare=createContext<ShareJob|undefined>(undefined);
type Props={
  server?:string; sessions:SessionMeta[]; projects:Project[];
  accept:(destination:string,selection:Selection)=>Promise<void>;
  dismiss:()=>void;
};
const size=(n:number)=>n<1024?n+" B":n<1048576?Math.ceil(n/1024)+" KB":(n/1048576).toFixed(1)+" MB";
const folderName=(p:string)=>p.split(/[\\/]/).filter(Boolean).pop()??p;
const FAILURE_TIP="读不到分享来的文件，点开查看原因";

export function ShareInbox(props:Props){
  const [rows,setRows]=useState<ShareBatch[]>([]);
  const [failure,setFailure]=useState(false);
  const [open,setOpen]=useState(false);
  const [initial,setInitial]=useState<string[]>([]);
  const latest=useRef(0);
  /** 只刷新列表和数量；manual 时（点了侧栏入口）才打开对话框。 */
  function refresh(manual=false){
    const serial=++latest.current;
    void api.shareList().then(items=>{
      if(latest.current!==serial)return;
      setFailure(false);
      setRows(items);
      if(manual){
        const pending=items.filter(r=>r.open).map(r=>r.id);
        setInitial(pending.length?pending:items.slice(0,1).map(r=>r.id));
        setOpen(true);
      }
    }).catch(()=>{if(latest.current!==serial)return;setFailure(true);if(manual)setOpen(true);});
  }
  useEffect(()=>{
    if(!api.shareList)return;
    // 回到窗口时更新侧栏上的数量；不弹出对话框。
    const load=()=>refresh();
    load();
    window.addEventListener("focus",load);
    return ()=>{latest.current++;window.removeEventListener("focus",load);};
  },[]);
  if(!api.shareList)return null;
  const pending=rows.filter(r=>r.open).length;
  return <>
    <button data-testid="share-inbox" onClick={()=>refresh(true)} title={failure?FAILURE_TIP:pending?`${pending} 次分享还没处理`:"从微信或访达分享来的文件"}
      aria-label={"收到的文件"+(failure?"，读取失败":pending?`，${pending} 次分享还没处理`:"")}>
      <Icon name="inbox" size={19}/>收到的文件<kbd className={failure?"share-alert":undefined} aria-hidden="true">{failure?"!":pending||""}</kbd></button>
    {open&&createPortal(<InboxDialog {...props} rows={rows} initial={initial} failure={failure} retry={()=>refresh(true)}
      remove={id=>setRows(old=>old.filter(r=>r.id!==id))} close={()=>{setOpen(false);props.dismiss();}}/>,document.body)}
  </>;
}

/** label：列表里的一项；dest：「将发到：…」里的写法。 */
type Option={value:string;label:string;dest:string};
function InboxDialog({rows,initial,server,sessions,projects,accept,remove,close,failure,retry}:Props & {
  rows:ShareBatch[];initial:string[];remove:(id:string)=>void;close:()=>void;failure:boolean;retry:()=>void;
}){
  const ref=useRef<HTMLDialogElement>(null);
  const [ids,setIds]=useState(initial);
  useEffect(()=>{
    setIds(old=>Array.from(new Set([...old,...initial.filter(id=>rows.some(r=>r.id===id&&r.open))])));
  },[initial]);
  const [preview,setPreview]=useState<Record<string,SharePreview[]>>({});
  const [destination,setDestination]=useState("");
  const [query,setQuery]=useState("");
  const [instruction,setInstruction]=useState("");
  const [expand,setExpand]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{const el=ref.current!;el.showModal();return ()=>el.close();},[]);
  useEffect(()=>{
    let cancelled=false;
    void (async()=>{
      for(const id of ids){
        if(cancelled)return;
        if(preview[id])continue;
        const result=await api.sharePreview(id);
        if(!cancelled)setPreview(old=>({...old,[id]:result}));
      }
    })().catch(()=>setError("没能读取文件内容，请关闭后重新打开。"));
    return ()=>{cancelled=true;};
  },[ids]);
  async function apply(send:boolean){
    // 已选的去向不在列表里了（例如项目刚被移除）时，按显示的那一项（新对话）处理。
    const target=chosen.value;
    if(send&&target.startsWith("s:"))return;
    if(send && instruction.trim().startsWith("/")){setError("以「/」开头的命令请先放进输入框，核对后再发送。");return;}
    setBusy(true);
    try{await accept(target,{ids,instruction:instruction.trim(),send,expand});close();}
    catch{setError("没能打开所选的对话或项目，请确认服务器已连接后重试。");setBusy(false);}
  }
  const selected=rows.filter(r=>ids.includes(r.id));
  const ready=!!server&&!!ids.length&&ids.length===selected.length&&ids.every(id=>preview[id]);
  // 去向只有一个控件：一列单选，可筛选。筛选只影响显示，不会改掉已选的去向。
  const projectName=(id?:string)=>projects.find(p=>p.id===id)?.name;
  const options:Option[]=[
    {value:"",label:"新对话（不选文件夹）",dest:"新对话（不选文件夹）"},
    ...projects.filter(p=>p.enabled&&!p.unavailable).map(p=>({value:"p:"+p.id,label:`在项目「${p.name}」里新建对话`,dest:`在项目「${p.name}」里新建的对话`})),
    ...[...sessions].sort((a,b)=>b.updatedAt-a.updatedAt).map(s=>{
      const place=projectName(s.projectId)??(s.surface==="chat"?"未选文件夹":folderName(s.workspace));
      return {value:"s:"+s.id,label:`发到已有对话：${s.title} · ${place}`,dest:`已有对话「${s.title}」· ${place}`};
    }),
  ];
  const chosen=options.find(o=>o.value===destination)??options[0];
  const needle=query.trim().toLowerCase();
  const shown=needle?options.filter(o=>o.label.toLowerCase().includes(needle)):options;
  const visible=shown.includes(chosen)?shown:[chosen,...shown];
  const project=chosen.value.startsWith("p:")?projects.find(p=>p.id===chosen.value.slice(2)):undefined;
  const existing=chosen.value.startsWith("s:");
  return <dialog className="share-box" ref={ref} aria-labelledby="share-title" data-testid="share-dialog" onCancel={e=>{e.preventDefault();if(!busy)close();}}>
    <header>
      <div className="share-head"><strong id="share-title">收到的文件</strong><small>从微信或访达分享来的文件</small></div>
      <button className="icon-button" aria-label="关闭" disabled={busy} onClick={close}><Icon name="close"/></button>
    </header>
    {failure?<div className="share-note" role="alert">
      <p>暂时读不到分享来的文件。可能是 macOS 没有允许 heyClaude X 读取它们：请到「系统设置 → 隐私与安全性」检查后再试。</p>
      <button className="secondary" onClick={retry}>重试</button>
    </div>:!rows.length?
      <p className="share-note">还没有收到文件。在微信里选「转发到其他应用 → heyClaude X」，或在访达里用「共享」。看不到 heyClaude X 时，到「系统设置 → 通用 → 登录项与扩展 → 共享」里打开它。</p>:
      <fieldset disabled={busy}>
        <section className="share-list" aria-label="分享来的文件">{rows.map(row=><article key={row.id}>
          <label><input type="checkbox" checked={ids.includes(row.id)} onChange={e=>setIds(e.target.checked?[...ids,row.id]:ids.filter(id=>id!==row.id))}/>
            <span>{row.names[0]}{row.names.length>1?" 等 "+row.names.length+" 个文件":""}
              <small>{shortTime(row.created)} · {size(row.bytes)}{row.open?"":" · 处理过"}</small></span>
          </label>
          <button className="share-quiet" onClick={async()=>{
            if(!confirm("从「收到的文件」里移除这次分享的原件？已放进对话的副本不受影响。"))return;
            try{await api.shareRemove(row.id);remove(row.id);setIds(old=>old.filter(id=>id!==row.id));}
            catch{setError("没能移除，请重试。");}
          }}>移除</button>
          {ids.includes(row.id)&&<div>{preview[row.id]?.map(p=><div key={p.name}>
            {p.text!==undefined?<details open={ids.length===1}><summary>{p.entries?"查看文字内容（ZIP 里共 "+p.entries.length+" 个文件）":row.names.length===1?"查看文字内容":p.name}</summary>
              <pre>{p.text}</pre>{p.entries&&<details><summary>文件清单</summary><pre>{p.entries.join("\n")}</pre></details>}</details>:
              <small>{row.names.length>1?p.name:""} {p.warning}</small>}
          </div>)??<small>正在读取…</small>}</div>}
        </article>)}</section>
        {selected.some(r=>r.names.some(n=>/\.zip$/i.test(n)))&&<label className="share-check"><input type="checkbox" checked={expand} onChange={e=>setExpand(e.target.checked)}/>解压 ZIP，读取其中的文字文件</label>}
        <div className="share-target" role="group" aria-labelledby="share-target-label">
          <span id="share-target-label" className="share-label">发到哪里</span>
          {options.length>6&&<input type="search" aria-label="筛选项目或对话" placeholder="筛选项目或对话" value={query} onChange={e=>setQuery(e.target.value)}/>}
          <div className="share-options" role="radiogroup" aria-labelledby="share-target-label" data-testid="share-target">
            {visible.map(o=><label key={o.value} className="share-option"><input type="radio" name="share-target" checked={o===chosen} onChange={()=>setDestination(o.value)}/><span>{o.label}</span></label>)}
            {needle&&shown.length===0&&<p className="share-empty">没有匹配的项目或对话</p>}
          </div>
        </div>
        <p className="share-dest" data-testid="share-destination">{server
          ?<>将发到：<strong>{chosen.dest}</strong><span> · 服务器「{server}」</span></>
          :"要发送，请先在 设置 → 服务器 添加一台服务器。"}</p>
        {project&&<p className="share-copy" data-testid="share-project-copy"><Icon name="folder" size={15}/><span>文件会复制到项目文件夹 <code>{project.root}</code></span></p>}
        <textarea rows={2} aria-label="想让 Claude 做些什么" placeholder={existing?"想让 Claude 做些什么？（可以不写）":"想让 Claude 做些什么？直接发送时要写"} value={instruction} onChange={e=>setInstruction(e.target.value)}/>
        <p className="share-hint">文件会复制到所选文件夹；文字内容会随消息发给服务器（合计最多约 2.4 万字）。</p>
        {existing&&<p className="share-hint" data-testid="share-existing-note">发到已有对话时，先放进输入框核对再发送。</p>}
        {!ids.length&&<p className="share-hint">先勾选上面要处理的文件。</p>}
        {error&&<p className="share-error" role="alert">{error}</p>}
        <footer>
          <button className="share-quiet" onClick={close}>稍后处理</button>
          {existing
            ?<button className="primary" disabled={!ready} onClick={()=>void apply(false)}>放进输入框</button>
            :<><button className="secondary" disabled={!ready} onClick={()=>void apply(false)}>放进输入框</button>
              <button className="primary" disabled={!ready||!instruction.trim()} title={ready&&!instruction.trim()?"先写一句想让 Claude 做什么，才能直接发送":undefined}
                onClick={()=>void apply(true)}>发送</button></>}
        </footer>
      </fieldset>}
    {error&&(failure||!rows.length)&&<p className="share-error" role="alert">{error}</p>}
  </dialog>;
}
