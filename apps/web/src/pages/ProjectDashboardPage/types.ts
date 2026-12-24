import type { Project } from "@taskforge/contracts";

export interface ProjectDashboardPageProps {
  project: Project;
  canManage: boolean;
}
