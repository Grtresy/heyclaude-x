// Formulas are rare in these conversations: KaTeX and the math plugins load when the first text with a formula is
// shown (like the highlighter), and every message waiting for them renders again once they are there.
import { useEffect, useSyncExternalStore } from "react";

export type MathPlugins = Pick<typeof import("./math"), "remarkMathPlugins" | "rehypeMathPlugins">;

let loaded: MathPlugins | undefined;
let loading: Promise<void> | undefined;
const waiting = new Set<() => void>();

/**
 * Inline `$…$`, read strictly so prices and shell variables stay text (the rule pandoc uses, a little stricter):
 * the opening `$` is not after a letter, digit, `$` or `\\` and is followed by a non-space; the closing `$` follows a
 * non-space and is not followed by a letter, digit or `$`; one line only; content that is only a number is not math.
 * “$E=mc^2$” is a formula; “$5 和 $10”, “$HOME/$PATH”, “$100$” and “\\$x\\$” are not.
 */
export const INLINE_MATH = /(?<![\\$\w])\$(?=[^\s$])((?:\\.|[^$\\\n])+?)(?<=[^\s\\])\$(?![\w$])/g;
export const isNumberOnly = (content: string) => /^[\d\s.,]+$/.test(content);
function hasInlineMath(text: string) {
  if (!text.includes("$")) return false;
  for (const match of text.matchAll(INLINE_MATH)) if (!isNumberOnly(match[1])) return true;
  return false;
}

/** Whether the text can hold a formula at all: `$$`, a fenced block marked `math`, or a strict inline `$…$`. */
export const mayHaveMath = (text: string) => text.includes("$$") || /(?:^|\n)[ \t>]*(?:`{3,}|~{3,})[ \t]*math(?:\s|$)/.test(text) || hasInlineMath(text);

export function loadMath(): Promise<void> {
  loading ??= import("./math").then((math) => {
    loaded = math;
    for (const changed of [...waiting]) changed();
  }, () => { loading = undefined; /* The source stays readable; the next formula tries again. */ });
  return loading;
}

const watch = (changed: () => void) => { waiting.add(changed); return () => { waiting.delete(changed); }; };

/** The math plugins when `needed` and loaded; asks for them otherwise. */
export function useMath(needed: boolean): MathPlugins | undefined {
  const math = useSyncExternalStore(watch, () => needed ? loaded : undefined, () => needed ? loaded : undefined);
  useEffect(() => { if (needed && !loaded) void loadMath(); }, [needed]);
  return math;
}
