import type { Phase, Project, Task } from "@taskforge/contracts";

export interface UsageBudgetsProps {
  project: Project;
  phases: Phase[];
  tasks: Task[];
  canManage: boolean;
}
