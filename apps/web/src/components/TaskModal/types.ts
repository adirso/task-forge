import type { ManagementHold, Phase, Project, Tag, Task, TaskCreate, User } from "@taskforge/contracts";

export type TaskModalTab = "details" | "updates" | "plans" | "agents";

export type TaskModalProps = {
  task: Task | null;
  initialStatus: Task["status"];
  defaultPhaseId: string | null;
  project: Project;
  currentUser: User;
  members: User[];
  phases: Phase[];
  availableTags: Tag[];
  tasks: Task[];
  /** Why One Above All stopped working on this task, if it did. */
  managementHold?: ManagementHold | null;
  /** Another surface, such as search, is open on top and handles Escape itself. */
  covered?: boolean;
  onManagementChanged?: () => void;
  onClose: () => void;
  onSave: (input: TaskCreate) => Promise<void>;
  onDelete: (() => Promise<void>) | null;
  onRouted?: (task: Task) => void;
  onPlanApplied?: () => Promise<void>;
};
