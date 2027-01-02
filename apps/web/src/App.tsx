import { WorkControl } from "./WorkControl";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { phaseBranchName, type AuthResponse, type InboxItem, type Notification, type Phase, type Project, type Tag, type Task, type TaskCreate, type TaskPriority, type TaskSearchResult, type TaskStatus, type User } from "@taskforge/contracts";
import { Archive, BarChart3, Bell, Filter, Flag, Inbox, Kanban, LayoutList, Link2, Menu, Search, Tag as TagIcon, X, Zap } from "lucide-react";
import { api, ApiError, SIGNED_OUT_EVENT } from "./lib/api";
import { copyText } from "./lib/clipboard";
import { AccountLinkPage } from "./pages/AccountLinkPage";
import { Login } from "./pages/Login";
import { Sidebar } from "./components/Sidebar";
import { BoardPage } from "./pages/BoardPage";
import { ListPage } from "./pages/ListPage";
import { TaskModal } from "./components/TaskModal";
import { ProjectModal } from "./components/ProjectModal";
import { NotificationPanel } from "./components/NotificationPanel";
import { SearchPalette } from "./components/SearchPalette";
import { SettingsPage } from "./pages/SettingsPage";
import { readAccountLink } from "./lib/accountLink";
import { historyAction, readAppLocation, type AppHistoryState, type AppLocation, type ProjectView } from "./lib/appHistory";
import { assignableUsers, userLabel } from "./lib/userKind";
import { PhasesPage } from "./pages/PhasesPage";
import { ProjectDeleteModal } from "./components/ProjectDeleteModal";
import { ProjectArchiveModal } from "./components/ProjectArchiveModal";
import { ProjectMembersModal } from "./components/ProjectMembersModal";
import { ManagementBadge } from "./components/ManagementBadge";
import { useLiveTasks } from "./lib/useLiveTasks";
import { useManagementStatus } from "./lib/useManagementStatus";
import { ProjectHeaderActions } from "./components/ProjectHeaderActions";
import { LogoutConfirmModal } from "./components/LogoutConfirmModal";
import { AutomationsPage } from "./pages/AutomationsPage";
import { ProjectDashboardPage } from "./pages/ProjectDashboardPage";
import { DashboardPage } from "./pages/DashboardPage";
import { InboxPage } from "./pages/InboxPage";
import { MultiFilterDropdown } from "./components/MultiFilterDropdown";
import { PhaseMergeModal } from "./components/PhaseMergeModal";
import { boardPhaseQueryValue, resolveBoardPhase } from "./lib/boardPhase";
import { createLatestOnly } from "./lib/inbox";
import { priorityMeta, statusMeta } from "./lib/ui";
import styles from "./App.module.css";

type DefaultView = "board" | "list";
const INBOX_REFRESH_MS = 30_000;

/** The starting status of the new-task sheet recorded in the current history entry, or null when it has none. */
function recordedNewTask(project: Project): TaskStatus | null {
  const status = (window.history.state as AppHistoryState)?.newTask;
  if (!status) return null;
  return project.availableStatuses.includes(status) ? status : project.defaultStatus;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [accountLink, setAccountLink] = useState(() => readAccountLink(window.location.hash));
  const [projects, setProjects] = useState<Project[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<Project[]>([]);
  const [showArchived, setShowArchived] = useState(() => new URLSearchParams(window.location.search).get("projects") === "archived");
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [phases, setPhases] = useState<Phase[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [boardPhaseId, setBoardPhaseId] = useState<string | null>(null);
  const [allUsers, setAllUsers] = useState<User[]>([]);
  const [view, setView] = useState<ProjectView>(() => localStorage.getItem("taskforge_default_view") === "list" ? "list" : "board");
  const [query, setQuery] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<TaskStatus[]>([]);
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority[]>([]);
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [estimateMin, setEstimateMin] = useState("");
  const [estimateMax, setEstimateMax] = useState("");
  const [includeUnestimated, setIncludeUnestimated] = useState(false);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [newTaskStatus, setNewTaskStatus] = useState<TaskStatus | null>(null);
  const [showProjectModal, setShowProjectModal] = useState(false);
  const [showEditProject, setShowEditProject] = useState(false);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState("");
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsVisit, setSettingsVisit] = useState(0);
  const [showInbox, setShowInbox] = useState(false);
  const [inboxItems, setInboxItems] = useState<InboxItem[] | null>(null);
  const [inboxFailed, setInboxFailed] = useState(false);
  const [textSize, setTextSize] = useState<"comfortable" | "large">(() => localStorage.getItem("taskforge_text_size") === "large" ? "large" : "comfortable");
  const [showDeleteProject, setShowDeleteProject] = useState(false);
  const [showArchiveProject, setShowArchiveProject] = useState(false);
  const [showMembersModal, setShowMembersModal] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showMobileNav, setShowMobileNav] = useState(false);
  const mobileMenuButton = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLElement>(null);
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [phaseMergeDraft, setPhaseMergeDraft] = useState<{ phaseNumber: number; sourceBranch: string; title: string; body: string; compareUrl: string } | null>(null);

  /** The address follows the screen once a navigation settles; `replace` keeps that from adding a history entry. */
  const [navigation, setNavigation] = useState({ settled: false, replace: true });
  const navigationId = useRef(0);
  const recordedNavigation = useRef<typeof navigation | null>(null);
  /** Starts a move that needs no loading. A project that is still loading no longer opens. */
  const startNavigation = useCallback((replace = false) => {
    navigationId.current += 1;
    setNavigation({ settled: true, replace });
  }, []);
  /** Runs a move that loads data, recorded as one step when it finishes. A newer move takes over. */
  const navigate = useCallback(async (move: (isCurrent: () => boolean) => Promise<void>, replace = false) => {
    const id = ++navigationId.current;
    const isCurrent = () => navigationId.current === id;
    setNavigation({ settled: false, replace });
    try { await move(isCurrent); }
    finally { if (isCurrent()) setNavigation({ settled: true, replace }); }
  }, []);

  const showsTasks = (view === "board" || view === "list") && !showSettings && !showInbox;
  const liveTasks = useLiveTasks(showsTasks ? currentProject?.id ?? null : null, (data) => { setTasks(data.tasks); setPhases(data.phases); });
  /** Every change made here goes through this, so a refresh that started earlier cannot undo it. */
  const changeTasks = useCallback((next: SetStateAction<Task[]>) => { liveTasks.discard(); setTasks(next); }, [liveTasks]);

  function applyProjectMembers(updated: Project) {
    if (currentProject?.id !== updated.id) return;
    const memberIds = new Set(updated.members?.map((member) => member.id) ?? []);
    setCurrentProject(updated);
    changeTasks((items) => items.map((task) => task.assigneeId && !memberIds.has(task.assigneeId) ? { ...task, assigneeId: null, assignee: null } : task));
  }

  /** Resolves to null when the user moved elsewhere before the project arrived. */
  const loadProject = useCallback((id: string, phaseRef?: string | null) => liveTasks.during(async () => {
    const startedIn = navigationId.current;
    const [{ project }, taskData, phaseData, tagData] = await Promise.all([api.project(id), api.tasks(id), api.phases(id), api.tags(id)]);
    if (navigationId.current !== startedIn) return null;
    setCurrentProject(project); changeTasks(taskData.tasks); setPhases(phaseData.phases); setTags(tagData.tags); setTagFilter([]);
    setBoardPhaseId(resolveBoardPhase(phaseData.phases, phaseRef)?.id ?? null);
    return { project, tasks: taskData.tasks, phases: phaseData.phases };
  }), [liveTasks, changeTasks]);

  const applyInbox = useMemo(() => createLatestOnly<InboxItem[]>(setInboxItems), []);
  const refreshInbox = useCallback(() => applyInbox(async () => (await api.inbox()).items)
    .then(() => setInboxFailed(false), () => setInboxFailed(true)), [applyInbox]);

  const openLinkedProject = useCallback(async (place: AppLocation, isCurrent: () => boolean) => {
    const context = await api.context({ project: place.project ?? undefined, task: place.task ?? undefined });
    if (!isCurrent()) return;
    const loaded = await loadProject(context.project.id, place.phase);
    if (!loaded) return;
    if (place.view) setView(place.view);
    setShowSettings(false); setShowInbox(false);
    setSelectedTask(context.task ? loaded.tasks.find((task) => task.id === context.task?.id) ?? context.task : null);
    setNewTaskStatus(recordedNewTask(loaded.project));
  }, [loadProject]);

  const loadWorkspace = useCallback(() => navigate(async (isCurrent) => {
    const [{ user: me }, { projects: projectList }, notificationData] = await Promise.all([api.me(), api.projects(), api.notifications()]);
    const userData = me.role === "ADMIN" ? await api.users() : { users: [me] };
    setUser(me); setProjects(projectList); setAllUsers(userData.users); setNotifications(notificationData.notifications);
    const place = readAppLocation(window.location.search);
    if (place.view) setView(place.view);
    setSelectedTask(null); setShowSettings(place.screen === "settings"); setShowInbox(place.screen === "inbox");
    if (place.screen !== "project") return;
    try { await openLinkedProject(place, isCurrent); }
    catch { if (projectList[0] && isCurrent()) await loadProject(projectList[0].id); }
  }, true), [navigate, openLinkedProject, loadProject]);

  useEffect(() => {
    if (!localStorage.getItem("taskforge_token")) { setLoading(false); return; }
    loadWorkspace().catch((error) => { if (error instanceof ApiError && error.status === 401) localStorage.removeItem("taskforge_token"); }).finally(() => setLoading(false));
  }, [loadWorkspace]);

  useEffect(() => {
    // Pasting a link into a tab that already shows TaskForge changes only the hash, without a reload.
    const openLink = () => setAccountLink(readAccountLink(window.location.hash));
    window.addEventListener("hashchange", openLink);
    window.addEventListener(SIGNED_OUT_EVENT, logout);
    return () => { window.removeEventListener("hashchange", openLink); window.removeEventListener(SIGNED_OUT_EVENT, logout); };
  }, []);

  const { status: managementStatus, refresh: refreshManagement } = useManagementStatus(currentProject);
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    let active = true;
    void refreshInbox();
    function poll() {
      if (document.hidden) return;
      void refreshInbox();
      api.notifications().then((data) => { if (active) setNotifications(data.notifications); }).catch(() => undefined);
    }
    const timer = window.setInterval(poll, INBOX_REFRESH_MS);
    document.addEventListener("visibilitychange", poll);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", poll); };
  }, [userId, refreshInbox]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault(); setShowMobileNav(false); setShowSearch(true);
      }
      if (event.key === "Escape") setShowSearch(false);
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  const closeMobileNav = useCallback(() => {
    setShowMobileNav(false);
    mobileMenuButton.current?.focus();
  }, []);

  useEffect(() => {
    if (!showMobileNav) return;
    function closeOnEscape(event: KeyboardEvent) { if (event.key === "Escape") closeMobileNav(); }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [showMobileNav, closeMobileNav]);

  useEffect(() => {
    document.documentElement.dataset.textSize = textSize;
  }, [textSize]);

  useEffect(() => {
    // On phones every page shares the workspace scroller, so a new page has to start at its top.
    workspace.current?.scrollTo(0, 0);
    const tab = workspace.current?.querySelector<HTMLElement>(".project-tabs .active");
    const tabs = tab?.parentElement;
    if (tab && tabs) tabs.scrollTo({ left: tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2 });
  }, [loading, currentProject?.id, view, showSettings, showInbox]);

  useEffect(() => {
    if (!user || !showArchived) return;
    api.projects("archived").then(({ projects: archived }) => setArchivedProjects(archived)).catch(() => flash("Could not load archived projects"));
  }, [user, showArchived]);

  useEffect(() => {
    if (currentProject?.archivedAt) setShowArchived(true);
  }, [currentProject?.id, currentProject?.archivedAt]);

  // A layout effect, so the address is recorded before the settings page updates it with its own tab.
  useLayoutEffect(() => {
    if (!user || !navigation.settled) return;
    const url = new URL(window.location.href);
    if (showSettings) {
      if (!url.searchParams.get("settings")) url.searchParams.set("settings", "account");
      url.searchParams.delete("project"); url.searchParams.delete("task"); url.searchParams.delete("phase"); url.searchParams.delete("view");
    } else if (showInbox) {
      for (const param of ["settings", "agent", "agentTab", "project", "task", "phase"]) url.searchParams.delete(param);
      url.searchParams.set("view", "inbox");
    } else if (currentProject) {
      url.searchParams.delete("settings");
      url.searchParams.delete("agent");
      url.searchParams.delete("agentTab");
      url.searchParams.set("project", currentProject.key);
      url.searchParams.set("view", view);
      if (selectedTask) url.searchParams.set("task", `${currentProject.key}-${selectedTask.number}`);
      else url.searchParams.delete("task");
      const phaseQuery = view === "board" ? boardPhaseQueryValue(phases.find((phase) => phase.id === boardPhaseId) ?? null, phases.find((phase) => phase.isActive) ?? null) : null;
      if (phaseQuery) url.searchParams.set("phase", phaseQuery);
      else url.searchParams.delete("phase");
    } else {
      url.searchParams.delete("settings");
      url.searchParams.delete("agent");
      url.searchParams.delete("agentTab");
      url.searchParams.delete("project");
      url.searchParams.delete("task");
      url.searchParams.delete("phase");
      url.searchParams.delete("view");
    }
    if (showArchived && !showSettings) url.searchParams.set("projects", "archived");
    else url.searchParams.delete("projects");
    const newTask = currentProject && !selectedTask && !showSettings && !showInbox ? newTaskStatus : null;
    const replace = navigation.replace && recordedNavigation.current !== navigation;
    recordedNavigation.current = navigation;
    const action = historyAction({ href: window.location.href, newTask: (window.history.state as AppHistoryState)?.newTask ?? null }, { href: url.toString(), newTask });
    if (action === "none") return;
    const state: AppHistoryState = newTask ? { newTask } : {};
    if (action === "push" && !replace) window.history.pushState(state, "", url);
    else window.history.replaceState(state, "", url);
  }, [user, navigation, showSettings, showInbox, currentProject, selectedTask, newTaskStatus, view, boardPhaseId, phases, showArchived]);

  /** Shows the screen of the history entry that Back or Forward moved to, reusing the open project when it is the same one. */
  function restoreLocation() {
    if (!user) return;
    const place = readAppLocation(window.location.search);
    closeOverlays();
    if (place.screen === "project") {
      if (!currentProject || place.project !== currentProject.key) {
        setSelectedTask(null);
        navigate((isCurrent) => openLinkedProject(place, isCurrent), true).catch(() => flash("Could not load project"));
        return;
      }
      if (place.view) setView(place.view);
      if (place.view === "board") setBoardPhaseId(resolveBoardPhase(phases, place.phase)?.id ?? null);
      leaveWorkspacePages();
      const { project, task: taskRef } = place;
      const task = tasks.find((item) => `${currentProject.key}-${item.number}` === taskRef) ?? null;
      setSelectedTask(task);
      setNewTaskStatus(recordedNewTask(currentProject));
      if (taskRef && !task) {
        navigate(async (isCurrent) => {
          const context = await api.context({ project, task: taskRef });
          if (isCurrent()) setSelectedTask(context.task ?? null);
        }, true).catch(() => flash("The related task is no longer available"));
        return;
      }
    } else {
      setSelectedTask(null);
      setShowSettings(place.screen === "settings"); setShowInbox(place.screen === "inbox");
      // The settings page reads its tab from the address when it opens.
      if (place.screen === "settings") setSettingsVisit((visit) => visit + 1);
      if (place.screen === "inbox") void refreshInbox();
      if (place.screen === "home") setCurrentProject(null);
    }
    startNavigation(true);
  }
  useEffect(() => {
    window.addEventListener("popstate", restoreLocation);
    return () => window.removeEventListener("popstate", restoreLocation);
  });

  async function login(email: string, password: string) {
    const result = await api.login(email, password);
    localStorage.setItem("taskforge_token", result.token); setUser(result.user); setLoading(true);
    await loadWorkspace(); setLoading(false);
  }
  function closeAccountLink() { window.history.replaceState({}, "", window.location.pathname + window.location.search); setAccountLink(null); }
  /** Someone else may have been signed in here, so start clean instead of clearing their data piece by piece. */
  function finishAccountLink(result: AuthResponse) { localStorage.setItem("taskforge_token", result.token); window.location.replace(window.location.pathname); }
  const refreshUsers = useCallback(async () => setAllUsers((await api.users()).users), []);
  function openMembers() {
    setShowMembersModal(true);
    // Someone may have accepted an invite since the workspace loaded.
    if (user?.role === "ADMIN") void refreshUsers().catch(() => undefined);
  }
  function logout() { startNavigation(true); localStorage.removeItem("taskforge_token"); setUser(null); setProjects([]); setArchivedProjects([]); setCurrentProject(null); setInboxItems(null); setShowInbox(false); setShowLogoutConfirm(false); }
  /** Signing out on purpose starts over at Home; an expired session keeps its address, so signing in again returns there. */
  function confirmLogout() { window.history.replaceState({}, "", window.location.pathname); logout(); }
  function leaveWorkspacePages() { setShowSettings(false); setShowInbox(false); }
  function closeOverlays() {
    setNewTaskStatus(null); setShowProjectModal(false); setShowEditProject(false); setShowDeleteProject(false); setShowArchiveProject(false); setShowMembersModal(false);
    setShowLogoutConfirm(false); setShowNotifications(false); setShowSearch(false); setShowMobileNav(false); setPhaseMergeDraft(null);
  }
  function openHome() { startNavigation(); leaveWorkspacePages(); setCurrentProject(null); setSelectedTask(null); }
  function openSettings() { startNavigation(); setSelectedTask(null); setShowSettings(true); }
  function selectProject(id: string) {
    leaveWorkspacePages(); setSelectedTask(null);
    navigate(async () => { await loadProject(id); }).catch(() => flash("Could not load project"));
  }
  function startProject() { startNavigation(); leaveWorkspacePages(); setShowProjectModal(true); }
  function openTask(task: Task) { startNavigation(); setNewTaskStatus(null); setSelectedTask(task); }
  function closeTask() {
    setSelectedTask(null); setNewTaskStatus(null);
    // Closing the new-task sheet steps back over its entry instead of adding one. The move settles in restoreLocation,
    // so the sheet's entry is not overwritten with the project's before the browser has left it.
    if ((window.history.state as AppHistoryState)?.newTask) {
      navigationId.current += 1;
      setNavigation({ settled: false, replace: true });
      window.history.back();
    }
  }
  function openInbox() { startNavigation(); setShowSettings(false); setSelectedTask(null); setNewTaskStatus(null); setShowInbox(true); void refreshInbox(); }
  function flash(message: string) { setToast(message); window.setTimeout(() => setToast(""), 2600); }

  const visibleTasks = useMemo(() => tasks.filter((task) => {
    const matchesQuery = !query || `${task.title} ${task.description} ${task.tags.map((tag) => tag.name).join(" ")} ${currentProject?.key}-${task.number}`.toLowerCase().includes(query.toLowerCase());
    const estimate = task.estimatePoints;
    const hasEstimateRange = Boolean(estimateMin || estimateMax);
    const inEstimateRange = estimate !== null
      && (!estimateMin || estimate >= Number(estimateMin))
      && (!estimateMax || estimate <= Number(estimateMax));
    const matchesEstimate = !hasEstimateRange && !includeUnestimated
      ? true
      : ((includeUnestimated && estimate === null) || (hasEstimateRange && inEstimateRange));
    return matchesQuery
      && (!assigneeFilter.length || (task.assigneeId !== null && assigneeFilter.includes(task.assigneeId)))
      && (!statusFilter.length || statusFilter.includes(task.status))
      && (!priorityFilter.length || priorityFilter.includes(task.priority))
      && (!tagFilter.length || task.tags.some((tag) => tagFilter.includes(tag.id)))
      && matchesEstimate;
  }), [tasks, query, assigneeFilter, statusFilter, priorityFilter, tagFilter, estimateMin, estimateMax, includeUnestimated, currentProject]);

  const activePhase = phases.find((phase) => phase.isActive) ?? null;
  const selectedBoardPhase = phases.find((phase) => phase.id === boardPhaseId) ?? activePhase;
  const boardTasks = selectedBoardPhase ? visibleTasks.filter((task) => task.phaseId === selectedBoardPhase.id) : [];
  const selectedPhaseHasTasks = selectedBoardPhase ? tasks.some((task) => task.phaseId === selectedBoardPhase.id) : false;
  const activeFilterCount = [
    statusFilter.length,
    assigneeFilter.length,
    priorityFilter.length,
    tagFilter.length,
    estimateMin,
    estimateMax,
    includeUnestimated,
  ].filter(Boolean).length;

  async function saveTask(input: TaskCreate) {
    if (!currentProject) return;
    if (selectedTask) {
      const { task } = await api.updateTask(selectedTask.id, input); changeTasks((items) => items.map((item) => item.id === task.id ? task : item)); flash("Task updated");
    } else {
      const { task } = await api.createTask(currentProject.id, input); changeTasks((items) => [...items, task]); flash("Task created");
    }
    const [phaseData, tagData] = await Promise.all([api.phases(currentProject.id), api.tags(currentProject.id)]); setPhases(phaseData.phases); setTags(tagData.tags);
  }
  async function moveTask(id: string, status: TaskStatus) {
    const existing = tasks.find((task) => task.id === id); if (!existing || existing.status === status) return;
    changeTasks((items) => items.map((task) => task.id === id ? { ...task, status } : task));
    try { const { task } = await api.updateTask(id, { status }); changeTasks((items) => items.map((item) => item.id === id ? task : item)); }
    catch { changeTasks((items) => items.map((task) => task.id === id ? existing : task)); flash("Could not move task"); }
  }
  async function refreshTasksAfterPlan() {
    if (!currentProject) return;
    const [taskData, phaseData] = await Promise.all([api.tasks(currentProject.id), api.phases(currentProject.id)]);
    changeTasks(taskData.tasks);
    setPhases(phaseData.phases);
  }
  async function mergeActivePhase() {
    if (!currentProject || !activePhase) return;
    try {
      const { branch } = await api.ensurePhaseBranch(currentProject.id, activePhase.id);
      const sourceBranch = branch.branchName || phaseBranchName(currentProject.key, activePhase.number);
      const repository = currentProject.repoUrl?.replace(/\.git$/, "").replace(/\/$/, "") ?? "";
      const compareUrl = repository ? `${repository}/compare/main...${encodeURIComponent(sourceBranch)}?expand=1` : "";
      setPhaseMergeDraft({ phaseNumber: activePhase.number, sourceBranch, title: `Merge Phase ${activePhase.number} into main`, body: `## Summary\n\nMerge the completed Phase ${activePhase.number} delivery branch into main.\n\nSource: ${sourceBranch}\nTarget: main`, compareUrl });
    } catch (error) {
      flash(error instanceof ApiError ? error.message : "Could not merge phase to main");
    }
  }
  async function deleteSelected() {
    if (!selectedTask || !window.confirm(`Delete ${currentProject?.key}-${selectedTask.number} and any subtasks?`)) return;
    await api.deleteTask(selectedTask.id); changeTasks((items) => items.filter((item) => item.id !== selectedTask.id && item.parentId !== selectedTask.id));
    if (currentProject) setPhases((await api.phases(currentProject.id)).phases);
    startNavigation(true); setSelectedTask(null); flash("Task deleted");
  }
  async function createProject(input: { sourceProjectId?: string; key: string; name: string; description: string; repoUrl: string | null; localRepoPath: string | null; color: string }) {
    const { project } = await api.createProject(input); setProjects((items) => [project, ...items]); setShowArchived(false); leaveWorkspacePages(); await navigate(async () => { await loadProject(project.id); }); flash(input.sourceProjectId ? "Project created with members, automations, and workflow settings copied" : "Project created");
  }
  async function updateProject(input: { name: string; description: string; repoUrl: string | null; localRepoPath: string | null; color: string; availableStatuses: TaskStatus[]; defaultStatus: TaskStatus; agentWorkflow?: import("@taskforge/contracts").AgentWorkflow | null; hiddenEmptyStatuses?: TaskStatus[]; mergeTarget?: "main" | "phase"; dependencyResolutionStatuses?: import("@taskforge/contracts").DependencyResolutionStatus[]; reviewPolicy?: import("@taskforge/contracts").ProjectReviewPolicy; escalationPolicy?: import("@taskforge/contracts").ProjectEscalationPolicy | null; managementPolicy?: import("@taskforge/contracts").ProjectManagementPolicy | null }) {
    if (!currentProject) return;
    const { project } = await api.updateProject(currentProject.id, input);
    setCurrentProject((current) => current?.id === project.id ? { ...current, ...project } : current);
    setProjects((items) => items.map((item) => item.id === project.id ? { ...item, ...project } : item));
    setArchivedProjects((items) => items.map((item) => item.id === project.id ? { ...item, ...project } : item));
    setShowEditProject(false); flash("Project updated");
  }
  async function enableAgentWorkflow() {
    if (!currentProject) return;
    const { project } = await api.enableAgentWorkflow(currentProject.id);
    setCurrentProject((current) => current?.id === project.id ? { ...current, ...project } : current);
    setProjects((items) => items.map((item) => item.id === project.id ? { ...item, ...project } : item));
    flash("Agent workflow enabled");
  }
  async function openNotification(notification: Notification) {
    if (!notification.readAt) {
      const { notification: updated } = await api.readNotification(notification.id);
      setNotifications((items) => items.map((item) => item.id === updated.id ? updated : item));
    }
    if (notification.type === "BACKUP_FAILED") {
      // A full load, because an open settings page keeps its own tab.
      window.location.assign("/?settings=backup");
      return;
    }
    const { projectId, taskId } = notification;
    await navigate(async (isCurrent) => {
      if (projectId) { leaveWorkspacePages(); if (!await loadProject(projectId)) return; }
      if (taskId) {
        try { const { task } = await api.task(taskId); if (isCurrent()) setSelectedTask(task); }
        catch { flash("The related task is no longer available"); }
      }
      if (isCurrent()) setShowNotifications(false);
    });
  }
  async function readAllNotifications() {
    await api.readAllNotifications();
    const readAt = new Date().toISOString();
    setNotifications((items) => items.map((item) => item.readAt ? item : { ...item, readAt }));
  }
  async function openSearchResult(task: TaskSearchResult) {
    await navigate(async () => {
      if (!await loadProject(task.projectId)) return;
      leaveWorkspacePages();
      setSelectedTask(task);
      setShowSearch(false);
    });
  }
  function changeDefaultView(nextView: DefaultView) { setView(nextView); localStorage.setItem("taskforge_default_view", nextView); }
  function changeTextSize(nextSize: "comfortable" | "large") { setTextSize(nextSize); localStorage.setItem("taskforge_text_size", nextSize); }
  async function copyProjectLink() {
    if (!currentProject) return;
    const url = new URL(window.location.href);
    url.search = ""; url.searchParams.set("project", currentProject.key); url.searchParams.set("view", view);
    const phaseQuery = view === "board" ? boardPhaseQueryValue(selectedBoardPhase, activePhase) : null;
    if (phaseQuery) url.searchParams.set("phase", phaseQuery);
    await copyText(url.toString()); flash("Project link copied");
  }
  async function deleteCurrentProject() {
    if (!currentProject) return;
    await api.deleteProject(currentProject.id);
    const remaining = projects.filter((project) => project.id !== currentProject.id);
    // The deleted project's history entry becomes whichever screen opens next.
    await navigate(async () => {
      setProjects(remaining); setArchivedProjects((items) => items.filter((project) => project.id !== currentProject.id)); setCurrentProject(null); changeTasks([]); setPhases([]); setTags([]); setSelectedTask(null); setShowDeleteProject(false);
      if (remaining[0]) await loadProject(remaining[0].id);
    }, true);
    flash("Project deleted");
  }
  async function toggleCurrentProjectArchive() {
    if (!currentProject) return;
    const restoring = Boolean(currentProject.archivedAt);
    // Only the mutation can fail the confirmation; once it succeeds the new state is committed.
    const { project } = restoring ? await api.restoreProject(currentProject.id) : await api.archiveProject(currentProject.id);
    const updated = { ...currentProject, ...project };
    setCurrentProject((current) => current?.id === project.id ? { ...current, ...project } : current);
    setProjects((items) => restoring ? [...items.filter((item) => item.id !== project.id), updated] : items.filter((item) => item.id !== project.id));
    setArchivedProjects((items) => restoring ? items.filter((item) => item.id !== project.id) : [updated, ...items.filter((item) => item.id !== project.id)]);
    setShowArchived(!restoring); setShowArchiveProject(false);
    flash(restoring ? "Project restored" : "Project archived");
    // Server order and counts are reconciled separately; a failed refresh keeps the locally committed lists.
    Promise.all([api.projects(), api.projects("archived")])
      .then(([{ projects: active }, { projects: archived }]) => { setProjects(active); setArchivedProjects(archived); })
      .catch(() => flash("Could not refresh project lists"));
  }
  async function reorderProjects(projectIds: string[]) {
    const previous = projects;
    const byId = new Map(projects.map((project) => [project.id, project]));
    setProjects(projectIds.map((id) => byId.get(id)).filter((project): project is Project => Boolean(project)));
    try { await api.reorderProjects(projectIds); } catch { setProjects(previous); flash("Could not save project order"); }
  }

  if (accountLink) return <AccountLinkPage key={accountLink} token={accountLink} onDone={closeAccountLink} onSignedIn={finishAccountLink} />;
  if (loading) return <div className={`loading-screen ${styles.root}`}><span className="loading-mark" />Loading your workspace…</div>;
  if (!user) return <Login onLogin={login} />;

  const members = currentProject?.members ?? allUsers.filter((candidate) => candidate.id === user.id);
  return (
    <div className={`app-shell ${styles.root}`}>
      <Sidebar projects={projects} archivedProjects={archivedProjects} showArchived={showArchived} onToggleArchived={() => setShowArchived((shown) => !shown)} currentId={showSettings || showInbox ? null : currentProject?.id ?? null} user={user} unreadCount={notifications.filter((item) => !item.readAt).length} inboxCount={inboxItems?.length ?? 0} inboxActive={showInbox && !showSettings} onInbox={openInbox} settingsActive={showSettings} dashboardActive={!showSettings && !showInbox && !currentProject} onSearch={() => setShowSearch(true)} onNotifications={() => setShowNotifications((shown) => !shown)} onSettings={openSettings} onSelect={selectProject} onCreate={startProject} onLogout={() => setShowLogoutConfirm(true)} onReorder={(projectIds) => reorderProjects(projectIds).catch(() => undefined)} onHome={openHome} />
      {showMobileNav && <button className="mobile-nav-scrim" type="button" tabIndex={-1} aria-hidden="true" onClick={closeMobileNav} />}
      <Sidebar className="mobile-sidebar" drawer={{ open: showMobileNav, onClose: closeMobileNav }} onNavigate={() => setShowMobileNav(false)} projects={projects} archivedProjects={archivedProjects} showArchived={showArchived} onToggleArchived={() => setShowArchived((shown) => !shown)} currentId={showSettings || showInbox ? null : currentProject?.id ?? null} user={user} unreadCount={notifications.filter((item) => !item.readAt).length} inboxCount={inboxItems?.length ?? 0} inboxActive={showInbox && !showSettings} onInbox={openInbox} settingsActive={showSettings} dashboardActive={!showSettings && !showInbox && !currentProject} onSearch={() => setShowSearch(true)} onNotifications={() => setShowNotifications((shown) => !shown)} onSettings={openSettings} onSelect={selectProject} onCreate={startProject} onLogout={() => setShowLogoutConfirm(true)} onReorder={(projectIds) => reorderProjects(projectIds).catch(() => undefined)} onHome={openHome} />
      <main className="workspace" ref={workspace}>
        <header className="mobile-topbar">
          <button type="button" ref={mobileMenuButton} className="mobile-topbar-menu" aria-label="Open navigation menu" aria-expanded={showMobileNav} onClick={() => setShowMobileNav(true)}><Menu /></button>
          <strong>TaskForge</strong>
          <div>
            <button type="button" className="mobile-topbar-icon" aria-label="Search" onClick={() => setShowSearch(true)}><Search /></button>
            <button type="button" className={`mobile-topbar-icon${showInbox && !showSettings ? " active" : ""}`} aria-current={showInbox && !showSettings ? "page" : undefined} aria-label={`Needs you${inboxItems?.length ? `, ${inboxItems.length} waiting` : ""}`} onClick={openInbox}><Inbox />{Boolean(inboxItems?.length) && <i>{inboxItems!.length > 99 ? "99+" : inboxItems!.length}</i>}</button>
            <button type="button" className="mobile-topbar-icon" aria-label="Notifications" onClick={() => setShowNotifications(true)}><Bell />{notifications.some((item) => !item.readAt) && <i>{notifications.filter((item) => !item.readAt).length}</i>}</button>
          </div>
        </header>
        <WorkControl key={currentProject?.id ?? "workspace"} project={currentProject} user={user} />
        {showSettings ? <SettingsPage key={settingsVisit} user={user} users={allUsers} defaultView={localStorage.getItem("taskforge_default_view") === "list" ? "list" : "board"} textSize={textSize} onUserUpdated={(updated) => { setUser(updated); setAllUsers((items) => items.map((item) => item.id === updated.id ? updated : item)); }} onAgentCreated={(created) => setAllUsers((items) => [...items, created])} onAgentUpdated={(updated) => { setAllUsers((items) => items.map((item) => item.id === updated.id ? updated : item)); changeTasks((items) => items.map((task) => task.assigneeId === updated.id ? { ...task, assignee: updated } : task)); }} onUsersChanged={refreshUsers} onAgentDeleted={(id) => setAllUsers((items) => items.filter((item) => item.id !== id))} onDefaultViewChange={changeDefaultView} onTextSizeChange={changeTextSize} /> : showInbox ? <InboxPage items={inboxItems} loadFailed={inboxFailed} onRefresh={() => { void refreshInbox(); }} onResolved={(id) => { setInboxItems((items) => items?.filter((item) => item.id !== id) ?? null); void refreshInbox(); }} onPhaseStarted={(projectId) => { flash("Phase started"); if (currentProject?.id === projectId) loadProject(projectId).catch(() => undefined); }} /> : currentProject ? <>
          <header className="project-header">
            <div className="breadcrumbs"><span>{currentProject.archivedAt ? "Archived projects" : "Projects"}</span><span>/</span><strong>{currentProject.name}</strong>{currentProject.archivedAt && <span className="project-archived-badge" title={`Archived ${new Date(currentProject.archivedAt).toLocaleDateString()}`}><Archive /> Archived</span>}</div>
            <div className="project-title-row">
              <div><span className="project-logo" style={{ background: currentProject.color }}>{currentProject.key.slice(0, 1)}</span><div><h1>{currentProject.name}</h1><p>{currentProject.description}</p>{currentProject.managementPolicy && !currentProject.archivedAt && <ManagementBadge key={currentProject.id} policy={currentProject.managementPolicy} status={managementStatus} members={members} />}</div></div>
              <div className="header-actions">
                <ProjectHeaderActions
                  members={members}
                  canManageProject={user.role === "ADMIN" || currentProject.ownerId === user.id}
                  onOpenMembers={openMembers}
                  onCopyLink={() => { copyProjectLink().catch(() => flash("Could not copy link")); }}
                  onEdit={() => setShowEditProject(true)}
                  onDelete={() => setShowDeleteProject(true)}
                  onCreateTask={() => setNewTaskStatus(currentProject.defaultStatus)}
                />
              </div>
            </div>
            <div className="project-tabs"><button className={view === "dashboard" ? "active" : ""} onClick={() => setView("dashboard")}><BarChart3 /> Dashboard</button><button className={view === "board" ? "active" : ""} onClick={() => changeDefaultView("board")}><Kanban /> Board</button><button className={view === "list" ? "active" : ""} onClick={() => changeDefaultView("list")}><LayoutList /> List</button><button className={view === "phases" ? "active" : ""} onClick={() => setView("phases")}><Flag /> Phases</button><button className={view === "automations" ? "active" : ""} onClick={() => setView("automations")}><Zap /> Automations</button>{currentProject.repoUrl?.trim() && <a href={currentProject.repoUrl} target="_blank" rel="noreferrer"><Link2 /> Repository</a>}</div>
          </header>
          {view !== "dashboard" && view !== "phases" && view !== "automations" && <section className="content-toolbar">
            <div className="search-field"><Search /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search tasks…" />{query && <button onClick={() => setQuery("")}><X /></button>}</div>
            <button
              type="button"
              className={`mobile-filter-toggle${showMobileFilters ? " open" : ""}`}
              onClick={() => setShowMobileFilters((open) => !open)}
            >
              <Filter />
              Filters
              {activeFilterCount > 0 && <i>{activeFilterCount}</i>}
            </button>
            <div className="toolbar-spacer" />
            <div className={`toolbar-filters${showMobileFilters ? " open" : ""}`}>
              <MultiFilterDropdown
                label="Status"
                allLabel="All statuses"
                options={currentProject.availableStatuses.map((status) => ({ value: status, label: statusMeta[status].label }))}
                value={statusFilter}
                onChange={(next) => setStatusFilter(next as TaskStatus[])}
              />
              <MultiFilterDropdown
                label="Assignee"
                allLabel="All assignees"
                icon={<Filter />}
                options={assignableUsers(members).map((member) => ({ value: member.id, label: userLabel(member) }))}
                value={assigneeFilter}
                onChange={setAssigneeFilter}
              />
              <MultiFilterDropdown
                label="Priority"
                allLabel="All priorities"
                options={(Object.keys(priorityMeta) as TaskPriority[]).map((priority) => ({ value: priority, label: priorityMeta[priority].label }))}
                value={priorityFilter}
                onChange={(next) => setPriorityFilter(next as TaskPriority[])}
              />
              <MultiFilterDropdown
                label="Tags"
                allLabel="All tags"
                icon={<TagIcon />}
                options={tags.map((tag) => ({ value: tag.id, label: tag.name }))}
                value={tagFilter}
                onChange={setTagFilter}
              />
              <div className="estimate-filter" title="Estimated points range">
                <span>Points</span>
                <input type="number" min="0" max="100" value={estimateMin} onChange={(e) => setEstimateMin(e.target.value)} placeholder="Min" aria-label="Minimum estimated points" />
                <i>–</i>
                <input type="number" min="0" max="100" value={estimateMax} onChange={(e) => setEstimateMax(e.target.value)} placeholder="Max" aria-label="Maximum estimated points" />
                <label className="estimate-unestimated" title="Include tasks with no estimate">
                  <input type="checkbox" checked={includeUnestimated} onChange={(e) => setIncludeUnestimated(e.target.checked)} />
                  None
                </label>
              </div>
              {(statusFilter.length || assigneeFilter.length || priorityFilter.length || tagFilter.length || estimateMin || estimateMax || includeUnestimated) && <button className="clear-filters" onClick={() => { setStatusFilter([]); setAssigneeFilter([]); setPriorityFilter([]); setTagFilter([]); setEstimateMin(""); setEstimateMax(""); setIncludeUnestimated(false); }}>Clear</button>}
            </div>
            <span className="task-total">{view === "board" ? boardTasks.length : visibleTasks.length} {view === "board" ? boardTasks.length === 1 ? "task" : "tasks" : visibleTasks.length === 1 ? "task" : "tasks"}</span>
          </section>}
          {view === "automations" && <AutomationsPage key={currentProject?.id} project={currentProject} users={assignableUsers(allUsers).map((item) => ({ ...item, name: userLabel(item) }))} phases={phases} />}
          {view === "dashboard" && <ProjectDashboardPage project={currentProject} canManage={user.role === "ADMIN" || currentProject.ownerId === user.id} />}
          <section className={`content-area${view === "automations" ? " automations-hidden" : ""}${view === "dashboard" ? " dashboard-hidden" : ""}`}>
            {view === "phases" ? <PhasesPage project={currentProject} phases={phases} canStart={user.role === "ADMIN" || currentProject.ownerId === user.id} onChange={({ phases: updated, deletedPhaseId, taskAction, targetPhaseId }) => {
              liveTasks.discard();
              setPhases(updated);
              setBoardPhaseId((selectedId) => updated.some((phase) => phase.id === selectedId) ? selectedId : resolveBoardPhase(updated)?.id ?? null);
              if (!deletedPhaseId) return;
              if (taskAction === "delete") changeTasks((items) => items.filter((task) => task.phaseId !== deletedPhaseId));
              else if (taskAction === "move" && targetPhaseId) changeTasks((items) => items.map((task) => task.phaseId === deletedPhaseId ? { ...task, phaseId: targetPhaseId, phase: updated.find((phase) => phase.id === targetPhaseId) ?? task.phase } : task));
            }} /> : view === "board" ? (
              <BoardPage
                project={currentProject}
                phases={phases}
                selectedPhase={selectedBoardPhase ?? null}
                tasks={boardTasks}
                hasTasksInSelectedPhase={selectedPhaseHasTasks}
                currentUser={user}
                onPhaseChange={setBoardPhaseId}
                onOpen={openTask}
                onCreate={setNewTaskStatus}
                onMove={(id, status) => { void liveTasks.during(() => moveTask(id, status)); }}
                onManagePhases={() => setView("phases")}
                onMergePhase={() => { void mergeActivePhase(); }}
              />
            ) : <ListPage tasks={visibleTasks} phases={phases} project={currentProject} onOpen={openTask} />}
          </section>
        </> : <DashboardPage currentUser={user} />}
      </main>
      {phaseMergeDraft && currentProject && <PhaseMergeModal {...phaseMergeDraft} targetBranch="main" onClose={() => setPhaseMergeDraft(null)} onAuthorize={async () => { await api.mergePhaseToMain(currentProject.id, activePhase!.id); flash("Phase merge authorized; GitHub compare opened"); setPhaseMergeDraft(null); }} />}
      {(selectedTask || newTaskStatus) && currentProject && <TaskModal key={selectedTask?.id ?? newTaskStatus} task={selectedTask} initialStatus={newTaskStatus ?? selectedTask?.status ?? currentProject.defaultStatus} defaultPhaseId={(view === "board" ? selectedBoardPhase : activePhase)?.id ?? null} project={currentProject} currentUser={user} members={members} phases={phases} availableTags={tags} tasks={tasks} managementHold={managementStatus?.holds.find((item) => item.taskId === selectedTask?.id)?.hold ?? null} covered={showSearch} onManagementChanged={() => { void refreshManagement(); void refreshInbox(); }} onClose={closeTask} onSave={(input) => liveTasks.during(() => saveTask(input))} onDelete={selectedTask ? () => liveTasks.during(deleteSelected) : null} onRouted={(routed) => { changeTasks((items) => items.map((item) => item.id === routed.id ? routed : item)); setSelectedTask(routed); }} onPlanApplied={() => liveTasks.during(refreshTasksAfterPlan)} />}
      {showProjectModal && <ProjectModal projects={projects} sourceProjects={projects.filter((project) => user.role === "ADMIN" || project.ownerId === user.id)} onClose={() => setShowProjectModal(false)} onSave={createProject} />}
      {showEditProject && currentProject && <ProjectModal project={currentProject} onClose={() => setShowEditProject(false)} onEnableWorkflow={enableAgentWorkflow} onToggleArchive={() => { setShowEditProject(false); setShowArchiveProject(true); }} onSave={async ({ name, description, repoUrl, localRepoPath, color, availableStatuses, defaultStatus, agentWorkflow, hiddenEmptyStatuses, mergeTarget, dependencyResolutionStatuses, reviewPolicy, escalationPolicy, managementPolicy }) => updateProject({ name, description, repoUrl, localRepoPath, color, availableStatuses: availableStatuses!, defaultStatus: defaultStatus!, agentWorkflow, hiddenEmptyStatuses, mergeTarget, dependencyResolutionStatuses, reviewPolicy, escalationPolicy, managementPolicy })} />}
      {showArchiveProject && currentProject && <ProjectArchiveModal project={currentProject} onClose={() => setShowArchiveProject(false)} onConfirm={toggleCurrentProjectArchive} />}
      {showDeleteProject && currentProject && <ProjectDeleteModal project={currentProject} onClose={() => setShowDeleteProject(false)} onConfirm={deleteCurrentProject} />}
      {showMembersModal && currentProject && <ProjectMembersModal project={currentProject} users={allUsers} currentUser={user} onClose={() => setShowMembersModal(false)} onChanged={applyProjectMembers} />}
      {showLogoutConfirm && <LogoutConfirmModal user={user} onClose={() => setShowLogoutConfirm(false)} onConfirm={confirmLogout} />}
      {showNotifications && <><button className="notification-scrim" aria-label="Close notifications" onClick={() => setShowNotifications(false)} /><NotificationPanel notifications={notifications} onClose={() => setShowNotifications(false)} onOpen={(notification) => openNotification(notification).catch(() => flash("Could not open notification"))} onReadAll={() => readAllNotifications().catch(() => flash("Could not update notifications"))} /></>}
      {showSearch && <SearchPalette onClose={() => setShowSearch(false)} onOpen={(task) => openSearchResult(task).catch(() => flash("Could not open task"))} />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
