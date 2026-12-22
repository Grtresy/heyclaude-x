// Formulas: the remark and rehype plugins that render inline and display formulas with KaTeX. This module (and
// KaTeX with it) is imported only when a message or a previewed file holds a formula; see math-loader.ts.
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { Options } from "react-markdown";
import { INLINE_MATH, isNumberOnly } from "./math-loader";

type Plugins = NonNullable<Options["remarkPlugins"]>;

/**
 * A formula is written by the model or comes from a file. `trust: false` keeps \href, \url, \includegraphics and
 * \html* out; `maxSize` and `maxExpand` bound what one formula can draw and expand. `strict: "ignore"`: non-LaTeX
 * input (Chinese text in a formula, for one) renders without a console warning each time. A formula KaTeX cannot
 * parse comes back as its source in a `.katex-error` span (rehype-katex retries with `throwOnError: false`).
 */
export const KATEX_OPTIONS = { trust: false, strict: "ignore", maxSize: 40, maxExpand: 1000, output: "htmlAndMathml" } as const;

interface MdNode { type: string; value?: string; children?: MdNode[]; position?: unknown; data?: Record<string, unknown>; meta?: null }

/** `$$…$$` alone in its paragraph is a display formula, as it is on GitHub; remark-math alone only does so when the dollars are on lines of their own. */
function displayMathAlone() {
  const visit = (node: MdNode) => {
    node.children?.forEach((child, i) => {
      const parts = child.type === "paragraph" ? (child.children ?? []).filter((part) => !(part.type === "text" && !part.value?.trim())) : [];
      if (parts.length === 1 && parts[0].type === "inlineMath") {
        const value = parts[0].value ?? "";
        node.children![i] = { type: "math", meta: null, value, position: child.position, data: { hName: "pre", hChildren: [
          { type: "element", tagName: "code", properties: { className: ["language-math", "math-display"] }, children: [{ type: "text", value }] }] } };
      } else visit(child);
    });
  };
  return (tree: MdNode) => visit(tree);
}

interface Position { start: { offset?: number }; end: { offset?: number } }
const unescape = (raw: string) => raw.replace(/\\([!-/:-@[-`{-~])/g, "$1");
const inlineMathNode = (value: string): MdNode => ({ type: "inlineMath", value,
  data: { hName: "code", hProperties: { className: ["language-math", "math-inline"] }, hChildren: [{ type: "text", value }] } });

/**
 * Strict inline `$…$` (see INLINE_MATH). Markdown has already removed backslash escapes from a text node, which LaTeX
 * needs (`\{`); so the source of the node is used whenever it differs from the text only by those escapes.
 */
function inlineDollarMath() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : undefined;
    const split = (node: MdNode): MdNode[] | undefined => {
      const parsed = node.value ?? "";
      if (!parsed.includes("$")) return undefined;
      const pos = node.position as Position | undefined;
      const raw = source !== undefined && pos?.start.offset !== undefined && pos.end.offset !== undefined ? source.slice(pos.start.offset, pos.end.offset) : undefined;
      const fromRaw = raw !== undefined && raw !== parsed && unescape(raw) === parsed;
      const text = fromRaw ? raw! : parsed;
      const plain = (t: string): MdNode => ({ type: "text", value: fromRaw ? unescape(t) : t });
      const parts: MdNode[] = [];
      let at = 0;
      for (const m of text.matchAll(INLINE_MATH)) {
        if (isNumberOnly(m[1])) continue;
        if (m.index! > at) parts.push(plain(text.slice(at, m.index)));
        parts.push(inlineMathNode(m[1]));
        at = m.index! + m[0].length;
      }
      if (!parts.length) return undefined;
      if (at < text.length) parts.push(plain(text.slice(at)));
      return parts;
    };
    const visit = (node: MdNode) => {
      const children = node.children;
      if (!children) return;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.type === "text") {
          const parts = split(child);
          if (parts) { children.splice(i, 1, ...parts); i += parts.length - 1; }
        } else if (child.type !== "inlineCode" && child.type !== "code" && child.type !== "math" && child.type !== "inlineMath" && child.type !== "html") visit(child);
      }
    };
    visit(tree);
  };
}

interface HtmlNode { type: string; tagName?: string; value?: string; properties?: { className?: unknown }; children?: HtmlNode[] }
const MATH_CLASSES = ["language-math", "math-display", "math-inline"];
const isMath = (node: HtmlNode) => node.type === "element" && Array.isArray(node.properties?.className) && node.properties.className.some((name) => MATH_CLASSES.includes(String(name)));
const textOf = (node: HtmlNode): string => node.type === "text" ? node.value ?? "" : (node.children ?? []).map(textOf).join("");

const MAX_RENDERED = 400;
const rendered = new Map<string, HtmlNode[]>();
const renderMath = rehypeKatex(KATEX_OPTIONS) as unknown as (tree: HtmlNode, file: unknown) => void;

/**
 * rehype-katex, one formula at a time and each source only once: while a reply arrives its whole text is parsed again
 * for every piece, and without this every formula in it would go through KaTeX again each time (about 1 ms each).
 * The markup rehype-katex made for a formula is kept and put in place whenever the same source comes by.
 */
function katexOnce() {
  return (tree: HtmlNode, file: unknown) => {
    const visit = (parent: HtmlNode) => {
      const children = parent.children ?? [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        // A display formula arrives as <pre><code class="language-math">: rehype-katex replaces the <pre>.
        const code = child.type === "element" && child.tagName === "pre" ? child.children?.find((inner) => inner.type === "element") : undefined;
        const math = code?.tagName === "code" && isMath(code) ? code : isMath(child) ? child : undefined;
        if (!math) { visit(child); continue; }
        const key = `${child.tagName}\n${(math.properties!.className as unknown[]).join(" ")}\n${textOf(child)}`;
        let result = rendered.get(key);
        if (result) rendered.delete(key);
        else {
          const root: HtmlNode = { type: "root", children: [child] };
          renderMath(root, file);
          result = root.children!;
        }
        // Most recently used last; the oldest is dropped.
        rendered.set(key, result);
        if (rendered.size > MAX_RENDERED) rendered.delete(rendered.keys().next().value!);
        children.splice(i, 1, ...result);
        i += result.length - 1;
      }
    };
    visit(tree);
  };
}
/** How many formulas are kept, for the tests. */
export const renderedFormulas = () => rendered.size;

/**
 * remark-math's own single `$` stays off: it would read “$5 和 $10” as a formula. Inline `$…$` comes from the stricter
 * inlineDollarMath instead, after displayMathAlone so a lone `$x$` paragraph stays inline.
 */
export const remarkMathPlugins: Plugins = [[remarkMath, { singleDollarTextMath: false }], displayMathAlone, inlineDollarMath];
export const rehypeMathPlugins: Plugins = [katexOnce];
