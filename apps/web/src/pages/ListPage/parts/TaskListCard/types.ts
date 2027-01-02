import type { Project, Task } from "@taskforge/contracts";

export type TaskListCardProps = {
  task: Task;
  project: Project;
  onOpen: (task: Task) => void;
};
