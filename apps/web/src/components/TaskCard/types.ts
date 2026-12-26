import type { Project, Task, TaskStatus } from "@taskforge/contracts";

export type TaskCardProps = {
  task: Task;
  project: Project;
  onOpen: () => void;
  onMove: (status: TaskStatus) => void;
};
