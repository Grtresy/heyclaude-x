import path from "node:path";
import type { ToolName } from "../../shared/types";

type Input = Record<string, unknown>;
type Directory = { cwd: string; root: string; directoryVersion: number };
type Grant = { kind: "all" } | {
  kind: "scoped"; content: string; version: number;
  matches(input: Input, target?: string): boolean;
};

// A strict subset of shell syntax. Never split or normalize a shell program:
// quoting, expansion, redirection and command separators all require a new decision.
function simpleCommand(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 &&
    /^[a-zA-Z0-9_./@+-]+(?: [a-zA-Z0-9_./@+-][a-zA-Z0-9_./@+=-]*)*$/.test(value);
}

function commandRule(content: string): GrantMatcher | undefined {
  const prefix = content.endsWith(":*") || content.endsWith(" *");
  const base = prefix ? content.slice(0, -2) : content;
  if (!simpleCommand(base)) return;
  return ({ command }) => simpleCommand(command) &&
    (command === base || (prefix && command.startsWith(base + " ")));
}

type GrantMatcher = (input: Input, target?: string) => boolean;

// Session /paths anchor at the primary directory, //paths at the filesystem
// root. Match both the lexical request and the resolved preflight target.
// Literal names are deliberately pinned to one file, never a basename search.
function fileRule(content: string, dir: Directory): GrantMatcher | undefined {
  if (process.platform === "win32") return;
  const subtree = content.endsWith("/**");
  const literal = subtree ? content.slice(0, -3) : content;
  const absolute = literal.startsWith("//");
  const relative = literal.replace(/^(?:\/\/|\.\/|\/)/, "");
  if (!relative.split("/").every(part => part !== "." && part !== ".." &&
      /^[\p{L}\p{N}_.@+-]+$/u.test(part))) return;
  const base = absolute ? "/" : literal.startsWith("/") ? dir.root : dir.cwd;
  const expected = path.resolve(base, relative);
  const inside = path.relative(dir.root, expected);
  if (!inside || inside === ".." || inside.startsWith("../") || path.isAbsolute(inside)) return;
  const cwd = dir.cwd;
  return (input, target) => {
    if (!target || typeof input.path !== "string" || input.path.split("/").includes("..")) return false;
    if (path.resolve(cwd, input.path) !== target) return false;
    return subtree ? target.startsWith(expected + path.sep) : target === expected;
  };
}

// Compile only a single, visible allow rule for this very call. No hidden
// sibling grants, other tools, persisted rules or unrecognized update shapes.
export function proposedGrant(name: ToolName, suggestions: unknown, dir: Directory,
    input: Input, target?: string): Grant | undefined {
  if (!Array.isArray(suggestions) || suggestions.length !== 1) return;
  const update = suggestions[0];
  if (update?.type !== "addRules" || update.behavior !== "allow" || update.destination !== "session" ||
      !Array.isArray(update.rules) || update.rules.length !== 1) return;
  const rule = update.rules[0];
  const local = rule?.toolName === "mcp__local__" + name;
  const alias = name === "bash" ? "Bash" : name === "write_file" ? "Write" :
    name === "edit_file" ? "Edit" : name === "notebook_edit" ? "NotebookEdit" : undefined;
  if (!local && (!alias || rule?.toolName !== alias)) return;
  const content = rule.ruleContent;
  if (content === undefined) return local ? { kind: "all" } : undefined;
  if (typeof content !== "string" || !content || content.length > 512) return;
  const matches = name === "bash" ? commandRule(content) : alias ? fileRule(content, dir) : undefined;
  if (matches?.(input, target)) return { kind: "scoped", content, version: dir.directoryVersion, matches };
}

// Owned exclusively by one LiveSession. Never hydrate from transcript metadata.
export class SessionGrants {
  private whole = new Set<ToolName>();
  private scoped = new Map<ToolName, Map<string, Extract<Grant, { kind: "scoped" }>>>();

  add(name: ToolName, grant: Grant) {
    if (grant.kind === "all") { this.whole.add(name); return; }
    const rules = this.scoped.get(name) ?? new Map();
    rules.set(grant.content, grant);
    this.scoped.set(name, rules);
  }

  has(name: ToolName, input: Input, version: number, target?: string) {
    if (this.whole.has(name)) return true;
    for (const grant of this.scoped.get(name)?.values() ?? [])
      if (grant.version === version && grant.matches(input, target)) return true;
    return false;
  }
}
