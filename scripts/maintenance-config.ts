// Only manual migration and live verification scripts need these machine-specific values.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

const name = z.string().min(1).refine(s => ![".", ".."].includes(s) && !/[/\\\0]/.test(s));
const homePath = z.string().refine(s => s.split("/").every(part => name.safeParse(part).success))
  .transform(s => path.join(homedir(), s));
const schema = z.strictObject({
  projects: z.record(name, z.number().int().positive()),
  previouslyImported: name,
  pinnedProject: homePath,
  oldPinName: name,
  repositoryLink: homePath,
  standaloneFolder: homePath,
  interests: z.array(z.string().min(1)),
  pendingTerms: z.array(z.string().min(1)),
}).refine(c => Object.hasOwn(c.projects, c.previouslyImported) &&
  Object.hasOwn(c.projects, path.basename(c.pinnedProject)));

export function maintenanceConfig() {
  try {
    return schema.parse(JSON.parse(readFileSync(new URL("./maintenance.local.json", import.meta.url), "utf8")));
  } catch {
    throw new Error("Missing or invalid scripts/maintenance.local.json (see docs/v2/legacy-history.md)");
  }
}
