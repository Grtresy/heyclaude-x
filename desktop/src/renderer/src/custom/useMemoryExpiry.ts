import { useLayoutEffect, useRef } from "react";

export function expired(expires?:number) {
  return expires !== undefined && (!Number.isSafeInteger(expires) || expires <= Date.now());
}

/** Neither an expiring grant nor a preview ticket necessarily emits a project event.
 * Re-check the wall clock on wake/focus too, in case the window's timers were suspended. */
export function useMemoryExpiry(expires:number | undefined, clear:()=>void) {
  const latest = useRef(clear);
  useLayoutEffect(() => { latest.current = clear; });
  useLayoutEffect(() => {
    if (expires === undefined) return;
    let timer:ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const check = () => {
      if (done) return;
      clearTimeout(timer);
      if (expired(expires)) { done = true; latest.current(); }
      else timer = setTimeout(check, Math.min(86_400_000, expires - Date.now()));
    };
    check();
    window.addEventListener("focus", check);
    return () => { done = true; clearTimeout(timer); window.removeEventListener("focus", check); };
  }, [expires]);
}
