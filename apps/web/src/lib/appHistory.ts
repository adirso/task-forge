import type { TaskStatus } from "@taskforge/contracts";

export type ProjectView = "dashboard" | "board" | "list" | "phases" | "automations";
const PROJECT_VIEWS: readonly string[] = ["dashboard", "board", "list", "phases", "automations"];

export type AppLocation = {
  screen: "home" | "inbox" | "settings" | "project";
  /** Project key; null when only a task was linked. */
  project: string | null;
  /** Full task reference, such as `TF-3`. */
  task: string | null;
  view: ProjectView | null;
  phase: string | null;
};

/** Reads which screen a query string points to. */
export function readAppLocation(search: string): AppLocation {
  const params = new URLSearchParams(search);
  const place = { project: null, task: null, view: null, phase: null };
  if (params.has("settings")) return { ...place, screen: "settings" };
  const project = params.get("project") || null;
  const task = params.get("task") || null;
  const view = params.get("view");
  const projectView = view && PROJECT_VIEWS.includes(view) ? view as ProjectView : null;
  if (project || task) return { screen: "project", project, task, view: projectView, phase: params.get("phase") };
  if (view === "inbox") return { ...place, screen: "inbox" };
  return { ...place, screen: "home", view: projectView };
}

/** Browser history state. The new-task sheet has no address of its own, so its entry holds the sheet's starting status, never the draft. */
export type AppHistoryState = { newTask?: TaskStatus } | null;

type Entry = { href: string; newTask: TaskStatus | null };

function screenOf({ href, newTask }: Entry): string {
  const { screen, project, task, view } = readAppLocation(new URL(href).search);
  return JSON.stringify([screen, project, task, view, Boolean(newTask)]);
}

/**
 * How to record a change of screen. Moving to another screen adds a history entry, so Back returns to the previous one.
 * Details of the same screen, such as the board phase, update the current entry.
 */
export function historyAction(current: Entry, next: Entry): "push" | "replace" | "none" {
  if (current.href === next.href && current.newTask === next.newTask) return "none";
  return screenOf(current) === screenOf(next) ? "replace" : "push";
}
