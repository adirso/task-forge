import type { InboxItem } from "@taskforge/contracts";

export interface InboxPageProps {
  /** null until the first load finishes. */
  items: InboxItem[] | null;
  loadFailed: boolean;
  onRefresh: () => void;
  onResolved: (id: string) => void;
  onPhaseStarted: (projectId: string) => void;
}
