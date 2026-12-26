import type { Project, User } from "@taskforge/contracts";

export type SidebarProps = {
  projects: Project[];
  archivedProjects: Project[];
  showArchived: boolean;
  onToggleArchived: () => void;
  currentId: string | null;
  user: User;
  unreadCount: number;
  inboxCount: number;
  inboxActive: boolean;
  settingsActive: boolean;
  dashboardActive: boolean;
  onSearch: () => void;
  onNotifications: () => void;
  onInbox: () => void;
  onSettings: () => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onLogout: () => void;
  onReorder: (projectIds: string[]) => void;
  onHome: () => void;
  className?: string;
  onNavigate?: () => void;
  /** Makes this the mobile drawer: it gets a close button and stays inert until `open`. */
  drawer?: { open: boolean; onClose: () => void };
};
