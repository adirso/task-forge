import { useEffect, useMemo, useRef } from "react";
import type { Phase, Task } from "@taskforge/contracts";
import { api } from "./api";
import { createLiveRefresh } from "./liveRefresh";

// Half the 30 seconds a change may take to show, so one failed refresh still fits.
const REFRESH_MS = 15_000;

type LiveTasks = { tasks: Task[]; phases: Phase[] };

/** Keeps the open project's tasks current while the page is visible. Pass null when no tasks are on screen. */
export function useLiveTasks(projectId: string | null, apply: (data: LiveTasks) => void) {
  const latest = useRef({ projectId, apply });
  latest.current = { projectId, apply };
  const live = useMemo(() => createLiveRefresh<LiveTasks | null>(async () => {
    const id = latest.current.projectId;
    if (!id || document.hidden) return null;
    // Phases come along because a task can move to a phase that was just created.
    const [{ tasks }, { phases }] = await Promise.all([api.tasks(id), api.phases(id)]);
    return { tasks, phases };
  }, (data) => { if (data) latest.current.apply(data); }), []);

  useEffect(() => {
    if (!projectId) return;
    const refresh = () => { if (!document.hidden) void live.refresh(); };
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    // Whatever is still loading belongs to the project or view that was just left.
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); live.discard(); };
  }, [projectId, live]);

  useEffect(() => {
    let release: (() => void) | null = null;
    const start = () => { release ??= live.hold(); };
    const end = () => { release?.(); release = null; };
    // A dropped card moves to another column, so its own dragend may never reach the document.
    const endings = ["drop", "dragend", "pointerdown"];
    document.addEventListener("dragstart", start);
    for (const name of endings) document.addEventListener(name, end);
    return () => {
      document.removeEventListener("dragstart", start);
      for (const name of endings) document.removeEventListener(name, end);
      end();
    };
  }, [live]);

  return live;
}
