import type { RepositorySet } from "./repositories.js";
import { ConflictError } from "./errors.js";

export async function workPaused(r: RepositorySet, projectId: string) {
  return Boolean((await r.runs?.pauses?.(projectId))?.length);
}

export async function assertWorkAllowed(r: RepositorySet, projectId: string) {
  if (await workPaused(r, projectId)) throw new ConflictError("Agent work is paused");
}
