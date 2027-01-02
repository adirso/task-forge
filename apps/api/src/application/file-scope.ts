import { sharedPaths } from "@taskforge/contracts";
import type { TaskEntity } from "./models.js";

type Scope = Pick<TaskEntity, "id" | "projectId" | "number" | "title" | "status" | "pullRequestState" | "expectedFiles" | "assigneeId">;
export function released(task: Scope) {
  return ["CANCELLED", "DONE", "FAILED"].includes(task.status) || task.pullRequestState === "MERGED";
}

export function warnings(task: Scope, peers: Scope[], changed: Map<string, string[]>) {
  if (released(task)) return [];
  const files = (t: Scope) => [...(t.expectedFiles ?? []), ...(changed.get(t.id) ?? [])];
  const own = files(task);
  if (!own.length) return [];
  return peers.flatMap(peer => {
    if (peer.id === task.id || peer.projectId !== task.projectId || released(peer)) return [];
    if (["BACKLOG", "REFINING"].includes(peer.status) || (peer.status === "TODO" && !peer.assigneeId)) return [];
    const paths = sharedPaths(own, files(peer));
    return paths.length ? [{ number: peer.number, title: peer.title, paths }] : [];
  });
}
