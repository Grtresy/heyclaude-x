import { fileManager } from "./host-ui";
import type { Project } from "../../shared/projects";
import { useEffect, useRef, useState } from "react";
import type { FileAction } from "../../shared/types";

const api = window.heyclaude;

/**
 * Issue #20: right-click menu of a file link. Every action goes to the main process, which checks the path against
 * the workspace first; a file that would run is only shown in Finder. Nothing here approves or runs anything.
 */
export function FileMenu({ sessionId, target, onClose, onError, onNotice }: {
  sessionId: string; target: { path: string; line?: number; x: number; y: number };
  onClose: () => void; onError: (e: unknown) => void; onNotice: (message: string) => void;
}) {
  const [choices,list]=useState<Project[]>();
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: Event) => { if (!root.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", onClose);
    document.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", onClose);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);
  const run = (action: FileAction, done?: string) => {
    onClose();
    void api.fileAction(sessionId, target.path, action, target.line).then((note) => { if (note) onNotice(note); else if (done) onNotice(done); }).catch(onError);
  };
  const left = Math.min(target.x, window.innerWidth - 194), top = Math.max(6,Math.min(target.y, window.innerHeight - 248));
  return <div ref={root} className="file-menu" role="menu" aria-label={`文件：${target.path}`} data-testid="file-menu" style={{ left, top }}>
    <div className="file-menu-path" title={target.path}>{target.path}{target.line ? `:${target.line}` : ""}</div>
    {choices ? <div className="project-choices">
      <button role="menuitem" onClick={()=>list(undefined)}>← 返回文件菜单</button>
      {choices.map(p=><button key={p.id} role="menuitem" title={p.root} onClick={()=>{
        onClose();
        void api.copyToProject(sessionId,target.path,p.id).then(name=>{if(name)onNotice("已复制到「"+p.name+"」");}).catch(onError);
      }}>{p.name}</button>)}
    </div> : <>
    <button role="menuitem" data-testid="file-menu-editor" onClick={() => run("editor")}>在编辑器中打开</button>
    <button role="menuitem" data-testid="file-menu-finder" onClick={() => run("finder")}>在{fileManager}中显示</button>
    <button role="menuitem" data-testid="file-menu-save" onClick={() => { onClose();
      void api.saveFileAs(sessionId,target.path).then(file => { if (file) onNotice("已另存到 " + file); }).catch(onError);
    }}>另存为…</button>
    <button role="menuitem" data-testid="file-menu-project" onClick={()=>{
      void api.projects().then(projects=>{
        const available=projects.filter(p=>p.enabled&&!p.unavailable);
        if(!available.length){onClose();onNotice("请先在侧栏添加或启用项目");return;}
        list(available);
      }).catch(onError);
    }}>加入项目资料…</button>
    <button role="menuitem" data-testid="file-menu-copy" onClick={() => run("copy", "已复制路径")}>复制路径</button></>}
  </div>;
}
