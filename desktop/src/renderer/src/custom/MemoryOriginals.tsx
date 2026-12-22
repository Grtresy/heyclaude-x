import { useLayoutEffect, useRef, useState } from "react";
import type { Original } from "../../../shared/memory-v2";
import type { Citation } from "../../../shared/projects";
import { sessionLink } from "../../../shared/session-links";
import { Icon } from "../Icon";
import { expired, useMemoryExpiry } from "./useMemoryExpiry";

const roles = {
  user: "用户原话", assistant: "助手答复 · 待核实", tool: "本机执行记录", file: "项目原文", declaration: "用户声明",
} satisfies Record<Original["role"], string>;
const when = (at: number) => new Date(at).toLocaleString("zh-CN", {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
});

type Props = {
  owner: string;
  project: string;
  id: string;
  version?: number;
  title: string;
  close: () => void;
  openFile: (citation: Citation) => void;
  onSessionOpen?: () => void;
  correct?: () => void;
};

function sameOriginal(a: Original, b: Original) {
  return a.role === b.role && a.text === b.text && a.at === b.at && a.locator === b.locator && a.expires === b.expires &&
    a.session === b.session && a.message === b.message && a.citation?.id === b.citation?.id &&
    a.citation?.version === b.citation?.version && a.citation?.part === b.citation?.part &&
    a.citation?.through === b.citation?.through;
}

/** A changed selection renders an empty dialog immediately, even before React runs the old effect cleanup. */
export function MemoryOriginals(props: Props) {
  return <OriginalDialog key={JSON.stringify([props.owner, props.project, props.id, props.version])} {...props}/>;
}

function OriginalDialog({owner, project, id, version, title, close, openFile, correct, onSessionOpen}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const [originals, set] = useState<Original[] | null>();
  const expires = originals?.reduce<number | undefined>((min,r) => r.expires === undefined ? min :
    Math.min(min ?? r.expires,r.expires), undefined);
  useMemoryExpiry(expires, () => { ++generation.current; set(null); });

  // Authorize the exact version again before navigating. Never take a replacement with the
  // same title or fall back to the latest version when a historical one disappears.
  async function read(jump?: Original) {
    const request = ++generation.current;
    if (expired(jump?.expires)) return set(null);
    set(undefined);
    try {
      const rows = await window.heyclaude.memoryV2Original(owner, project, id, version);
      if (request !== generation.current) return;
      if (!rows.length || rows.some(r => expired(r.expires)) || (jump && !rows.some(row => sameOriginal(row, jump)))) return set(null);
      if (!jump) return set(rows);
      if (jump.role === "file" && jump.citation) {
        close();
        openFile(jump.citation);
      } else if (jump.session && jump.message) {
        await window.heyclaude.openReference(sessionLink(jump.session, owner));
        if (request === generation.current) close();
        // openReference may already have switched the session, unmounting this dialog.
        onSessionOpen?.();
      } else set(null);
    } catch {
      if (request === generation.current) set(null);
    }
  }
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    const refresh = () => {
      if (!document.hidden) void read();
      else { ++generation.current; set(undefined); }
    };
    const unsubscribe = window.heyclaude.onEvent(e => {
      if (e.type === "project_changed" && (!e.projectId || e.projectId === project)) refresh();
      if (e.type === "settings") {
        if (e.settings.selectedConnectionId === owner) refresh();
        else { ++generation.current; set(undefined); close(); }
      }
    });
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      ++generation.current;
      unsubscribe?.();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      modal.close();
    };
  }, [owner, project, id, version]);

  return <dialog ref={dialog} className="conversation-memory history-quote" aria-label="核对长期记忆" data-testid="memory-originals"
    onCancel={e => { e.stopPropagation(); close(); }}>
    <div><h3>{title}{version !== undefined && " · 第 " + version + " 版"}</h3>
      <button className="icon-button" type="button" aria-label="关闭依据" onClick={close}><Icon name="close"/></button></div>
    {originals === null ? <p role="alert">原依据已变化、已撤回或无法核对。
      <button type="button" className="link" onClick={() => void read()}>重新核对</button></p> :
      !originals ? <p role="status">正在核对原文和授权…</p> : <>
        <p>已核对 {originals.length} 条来源。请结合发生时间和原话判断当时的结论。</p>
        <section style={{maxHeight: "54vh", overflow: "auto", overflowWrap: "anywhere"}}>
          {originals.map((row, index) => <article key={index} data-testid="memory-original"
            style={{borderTop: "1px solid var(--line)", paddingBlock: "12px"}}>
            <strong>{roles[row.role]}</strong>
            <p>{row.role === "file" && "收录于 "}{when(row.at)} · {row.locator}</p>
            <pre>{row.text}</pre>
            {row.role === "file" ? <small>原文已不可查看</small>
              : row.session && row.message && <button type="button" className="link" data-testid="memory-open-session"
                onClick={() => void read(row)}>打开原会话</button>}
          </article>)}
        </section>
        {correct && <div className="library-buttons">
          <button type="button" className="secondary" data-testid="memory-correct" onClick={() => { close(); correct(); }}>纠正这条记忆</button>
        </div>}
      </>}
  </dialog>;
}
