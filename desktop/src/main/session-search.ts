import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ChatItem, SavedSession, SessionSearchHit } from "../shared/types";

type BodyHit = Pick<SessionSearchHit, "messageId" | "snippet">;

export interface SearchJob {
  directory: string;
  owner: string;
  identity: string;
  query: string;
  // Already scoped and ordered by the desktop. A live miss must shadow stale disk contents.
  rows: { id: string; title: string; live?: BodyHit | null }[];
}

export function searchQuery(input: unknown) {
  if (typeof input !== "string") return "";
  const query = input.trim().replace(/\s+/gu, " ");
  return query.length <= 128 ? query : "";
}

export function bodySnippet(items: readonly ChatItem[], query: string): BodyHit | null {
  const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if ((item?.kind !== "user" && item?.kind !== "assistant") || typeof item.text !== "string" ||
        typeof item.id !== "string" || !item.id) continue;
    const text = item.text.replace(/\s+/gu, " ").trim();
    const match = needle.exec(text);
    if (!match) continue;
    let start = Math.max(0, match.index - 42);
    let end = Math.min(text.length, match.index + query.length + 54);
    if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
    if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
    const snippet = (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
    return { messageId: item.id, snippet };
  }
  return null;
}

function savedSnippet(job: SearchJob, id: string) {
  if (!/^[\w-]{8,64}$/.test(id)) return null;
  const file = path.join(job.directory, id + ".json");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) return null;
    const saved: SavedSession = JSON.parse(readFileSync(file, "utf8"));
    if (saved.meta?.id !== id || !Array.isArray(saved.items) || saved.legacyReview ||
        [saved.connectionId, saved.meta.connectionId].some(owner => owner !== undefined && owner !== job.owner) ||
        (saved.resume && saved.resume.serverUrl !== job.identity) ||
        !(saved.connectionId || saved.meta.connectionId || saved.resume)) return null;
    return bodySnippet(saved.items, job.query);
  } catch { return null; } // Deleted, unreadable or incomplete. Searching never repairs a file.
}

export function searchRows(job: SearchJob): SessionSearchHit[] {
  const hits: SessionSearchHit[] = [];
  for (const row of job.rows) {
    const hit = row.live === undefined ? savedSnippet(job, row.id) : row.live;
    if (hit) hits.push({ id: row.id, title: row.title, ...hit });
    if (hits.length === 30) break;
  }
  return hits;
}
