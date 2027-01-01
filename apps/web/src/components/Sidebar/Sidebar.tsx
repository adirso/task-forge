import { useEffect, useRef } from "react";
import { Archive, Bell, ChevronDown, Inbox, LayoutDashboard, Layers3, Plus, Search, Settings, Workflow, X } from "lucide-react";
import { Avatar } from "../Avatar";
import type { SidebarProps } from "./types";
import styles from "./Sidebar.module.css";

/** The root package version, set by vite.config.ts when the web app is built. */
declare const __APP_VERSION__: string;

export function Sidebar({ projects, archivedProjects, showArchived, onToggleArchived, currentId, user, unreadCount, inboxCount, inboxActive, settingsActive, dashboardActive, onSearch, onNotifications, onInbox, onSettings, onSelect, onCreate, onLogout, onReorder, onHome, className, onNavigate, drawer }: SidebarProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const open = drawer?.open;
  useEffect(() => { if (open) closeButton.current?.focus({ preventScroll: true }); }, [open]);
  function moveProject(sourceId: string, targetId: string) {
    if (sourceId === targetId) return;
    const next = [...projects]; const sourceIndex = next.findIndex((project) => project.id === sourceId); const targetIndex = next.findIndex((project) => project.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const [moved] = next.splice(sourceIndex, 1); next.splice(targetIndex, 0, moved!); onReorder(next.map((project) => project.id));
  }
  return (
    <aside className={`sidebar ${styles.root}${className ? ` ${className}` : ""}${open ? " mobile-open" : ""}`} aria-label={drawer ? "Mobile navigation" : undefined} inert={drawer && !open} aria-hidden={drawer && !open ? true : undefined}>
      <div className="brand-lockup"><span className="brand-mark"><Layers3 /></span><span className={styles.brandName}>TaskForge<small className={styles.version} data-testid="app-version">v{__APP_VERSION__}</small></span>{drawer && <button ref={closeButton} type="button" className="mobile-sidebar-close" aria-label="Close navigation menu" onClick={drawer.onClose}><X /></button>}</div>
      <nav className="main-nav">
        <button className={dashboardActive ? "active" : ""} onClick={() => { onHome(); onNavigate?.(); }}><LayoutDashboard /><span>Home</span></button>
        <button className={inboxActive ? "active" : ""} onClick={() => { onInbox(); onNavigate?.(); }} aria-label={`Needs you${inboxCount ? `, ${inboxCount} waiting` : ""}`}><Inbox /><span>Needs you</span>{inboxCount > 0 && <i>{inboxCount > 99 ? "99+" : inboxCount}</i>}</button>
        <button onClick={() => { onSearch(); onNavigate?.(); }}><Search /><span>Search</span><kbd>⌘ K</kbd></button>
        <button onClick={() => { onNotifications(); onNavigate?.(); }} aria-label={`Notifications${unreadCount ? `, ${unreadCount} unread` : ""}`}><Bell /><span>Notifications</span>{unreadCount > 0 && <i>{unreadCount > 99 ? "99+" : unreadCount}</i>}</button>
      </nav>
      <div className="nav-section-title"><span>{showArchived ? "Archived projects" : "Projects"}</span><button className={showArchived ? "active" : ""} onClick={onToggleArchived} aria-pressed={showArchived} aria-label={showArchived ? "Show active projects" : "Show archived projects"} title={showArchived ? "Show active projects" : "Show archived projects"}><Archive /></button><button onClick={() => { onCreate(); onNavigate?.(); }} aria-label="Create project"><Plus /></button></div>
      {showArchived ? <nav className="project-nav" aria-label="Archived projects">
        {archivedProjects.length === 0 && <p className="project-nav-empty">No archived projects</p>}
        {archivedProjects.map((project) => (
          <button key={project.id} aria-label={`${project.name}. Archived`} className={currentId === project.id ? "active" : ""} onClick={() => { onSelect(project.id); onNavigate?.(); }}>
            <span className="project-glyph" style={{ background: project.color }}>{project.key.slice(0, 1)}</span>
            <span title={project.name}>{project.name}</span><small>{project.taskCount ?? 0}</small>
          </button>
        ))}
      </nav> : <nav className="project-nav">
        {projects.map((project) => (
          <button key={project.id} draggable onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/project-id", project.id); }} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); moveProject(event.dataTransfer.getData("text/project-id"), project.id); }} aria-label={`${project.name}.${project.managementPolicy ? " Managed by One Above All." : ""} Drag to reorder`} className={currentId === project.id ? "active" : ""} onClick={() => { onSelect(project.id); onNavigate?.(); }}>
            <span className="project-glyph" style={{ background: project.color }}>{project.key.slice(0, 1)}</span>
            <span title={project.name}>{project.name}</span><small className={styles.count}>{project.managementPolicy && <Workflow aria-hidden="true" />}{project.taskCount ?? 0}</small>
          </button>
        ))}
      </nav>}
      <div className="sidebar-bottom">
        <button className={settingsActive ? "active" : ""} onClick={() => { onSettings(); onNavigate?.(); }}><Settings /><span>Settings</span></button>
        <button className="profile-button" onClick={() => { onLogout(); onNavigate?.(); }} aria-label="Log out"><Avatar user={user} /><span><strong>{user.name}</strong><small>{user.email}</small></span><ChevronDown /></button>
      </div>
    </aside>
  );
}
