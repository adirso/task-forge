import type { AgentPerformanceData } from "./agent-performance.js";
import type { AccountLink, AlertChannelId, AlertDelivery, AlertItemType, UserRole, AgentArtifactType, AgentBudgetLimits, AgentBudgetScope, AgentUsageReport, AgentUsageTotals, AgentCapabilityProfile } from "@taskforge/contracts";
import type { AccountLinkEntity, UserCredentials, ActivityEntity, AlertChannelEntity, AlertSubscriptionEntity, BackupScheduleEntity, InboxEntryEntity, FinishedPhaseEntity, AgentArtifactEntity, AgentArtifactSummary, AgentBudgetEntity, AgentContextPackEntity, AgentCycleGrantEntity, AgentCycleStateEntity, AgentHandoffEntity, AgentLastActiveEntity, AgentLogEntity, AgentPlanEntity, AgentRunCredentialEntity, AgentRunEntity, AgentRunInterventionEntity, AgentUsageEventEntity, AgentWebhookConfiguration, ApiTokenEntity, AttachmentEntity, AutomationEntity, DeliveryMonitorHealthEntity, NotificationEntity, Page, PageRequest, PhaseEntity, ProjectEntity, ProjectPhaseMetricEntity, ProjectTrackedTimeEntity, ReportingTaskEntity, TaskDispatchEntity, TaskHoldEntity, TaskDependencyEntity, TaskEntity, TaskFindingEntity, TaskGateEntity, TaskStatusCountEntity, TaskTagEntity, TaskUpdateEntity, UserEntity, WebhookDeliveryEntity } from "./models.js";
import type { TaskFilters } from "./services.js";

export interface UserRepository {
  findById(id: string): Promise<UserEntity | null>;
  findByEmail(email: string): Promise<{ user: UserEntity; credentials: UserCredentials } | null>;
  emailInUse(email: string): Promise<boolean>;
  findCredentials(id: string): Promise<UserCredentials | null>;
  createPerson(input: { id: string; name: string; email: string; role: UserRole; passwordHash: string; createdAt: string }): Promise<UserEntity>;
  /** Save the password and end every session that was signed in before it. */
  setPassword(id: string, passwordHash: string): Promise<void>;
  /** Deactivating also ends every session; reactivating does not bring them back. */
  setDeactivated(id: string, deactivatedAt: string | null): Promise<UserEntity>;
  /** Administrators who can sign in, locked until the transaction ends. */
  lockActiveAdministrators(): Promise<string[]>;
  list(): Promise<UserEntity[]>;
  saveProfile(id: string, input: { name: string; email: string }): Promise<UserEntity>;
  updateAvatar(id: string, avatarUrl: string | null): Promise<UserEntity>;
  /** Null clears it. */
  setCooldown(id: string, cooldown: { until: string; reason: string } | null): Promise<void>;
  updateCapabilityProfile(id: string, profile: AgentCapabilityProfile): Promise<UserEntity>;
  getWebhookConfiguration(id: string): Promise<AgentWebhookConfiguration | null>;
  updateWebhookConfiguration(id: string, input: { webhookUrl?: string | null; secretCiphertext?: string; secretVersion?: number }): Promise<UserEntity>;
  createAgent(input: { id: string; name: string; email: string; createdAt: string }): Promise<UserEntity>;
  createIntegration(input: { id: string; name: string; email: string; createdAt: string }): Promise<UserEntity>;
  deleteAgent(id: string): Promise<void>;
  hasAgentHistory(id: string): Promise<boolean>;
}

export interface AccountLinkRepository {
  create(input: AccountLinkEntity & { tokenHash: string }): Promise<void>;
  listPending(now: string): Promise<AccountLink[]>;
  findUsable(tokenHash: string, now: string): Promise<AccountLinkEntity | null>;
  /** Use the link up. Only one caller can succeed. */
  claim(id: string, now: string): Promise<boolean>;
  revoke(id: string, now: string): Promise<AccountLinkEntity | null>;
  revokeInvites(email: string, now: string): Promise<void>;
  revokeForUser(userId: string, now: string): Promise<void>;
  revokeCreatedBy(userId: string, now: string): Promise<void>;
}

export interface ProjectRepository {
  findById(id: string): Promise<ProjectEntity | null>;
  findByKey(key: string): Promise<ProjectEntity | null>;
  listAccessible(actorId: string, isAdmin: boolean, archived?: "active" | "archived" | "all"): Promise<ProjectEntity[]>;
  allocateSortOrder(): Promise<number>;
  reorder(ids: string[]): Promise<void>;
  create(input: ProjectEntity): Promise<ProjectEntity>;
  update(id: string, input: Partial<Pick<ProjectEntity, "name" | "description" | "repoUrl" | "localRepoPath" | "color" | "availableStatuses" | "defaultStatus" | "agentWorkflow" | "hiddenEmptyStatuses" | "mergeTarget" | "dependencyResolutionStatuses" | "reviewPolicy" | "escalationPolicy" | "managementPolicy">>): Promise<ProjectEntity>;
  setArchivedAt(id: string, archivedAt: string | null): Promise<ProjectEntity>;
  delete(id: string): Promise<void>;
}

export interface MembershipRepository {
  isMember(projectId: string, userId: string): Promise<boolean>;
  list(projectId: string): Promise<UserEntity[]>;
  /** Returns false, without changing anything, when the user is already a member. */
  add(projectId: string, userId: string, role: "OWNER" | "MEMBER"): Promise<boolean>;
  remove(projectId: string, userId: string): Promise<void>;
}

export interface PhaseRepository {
  list(projectId: string): Promise<PhaseEntity[]>;
  findById(id: string): Promise<PhaseEntity | null>;
  findActive(projectId: string): Promise<PhaseEntity | null>;
  deactivateOthers(projectId: string, phaseId?: string): Promise<void>;
  create(input: PhaseEntity): Promise<PhaseEntity>;
  update(id: string, input: Partial<Pick<PhaseEntity, "number" | "goal" | "isActive" | "branchName">>): Promise<PhaseEntity>;
  delete(id: string): Promise<void>;
}

export type PhaseDeleteOptions = { taskAction?: "move" | "delete"; targetPhaseId?: string };

export interface TaskRepository {
  findImport(projectId: string, url: string): Promise<{ taskId: string | null; commentId: string | null } | null>;
  linkImport(projectId: string, url: string, taskId: string): Promise<void>;
  claimComment(taskId: string): Promise<boolean>;
  isImported(taskId: string): Promise<boolean>;
  saveComment(taskId: string, commentId: string | null, expected?: string): Promise<void>;
  findById(id: string): Promise<TaskEntity | null>;
  findByProjectNumber(projectId: string, number: number): Promise<TaskEntity | null>;
  listByProject(projectId: string, filters: TaskFilters | undefined, page: PageRequest): Promise<Page<TaskEntity>>;
  listForAssignee(assigneeId: string, status?: string): Promise<TaskEntity[]>;
  listUsedStatuses(projectId: string): Promise<TaskEntity["status"][]>;
  claimNext(projectId: string, claimantId: string, workflow: { sourceStatuses: TaskEntity["status"][]; targetStatus: TaskEntity["status"]; dependencyResolutionStatuses: TaskEntity["status"][] }, options?: { phaseId?: string | null; priority?: string; taskId?: string }): Promise<(TaskEntity & { previousStatus?: TaskEntity["status"] }) | null>;
  allocateNumber(projectId: string, status: TaskEntity["status"]): Promise<{ number: number; position: number }>;
  unassignForProjectMember(projectId: string, userId: string): Promise<void>;
  countByPhase(phaseId: string): Promise<number>;
  hasIncompleteByPhase(phaseId: string): Promise<boolean>;
  reassignPhase(fromPhaseId: string, toPhaseId: string): Promise<number>;
  deleteByPhase(phaseId: string): Promise<number>;
  create(input: TaskEntity): Promise<TaskEntity>;
  update(id: string, input: Partial<TaskEntity>): Promise<TaskEntity>;
  /** How many times the task has entered a status, including now. */
  countStatusEntries(taskId: string, status: TaskEntity["status"]): Promise<number>;
  activeAssignmentCounts(agentIds: string[]): Promise<Map<string, number>>;
  assignIfCapacity(taskId: string, agentId: string, maxConcurrency: number): Promise<"ASSIGNED" | "ALREADY_ASSIGNED" | "TASK_TAKEN" | "AT_CAPACITY">;
  delete(id: string): Promise<void>;
}

export interface ManagedTaskEntity { task: TaskEntity; runs: (AgentRunEntity & { kind: Exclude<AgentRunEntity["kind"], "PLAN"> })[]; runLimit: number; dispatch: TaskDispatchEntity | null; hold: TaskHoldEntity | null }

export interface ManagementRepository {
  /** Lock the task and its project until the transaction ends. Must be the first statement, so later reads are current. */
  lockTask(taskId: string): Promise<void>;
  recordSeen(projectId: string, seenAt: string): Promise<void>;
  findSeen(projectId: string): Promise<string | null>;
  /** Open holds on a phase's unfinished tasks, oldest first. */
  listOpenHolds(phaseId: string): Promise<TaskHoldEntity[]>;
  /** Unfinished tasks of a phase with their runs, newest first, in the order they should be started. */
  listUnfinished(phaseId: string): Promise<ManagedTaskEntity[]>;
  /** Record a hand-over. It settles any hold the task had. */
  saveDispatch(input: TaskDispatchEntity): Promise<void>;
  findHold(taskId: string): Promise<TaskHoldEntity | null>;
  saveHold(input: TaskHoldEntity): Promise<void>;
  stopHold(taskId: string, stoppedAt: string): Promise<void>;
  clearHold(taskId: string): Promise<void>;
  /** Let the manager hand the task over again. */
  releaseHold(taskId: string, releasedAt: string): Promise<void>;
  /** Tasks each agent is running or was handed, in every project. */
  busyTaskCounts(agentIds: string[]): Promise<Map<string, number>>;
}

export interface TaskTagRepository {
  listForTask(taskId: string): Promise<TaskTagEntity[]>;
  listForProject(projectId: string): Promise<Array<TaskTagEntity & { taskCount: number }>>;
  replaceForTask(taskId: string, projectId: string, names: string[], createdAt: string): Promise<void>;
}

export interface TaskDependencyRepository {
  listForTask(taskId: string): Promise<TaskDependencyEntity[]>;
  replaceForTask(taskId: string, dependencyIds: string[], createdAt: string): Promise<void>;
}

export interface TaskUpdateRepository {
  listForTask(taskId: string, page: PageRequest): Promise<Page<TaskUpdateEntity>>;
  create(input: TaskUpdateEntity): Promise<TaskUpdateEntity>;
}

export interface AgentLogRepository {
  listForTask(taskId: string, page: PageRequest): Promise<Page<AgentLogEntity>>;
  append(input: AgentLogEntity): Promise<AgentLogEntity | null>;
  purgeForTask(taskId: string, keep: number): Promise<number>;
}

export interface AttachmentRepository {
  listForTask(taskId: string): Promise<AttachmentEntity[]>;
  findById(id: string): Promise<AttachmentEntity | null>;
  create(input: AttachmentEntity): Promise<AttachmentEntity>;
  delete(id: string): Promise<void>;
}

export interface AutomationRepository { listForProject(projectId: string): Promise<AutomationEntity[]>; findById(id: string): Promise<AutomationEntity | null>; create(input: AutomationEntity): Promise<AutomationEntity>; update(id: string, input: Partial<AutomationEntity>): Promise<AutomationEntity>; delete(id: string): Promise<void>; }

export interface NotificationRepository {
  notify(input: { userId: string; projectId?: string | null; taskId?: string | null; type: string; title: string; message: string }): Promise<void>;
  listForUser(userId: string, page: PageRequest): Promise<Page<NotificationEntity> & { unreadCount: number }>;
  markRead(userId: string, id: string): Promise<NotificationEntity>;
  markAllRead(userId: string): Promise<number>;
}

export interface ApiTokenRepository {
  create(input: { id: string; userId: string; name: string; prefix: string; hash: string; ciphertext: string; permissions: string[] | null; expiresAt: string | null; createdAt: string }): Promise<void>;
  listForUser(userId: string): Promise<ApiTokenEntity[]>;
  findById(id: string): Promise<(ApiTokenEntity & { userId: string; ciphertext: string | null }) | null>;
  revoke(id: string): Promise<void>;
  revokeAllForUser(userId: string, now: string): Promise<void>;
  findRunCredential(runId: string): Promise<AgentRunCredentialEntity | null>;
  saveRunCredential(input: AgentRunCredentialEntity): Promise<AgentRunCredentialEntity>;
  revokeRunCredential(runId: string, revokedAt: string): Promise<void>;
}

export interface SearchRepository {
  searchAccessible(input: { actorId: string; isAdmin: boolean; query: string; page: PageRequest }): Promise<Page<TaskEntity>>;
}

export interface ActivityRepository {
  record(input: { projectId: string; taskId?: string | null; actorId: string; action: string; metadata?: unknown }): Promise<void>;
  list(filters: { projectId?: string; taskId?: string; actorId?: string; page: PageRequest }): Promise<Page<ActivityEntity>>;
  exists(taskId: string, action: string): Promise<boolean>;
}

export interface WebhookDeliveryRepository {
  create(input: WebhookDeliveryEntity): Promise<WebhookDeliveryEntity>;
  findById(id: string): Promise<WebhookDeliveryEntity | null>;
  list(filters: { agentId?: string; status?: WebhookDeliveryEntity["status"]; limit: number }): Promise<WebhookDeliveryEntity[]>;
  listDue(now: string, limit: number): Promise<string[]>;
  claim(id: string, now: string, lockedUntil: string): Promise<boolean>;
  markDelivered(id: string, deliveredAt: string, httpStatus: number): Promise<void>;
  markRetry(id: string, nextAttemptAt: string, lastError: string, httpStatus: number | null, updatedAt: string): Promise<void>;
  markFailed(id: string, failedAt: string, lastError: string, httpStatus: number | null): Promise<void>;
  retry(id: string, nextAttemptAt: string): Promise<boolean>;
  metrics(): Promise<Record<WebhookDeliveryEntity["status"], number>>;
  purgeDelivered(before: string, limit: number): Promise<number>;
}
export interface AgentRunRepository {
  create(input: AgentRunEntity): Promise<AgentRunEntity>;
  findById(id: string): Promise<AgentRunEntity | null>;
  listForTask(taskId: string): Promise<AgentRunEntity[]>;
  countForTask(taskId: string): Promise<number>;
  cycleState(taskId: string): Promise<AgentCycleStateEntity>;
  findCycleGrant(requestId: string): Promise<AgentCycleGrantEntity | null>;
  grantCycle(input: AgentCycleGrantEntity): Promise<{ grant: AgentCycleGrantEntity; created: boolean }>;
  expire(now: string): Promise<number>;
  claim(id: string, owner: string, now: string, leaseExpiresAt: string): Promise<boolean>;
  heartbeat(id: string, owner: string, controlVersion: number, now: string, leaseExpiresAt: string): Promise<boolean>;
  complete(id: string, owner: string, controlVersion: number, status: "SUCCEEDED" | "FAILED" | "CANCELLED", now: string, error?: string | null): Promise<boolean>;
  cancel(id: string, now: string, error?: string | null): Promise<boolean>;
  recordModel(id: string, owner: string, controlVersion: number, input: Pick<AgentRunEntity, "model" | "escalationStatus" | "escalationReason">, now: string): Promise<boolean>;
  findIntervention(requestId: string): Promise<AgentRunInterventionEntity | null>;
  /** Active runs waiting for a provider limit or an automatic repair, the earliest first. */
  listWaiting(): Promise<AgentRunEntity[]>;
  /** Ends any wait, unless the update starts one. */
  applyIntervention(id: string, expectedVersion: number, update: Partial<Pick<AgentRunEntity, "timeoutAt" | "status" | "controlState" | "assignedAgentId" | "inputRequest" | "inputResponse" | "inputRequestedAt" | "inputAnsweredAt" | "takeoverById" | "maxAttempts" | "lastError" | "completedAt" | "retryAt" | "retryReason" | "retryCount" | "movedFromAgentId">>, now: string): Promise<boolean>;
  recordIntervention(input: AgentRunInterventionEntity): Promise<void>;
}
export interface AgentContextPackRepository {
  findCurrent(runId: string): Promise<AgentContextPackEntity | null>;
  listForRun(runId: string): Promise<AgentContextPackEntity[]>;
  nextVersion(runId: string): Promise<number>;
  create(input: AgentContextPackEntity): Promise<AgentContextPackEntity>;
}
export interface AgentPerformanceRepository {
  load(projectId: string): Promise<Omit<AgentPerformanceData, "workflow">>;
}
export interface AgentUsageRepository {
  append(input: AgentUsageEventEntity): Promise<{ event: AgentUsageEventEntity; created: boolean }>;
  report(filters: { projectId?: string; phaseId?: string; taskId?: string; runId?: string; provider?: string; model?: string }): Promise<AgentUsageReport>;
  totals(filters: { projectId?: string; phaseId?: string; taskId?: string; runId?: string }): Promise<AgentUsageTotals>;
}
export interface AgentBudgetRepository {
  list(projectId: string): Promise<AgentBudgetEntity[]>;
  listApplicable(projectId: string, phaseId: string | null, taskId: string): Promise<AgentBudgetEntity[]>;
  save(input: AgentBudgetEntity): Promise<AgentBudgetEntity>;
  delete(projectId: string, scope: AgentBudgetScope, scopeId: string): Promise<boolean>;
}
export interface AgentArtifactRepository {
  lockRun(runId: string): Promise<void>;
  countForRun(runId: string): Promise<number>;
  findDuplicate(runId: string, type: AgentArtifactType, headSha: string, contentHash: string): Promise<AgentArtifactEntity | null>;
  findById(id: string): Promise<AgentArtifactEntity | null>;
  listForRun(runId: string): Promise<AgentArtifactSummary[]>;
  listForTask(taskId: string, headSha?: string): Promise<AgentArtifactSummary[]>;
  create(input: AgentArtifactEntity): Promise<AgentArtifactEntity>;
}
export interface AgentHandoffRepository { latestPublished(taskId: string): Promise<AgentHandoffEntity | null>; findByRun(runId: string): Promise<AgentHandoffEntity | null>; findPublishedByTaskHead(taskId: string, headSha: string): Promise<AgentHandoffEntity | null>; save(input: AgentHandoffEntity): Promise<AgentHandoffEntity>; }
export interface AgentPlanRepository {
  lockTask(taskId: string): Promise<void>;
  listForTask(taskId: string): Promise<AgentPlanEntity[]>;
  findById(id: string): Promise<AgentPlanEntity | null>;
  findByIdempotency(sourceRunId: string, key: string): Promise<AgentPlanEntity | null>;
  nextVersion(taskId: string): Promise<number>;
  create(input: AgentPlanEntity): Promise<AgentPlanEntity>;
  decide(id: string, expectedStatus: AgentPlanEntity["status"], input: Pick<AgentPlanEntity, "status" | "createdTaskIds" | "reviewedById" | "reviewComment" | "reviewedAt">): Promise<boolean>;
}
export interface DeliveryMonitorRepository { health(now: string, pollIntervalMs: number): Promise<DeliveryMonitorHealthEntity>; taskCheckpoint(taskId: string): Promise<Record<string, unknown> | null>; }
export interface TaskGateRepository {
  acquire(target: string, holder: string, now: string, expires: string): Promise<boolean>;
  release(target: string, holder: string): Promise<void>;
  findByTask(taskId: string): Promise<TaskGateEntity | null>;
  save(input: TaskGateEntity): Promise<TaskGateEntity>;
  invalidateApprovals(taskId: string): Promise<void>;
  approve(taskId: string, headSha: string, actorId: string, policy: { requiredReviewerCount: number; excludedReviewerId: string | null; named?: string[]; allowedReviewerIds: string[] }, now: string): Promise<TaskGateEntity | null>;
  merge(taskId: string, headSha: string, actorId: string, now: string): Promise<TaskGateEntity | null>;
  /** Clears an authorization GitHub has not confirmed as merged. Returns the head it covered, or null when there was none. */
  revokeMergeAuthorization(taskId: string, now: string): Promise<string | null>;
}
export interface TaskFindingRepository {
  listForTask(taskId: string): Promise<TaskFindingEntity[]>;
  findById(id: string): Promise<TaskFindingEntity | null>;
  create(input: TaskFindingEntity): Promise<TaskFindingEntity>;
  dispose(id: string, disposition: TaskFindingEntity["disposition"], actorId: string, reason: string | null, decisionOwnerId: string | null, dueAt: string | null, updatedAt: string): Promise<TaskFindingEntity | null>;
  /** Accepts a finding only while it is still waiting for its fix to be verified. */
  acceptFix(id: string, actorId: string, reason: string, updatedAt: string): Promise<TaskFindingEntity | null>;
}

export interface InboxRepository {
  /** Every unresolved human decision in the given projects, regardless of who may act on it. */
  listWaiting(projectIds: string[]): Promise<InboxEntryEntity[]>;
  /** Active phases with at least one task and no unfinished ones, with their summary. */
  listFinishedPhases(projectIds: string[]): Promise<FinishedPhaseEntity[]>;
}

export interface AlertRepository {
  findChannel(channel: AlertChannelId): Promise<AlertChannelEntity | null>;
  saveChannel(input: AlertChannelEntity): Promise<void>;
  /** Also disconnects everyone from it. */
  deleteChannel(channel: AlertChannelId): Promise<void>;
  findSubscription(userId: string, channel: AlertChannelId): Promise<AlertSubscriptionEntity | null>;
  findSubscriptionByLinkCode(channel: AlertChannelId, codeHash: string, now: string): Promise<AlertSubscriptionEntity | null>;
  consumeLink(input: AlertSubscriptionEntity, codeHash: string): Promise<boolean>;
  saveSubscription(input: AlertSubscriptionEntity): Promise<void>;
  /** People who are connected and have alerts on. */
  listActiveSubscriptions(channel: AlertChannelId): Promise<Array<AlertSubscriptionEntity & { userName: string; userRole: UserRole }>>;
  /** Items that already have an alert, or were already waiting when alerts were turned on. */
  listOpenItems(userId: string, channel: AlertChannelId): Promise<string[]>;
  /** Record an item once; another server recording the same item is ignored. `alert: false` only marks it as known. */
  openItem(input: { id: string; userId: string; channel: AlertChannelId; itemId: string; itemType: AlertItemType; taskId: string | null; phaseId: string | null; alert: boolean; now: string }): Promise<void>;
  /** Forget waiting items and cancel their unsent alerts. All of the person's items unless `itemIds` is given. */
  closeItems(userId: string, channel: AlertChannelId, now: string, itemIds?: string[]): Promise<void>;
  listDue(userId: string, channel: AlertChannelId, now: string): Promise<Array<{ id: string; itemId: string }>>;
  /** Take a due alert so no other server sends it. Returns the attempt number, or null if it was taken. */
  claim(id: string, now: string, lockedUntil: string): Promise<number | null>;
  /** `messageKey` identifies the sent message, so a reply to it can be matched. */
  markDelivered(id: string, now: string, messageKey: string | null): Promise<void>;
  findByMessage(messageKey: string): Promise<{ userId: string; itemId: string; itemType: AlertItemType } | null>;
  /** Whether anyone who can sign in is connected to this chat. */
  isConnected(channel: AlertChannelId, destination: string): Promise<boolean>;
  /** Become, or stay, the only server reading this channel. False while another server is. */
  holdReader(channel: AlertChannelId, holder: string, now: string, expiresAt: string): Promise<boolean>;
  releaseReader(channel: AlertChannelId, holder: string): Promise<void>;
  saveReaderError(channel: AlertChannelId, holder: string, error: string | null): Promise<void>;
  findReaderError(channel: AlertChannelId): Promise<string | null>;
  markFailedAttempt(id: string, input: { error: string; nextAttemptAt: string | null; now: string }): Promise<void>;
  findLastError(userId: string, channel: AlertChannelId): Promise<string | null>;
  listDeliveries(limit: number): Promise<AlertDelivery[]>;
}

export interface BackupScheduleRepository {
  find(): Promise<BackupScheduleEntity | null>;
  /** Take the due backup so no other server makes it. False if it is not due or was taken. */
  claim(owner: string, now: string, lockedUntil: string, fileName: string): Promise<boolean>;
  /** These three return false when the owner no longer holds the claim. */
  renew(owner: string, lockedUntil: string): Promise<boolean>;
  succeed(owner: string, input: { startedAt: string; folder: string; fileName: string; fileSize: number; nextRunAt: string }): Promise<boolean>;
  fail(owner: string, input: { error: string; now: string; nextRunAt: string }): Promise<boolean>;
  /** Files the schedule created in this folder, newest first. */
  listFiles(folder: string): Promise<string[]>;
  forgetFile(fileName: string): Promise<void>;
}

export interface ReportingRepository {
  countTasksByProject(projectIds: string[]): Promise<TaskStatusCountEntity[]>;
  countNonDonePhasesByProject(projectIds: string[]): Promise<ProjectPhaseMetricEntity[]>;
  trackedTimeByProject(projectIds: string[], now: string): Promise<ProjectTrackedTimeEntity[]>;
  listMyOpenTasks(assigneeId: string, limit: number): Promise<ReportingTaskEntity[]>;
  listStuckTasks(projectIds: string[], updatedBefore: string, limit: number): Promise<ReportingTaskEntity[]>;
  listAgentInProgressTasks(agentIds: string[]): Promise<ReportingTaskEntity[]>;
  listAgentLastActive(agentIds: string[]): Promise<AgentLastActiveEntity[]>;
}

export interface RepositorySet {
  users: UserRepository;
  projects: ProjectRepository;
  memberships: MembershipRepository;
  phases: PhaseRepository;
  tasks: TaskRepository;
  management: ManagementRepository;
  tags: TaskTagRepository;
  dependencies: TaskDependencyRepository;
  updates: TaskUpdateRepository;
  agentLogs: AgentLogRepository;
  attachments: AttachmentRepository;
  automations: AutomationRepository;
  notifications: NotificationRepository;
  inbox: InboxRepository;
  alerts: AlertRepository;
  backupSchedule: BackupScheduleRepository;
  accountLinks: AccountLinkRepository;
  activity: ActivityRepository;
  webhookDeliveries: WebhookDeliveryRepository;
  reporting: ReportingRepository;
  tokens: ApiTokenRepository;
  search: SearchRepository;
  runs: AgentRunRepository;
  lessons: {
    decisions(project: string): Promise<Array<{ id: string; decision: import("@taskforge/contracts").LessonDecision; at: string }>>;
    signals(project: string): Promise<Array<{ task: string; summary: string; at: string }>>;
    usage(project: string): Promise<Array<{ run: string; task: string; at: string; ids: string[] }>>;
    decide(project: string, id: string, decision: import("@taskforge/contracts").LessonDecision, actor: string, at: string): Promise<void>;
  };
  contextPacks: AgentContextPackRepository;
  gates: TaskGateRepository;
  findings: TaskFindingRepository;
  handoffs: AgentHandoffRepository;
  plans: AgentPlanRepository;
  deliveryMonitor: DeliveryMonitorRepository;
  agentUsage: AgentUsageRepository;
  agentPerformance: AgentPerformanceRepository;
  agentBudgets: AgentBudgetRepository;
  artifacts: AgentArtifactRepository;
}

export interface UnitOfWork {
  run<T>(work: (repositories: RepositorySet) => Promise<T>, onError?: (error: unknown) => Promise<void> | void): Promise<T>;
}
