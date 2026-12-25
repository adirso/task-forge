import { useCallback, useEffect, useMemo, useState } from "react";
import type { ManagementStatus, Project } from "@taskforge/contracts";
import { api } from "./api";
import { createLatestOnly } from "./inbox";

const REFRESH_MS = 15_000;

/** Keeps the project's One Above All status current while the page is visible. */
export function useManagementStatus(project: Project | null) {
  const [current, setCurrent] = useState<{ projectId: string; status: ManagementStatus } | null>(null);
  const apply = useMemo(() => createLatestOnly<{ projectId: string; status: ManagementStatus }>(setCurrent), []);
  const projectId = project?.managementPolicy && !project.archivedAt ? project.id : null;
  const refresh = useCallback(async () => {
    if (!projectId || document.hidden) return;
    // The last known status stays on screen if one refresh fails.
    await apply(async () => ({ projectId, status: (await api.managementStatus(projectId)).status })).catch(() => undefined);
  }, [projectId, apply]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  return { status: current && current.projectId === projectId ? current.status : null, refresh };
}
