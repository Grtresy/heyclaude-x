import fs from "node:fs";
import { cleanModelChoices, type ModelChoice } from "../../../src/protocol";
import { writePrivateAtomic } from "./state-files";

type Catalog = { models: ModelChoice[]; updatedAt: number };

// Only a model_state carrying a list updates this cache. A start-page probe or
// an unrelated aux event from an older session must never replace it.
export class ModelCache {
  private latest = new Map<string, { scope: string; catalog: Catalog }>();
  constructor(private file: (owner: string) => string) {}

  save(owner: string, scope: string, models: ModelChoice[]) {
    const catalog = { models: cleanModelChoices(models), updatedAt: Date.now() };
    this.latest.set(owner, { scope, catalog });
    try { writePrivateAtomic(this.file(owner), JSON.stringify({ scope, ...catalog })); }
    catch { /* A cache write must not interrupt the conversation. */ }
  }

  read(owner: string, scope: string): Catalog | { models: ModelChoice[] } {
    const entry = this.latest.get(owner);
    if (entry?.scope === scope) return entry.catalog;
    try {
      const data = JSON.parse(fs.readFileSync(this.file(owner), "utf8"));
      if (data.scope === scope && Number.isSafeInteger(data.updatedAt) && Array.isArray(data.models))
        return { models: cleanModelChoices(data.models), updatedAt: data.updatedAt };
    } catch { /* Missing or damaged cache. */ }
    return { models: [] };
  }

  clear(owner: string) {
    this.latest.delete(owner);
    try { fs.unlinkSync(this.file(owner)); } catch { /* Also checked by scope on read. */ }
  }
}
