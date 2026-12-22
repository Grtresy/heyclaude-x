/**
 * 长对话导航：对话区右缘的一列刻度，每条是你的一次提问。悬停看提问摘要，点击跳到那一轮；
 * 当前读到的那一轮高亮。提问少于 MIN_TURNS 次时不显示。
 */
import { memo, useEffect, useRef, useState, type RefObject } from "react";

export interface RailTurn { key: string; text: string }
const MIN_TURNS = 4;

interface RailProps { turns: RailTurn[]; scroller: RefObject<HTMLDivElement | null>; onJump: () => void }

function firstBelow(anchors: HTMLElement[], top: number) {
  let low = 0, high = anchors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (anchors[mid].getBoundingClientRect().top <= top) low = mid + 1;
    else high = mid;
  }
  return low;
}

export const TurnRail = memo(function TurnRail({ turns, scroller, onJump }: RailProps) {
  const cached = useRef<HTMLElement[]>([]);
  const revealed = useRef<HTMLElement | null>(null);
  const [current, setCurrent] = useState<string | undefined>();
  const enough = turns.length >= MIN_TURNS;
  useEffect(() => {
    const el = scroller.current;
    if (!el || !enough) return;
    // Read the ordered anchors once. A scroll should not query the entire transcript for every mark.
    const anchors = cached.current = Array.from(el.querySelectorAll<HTMLElement>("[data-user-turn]"));
    let frame = 0;
    const update = () => {
      frame = 0;
      // The turn being read: the last one that starts above the top of the view (with a little slack); at the very end, the last one.
      const top = el.getBoundingClientRect().top + 32;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 4) { setCurrent(turns.at(-1)?.key); return; }
      const low = firstBelow(anchors, top);
      setCurrent(anchors[Math.max(0, low - 1)]?.getAttribute("data-user-turn") ?? turns[0].key);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    el.addEventListener("scroll", schedule, { passive: true });
    return () => {
      el.removeEventListener("scroll", schedule);
      cancelAnimationFrame(frame);
      cached.current = [];
      revealed.current?.removeAttribute("data-rail-reveal");
      revealed.current = null;
    };
  }, [scroller, turns, enough]);
  const jump = (key: string) => {
    const block = scroller.current?.querySelector<HTMLElement>(`[data-user-turn="${CSS.escape(key)}"]`);
    if (!block) return;
    onJump();
    // Settled turns are skipped by layout while off screen (content-visibility): show the turn first so it can be reached.
    revealed.current?.removeAttribute("data-rail-reveal");
    revealed.current = block.closest<HTMLElement>(".turn-block");
    revealed.current?.setAttribute("data-rail-reveal", "");
    block.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  const latest = useRef(jump);
  latest.current = jump;
  // ⌥↑ / ⌥↓: the previous / next of your messages. Not while typing (the text field keeps ⌥↑↓ for moving the caret),
  // and not while the project page or a dialog covers the conversation.
  useEffect(() => {
    if (!enough) return;
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.defaultPrevented || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      if (document.querySelector("dialog[open], .overlay, :popover-open")) return;
      // By position, not by the highlighted turn: at the very end several short turns share the view and the highlight
      // stays on the last one, so "one before the highlight" would not move. Up: the last message starting above the
      // view's top; down: the first one starting below it.
      const el = scroller.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      const anchors = cached.current;
      const to = e.key === "ArrowUp" ? anchors[firstBelow(anchors, top - 4) - 1]
        : anchors[firstBelow(anchors, top + 24)];
      const key = to?.getAttribute("data-user-turn");
      if (key) { e.preventDefault(); latest.current(key); }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [turns, enough]);
  if (!enough) return null;
  return <nav className="turn-rail" aria-label="跳到某一轮提问" data-testid="turn-rail">
    {turns.map((turn, i) => <button key={turn.key} className={turn.key === current ? "current" : undefined} aria-current={turn.key === current ? "true" : undefined}
      aria-label={`第 ${i + 1} 轮：${turn.text}`} onClick={() => jump(turn.key)}>
      <span className="turn-tip" aria-hidden="true"><b>{i + 1}</b>{turn.text}</span>
    </button>)}
  </nav>;
}, (a, b) => a.scroller === b.scroller && a.onJump === b.onJump && a.turns.length === b.turns.length
  && a.turns.every((turn, i) => turn.key === b.turns[i].key && turn.text === b.turns[i].text));
