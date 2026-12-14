import { useCallback, useEffect, useRef, useState } from "react";
import { shortcutKey } from "../host-ui";

const query = "(max-width: 849px)";
export function useNavigation() {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(query).matches ?? false);
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const visible = narrow ? drawer : !collapsed;
  const dismiss = useCallback(() => setDrawer(false), []);
  const closeDrawer = useCallback(() => {
    setDrawer(false);
    requestAnimationFrame(() => button.current?.focus());
  }, []);
  const open = useCallback(() => {
    if (narrow) {
      setDrawer(true);
      requestAnimationFrame(() => {
        if (!document.querySelector(".overlay,dialog[open]") && !document.activeElement?.closest(".sidebar")) document.querySelector<HTMLButtonElement>(".sidebar .new-conversation")?.focus();
      });
    } else setCollapsed(false);
  }, [narrow]);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    function resize() { setDrawer(false); setNarrow(media.matches); }
    media?.addEventListener("change", resize);
    return () => media?.removeEventListener("change", resize);
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (shortcutKey(e) && !e.altKey && e.key.toLowerCase() === "k" && !document.querySelector(".overlay,dialog[open]")) open();
      if (drawer && e.key === "Escape" && !document.querySelector(".sidebar :is(.session-menu, .overlay, .sidebar-search-wrap)")) {
        e.preventDefault();
        closeDrawer();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [drawer, open, closeDrawer]);
  return { button, narrow, visible, drawer, dismiss, closeDrawer, open,
    toggle: () => visible ? narrow ? closeDrawer() : setCollapsed(true) : open() };
}
