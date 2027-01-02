import type { GateRepair, RepairKind, AccountLinkKind, AgentArtifactMetadata, AgentArtifactType, AgentBudget, AgentCapabilityProfile, AgentContextPack, AgentPlanItem, AgentPlanStatus, AgentRunControlState, AgentRunEscalationStatus, AgentRunInterventionAction, AgentUsageEventInput, AgentWorkflow, DependencyResolutionStatus, ManagementHold, ManagementRole, RunLimitRequest, ProjectEscalationPolicy, ProjectManagementPolicy, ProjectMergeTarget, ProjectReviewPolicy, PullRequestState, TaskPriority, TaskStatus, TaskType, UserKind, UserRole, WebhookDeliveryStatus, WebhookEventType, AlertChannelId, InboxPhaseItem, InboxTaskItem } from "@taskforge/contracts";

export interface UserEntity {
  id: string;
  email: string | null;
  name: string;
  kind: UserKind;
  role: UserRole;
  avatarUrl: string | null;
  webhookUrl?: string | null;
  webhookSecretConfigured?: boolean;
  capabilityProfile?: AgentCapabilityProfile | null;
  capabilityProfileError?: string | null;
  deactivatedAt?: string | null;
  /** The agent's provider reported a usage or rate limit that lasts until then. */
  cooldownUntil?: string | null;
  cooldownReason?: string | null;
  createdAt: string;
}

/** Kept apart from UserEntity, which is returned to clients. */
export interface UserCredentials {
  passwordHash: string | null;
  sessionVersion: number;
}

export interface AccountLinkEntity {
  id: string;
  kind: AccountLinkKind;
  email: string;
  userId: string | null;
  role: UserRole | null;
  createdById: string;
  expiresAt: string;
  createdAt: string;
}

export interface WebhookDeliveryEntity {
  id: string;
  agentId: string;
  taskId: string | null;
  eventType: WebhookEventType;
  payload: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string;
  lockedUntil: string | null;
  lastAttemptAt: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  lastError: string | null;
  httpStatus: number | null;
  createdAt: string;
  updatedAt: string;
  agentName?: string;
  taskNumber?: number | null;
  projectKey?: string | null;
}

export type AgentRunKind = "IMPLEMENTATION" | "REVIEW" | "RE_REVIEW" | "FIX" | "PLAN";
export type AgentRunStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
export interface AgentRunEntity {
  id: string;
  taskId: string;
  projectId: string;
  requestedById: string;
  executedById: string | null;
  kind: AgentRunKind;
  status: AgentRunStatus;
  controlState: AgentRunControlState;
  controlVersion: number;
  assignedAgentId: string | null;
  inputRequest: string | null;
  inputResponse: string | null;
  inputRequestedAt: string | null;
  inputAnsweredAt: string | null;
  takeoverById: string | null;
  attemptCount: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  timeoutAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  contextPackVersion: number;
  contextPackFingerprint: string | null;
  /** Model label the runner was asked to use; null keeps the runner's default. */
  requestedModel?: string | null;
  /** Model label the runner reported it is using. */
  provider?: string | null;
  model?: string | null;
  escalationStatus?: AgentRunEscalationStatus | null;
  escalationReason?: string | null;
  /** Set while a pending run waits for a provider limit or for an automatic repair to start; TaskForge offers the run again at this time. */
  retryAt?: string | null;
  retryReason?: string | null;
  /** Provider limits this run has met. */
  retryCount?: number;
  /** The agent whose provider limit moved this run to the agent it is assigned to now. */
  priorContributors?: { agentId: string; provider: string | null }[];
  movedFromProvider?: string | null;
  movedFromAgentId?: string | null;
  repairKind?: RepairKind | null;
  /** The failed checks or merge conflict this run has to repair. */
  repairReason?: string | null;
}
export interface AgentUsageEventEntity extends AgentUsageEventInput { id: string; runId: string; taskId: string; phaseId: string | null; projectId: string; retry: boolean; forcedCycle: boolean; createdAt: string; }
export type AgentBudgetEntity = AgentBudget;
export interface AgentArtifactEntity {
  id: string; runId: string; taskId: string; projectId: string; headSha: string; type: AgentArtifactType;
  name: string; mediaType: string; size: number; contentHash: string; metadata: AgentArtifactMetadata;
  content: Buffer; createdById: string; createdAt: string;
}
/** Listings leave the payload in the database; recordings can be several megabytes each. */
export type AgentArtifactSummary = Omit<AgentArtifactEntity, "content">;
export type AgentContextPackEntity = AgentContextPack;
export interface AgentRunInterventionEntity {
  requestId: string;
  runId: string;
  actorId: string;
  action: AgentRunInterventionAction;
  payloadHash: string;
  resultVersion: number;
  createdAt: string;
}
export interface AgentPlanEntity {
  id: string;
  taskId: string;
  sourceRunId: string;
  version: number;
  status: AgentPlanStatus;
  summary: string;
  risks: string[];
  expectedFiles?: string[];
  acceptanceEvidence: string[];
  acceptanceCriteria?: string[];
  requiresApproval: boolean;
  items: AgentPlanItem[];
  createdTaskIds: Record<string, string>;
  idempotencyKey: string;
  proposedById: string;
  reviewedById: string | null;
  reviewComment: string | null;
  createdAt: string;
  reviewedAt: string | null;
}
export interface AgentRunCredentialEntity {
  runId: string;
  taskId: string;
  projectId: string;
  userId: string;
  runAttempt: number;
  prefix: string;
  hash: string;
  ciphertext: string;
  permissions: string[];
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AgentCycleStateEntity {
  count: number;
  limit: number;
  limitFailure: boolean;
  failureEventId: string | null;
}
export interface AgentCycleGrantEntity {
  taskId: string;
  priorCount: number;
  newLimit: number;
  additionalRuns: number;
  requestId: string;
  smithyEventId: string;
  actorId: string;
  createdAt: string;
}
export type AgentHandoffStatus = "PENDING" | "PUBLISHED" | "FAILED";
export interface AgentHandoffEntity {
  runId: string; taskId: string; branch: string | null; headSha: string | null;
  branchPublished: boolean; pullRequestUrl: string | null; pullRequestTitle: string | null;
  pullRequestState: PullRequestState | null; status: AgentHandoffStatus; lastError: string | null;
  createdAt: string; updatedAt: string;
}

export interface DeliveryMonitorLeaseEntity { runId: string; ownerId: string; acquiredAt: string; expiresAt: string; }
export interface DeliveryMonitorFailureEntity { runId: string; taskId: string; pullRequestUrl: string; retryCount: number; nextRetryAt: string | null; lastObservedAt: string | null; state: string | null; errorCategory: string | null; }
export interface DeliveryMonitorHealthEntity { status: "healthy" | "stale" | "idle" | "unavailable"; lastSweepAt: string | null; activeLeaseCount: number; processedCount: number; nextRetryAt: string | null; failures: DeliveryMonitorFailureEntity[]; activeLeases: DeliveryMonitorLeaseEntity[]; }

export type GateCheckStatus = "PASS" | "FAIL" | "PENDING";
export interface TaskGateEntity {
  headRecordedAt?: string;
  repair?: GateRepair | null;
  delivery?: import("@taskforge/contracts").TaskGate["delivery"];
  taskId: string;
  headSha: string;
  requiredChecks: string[];
  requiredArtifactTypes: AgentArtifactType[];
  checks: Array<{ name: string; status: GateCheckStatus; headSha: string; detailsUrl?: string | null }>;
  implementationRunId: string | null;
  implementationAgentId: string | null;
  approvals: Array<{ provider?: string | null; reviewerId: string; approvedAt: string }>;
  approvedHeadSha: string | null;
  approvedById: string | null;
  approvedAt: string | null;
  mergedHeadSha: string | null;
  mergedById: string | null;
  mergedAt: string | null;
  updatedAt: string;
}

export type FindingSeverity = "P0" | "P1" | "P2" | "P3";
export type FindingDisposition = "OPEN" | "ACCEPTED" | "FIX_NEEDED" | "DEFERRED" | "REJECTED" | "ESCALATED";
export interface TaskFindingEntity {
  id: string;
  taskId: string;
  runId: string | null;
  authorId: string;
  severity: FindingSeverity;
  title: string;
  body: string;
  filePath: string | null;
  lineNumber: number | null;
  disposition: FindingDisposition;
  dispositionById: string | null;
  dispositionReason: string | null;
  decisionOwnerId: string | null;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentWebhookConfiguration {
  webhookUrl: string | null;
  secretCiphertext: string | null;
  secretVersion: number;
}

export interface ActivityEntity {
  id: string;
  projectId: string;
  projectKey: string;
  taskId: string | null;
  taskNumber: number | null;
  actorId: string;
  actorName: string;
  actorKind: UserKind;
  actorAvatarUrl: string | null;
  action: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ReportingTaskEntity {
  id: string;
  number: number;
  title: string;
  projectId: string;
  projectKey: string;
  projectName: string;
  status: TaskStatus;
  assigneeId: string | null;
  assigneeName: string | null;
  updatedAt: string;
}

export interface InboxEntryEntity extends Omit<InboxTaskItem, "id" | "reason"> {
  /** Run, plan, or task id the entry was derived from. */
  sourceId: string;
  assigneeId: string | null;
}

export interface FinishedPhaseEntity extends Omit<InboxPhaseItem, "id" | "reason"> {
  /** Changes whenever unfinished work enters the phase, so each time it finishes counts as a new event. */
  workVersion: number;
}

export interface AlertChannelEntity {
  channel: AlertChannelId;
  credentialCiphertext: string;
  accountId: string;
  accountName: string;
  publicUrl: string;
  updatedAt: string;
}

export interface AlertSubscriptionEntity {
  userId: string;
  channel: AlertChannelId;
  enabled: boolean;
  /** Where the channel sends to, such as a chat id. Null until the person connects. */
  destination: string | null;
  destinationLabel: string | null;
  linkCodeHash: string | null;
  linkExpiresAt: string | null;
  updatedAt: string;
}

export interface BackupScheduleEntity {
  pendingFileName: string | null;
  nextRunAt: string;
  /** The run that holds the claim. Still set after its server stopped mid-backup. */
  lockedBy: string | null;
  lockedUntil: string | null;
  lastSuccessAt: string | null;
  lastFileName: string | null;
  lastFileSize: number | null;
  lastError: string | null;
  lastFailedAt: string | null;
  /** When the current run of failures began. Null once a backup succeeds. */
  failingSince: string | null;
}

export interface TaskStatusCountEntity {
  projectId: string;
  status: TaskStatus;
  count: number;
}

export interface ProjectTrackedTimeEntity {
  projectId: string;
  seconds: number;
}

export interface ProjectPhaseMetricEntity {
  projectId: string;
  nonDonePhaseCount: number;
}

export interface AgentLastActiveEntity {
  agentId: string;
  lastActiveAt: string | null;
}

export interface AutomationConditionEntity { field: "status" | "priority" | "type" | "assigneeId" | "pullRequestState" | "phaseId" | "branch" | "estimatePoints"; operator: "equals" | "not_equals" | "changed_to" | "changed_from_to" | "is_empty" | "is_not_empty"; value: string | null; fromValue?: string | null; }
export interface AutomationActionEntity { field: AutomationConditionEntity["field"]; valueType: "static" | "actor" | "user" | "service" | "null"; value: string | null; }
export interface AutomationEntity { id: string; projectId: string; name: string; enabled: boolean; trigger: "TASK_CREATED" | "TASK_UPDATED"; actorType: "ANY" | "USER" | "SERVICE"; actorId: string | null; service: string | null; conditions: AutomationConditionEntity[]; actions: AutomationActionEntity[]; createdAt: string; updatedAt: string; }

export interface ProjectEntity {
  id: string;
  key: string;
  name: string;
  description: string;
  repoUrl: string | null;
  localRepoPath: string | null;
  color: string;
  sortOrder: number;
  availableStatuses: TaskStatus[];
  defaultStatus: TaskStatus;
  agentWorkflow: AgentWorkflow | null;
  hiddenEmptyStatuses: TaskStatus[];
  mergeTarget: ProjectMergeTarget;
  dependencyResolutionStatuses: DependencyResolutionStatus[];
  reviewPolicy: ProjectReviewPolicy;
  escalationPolicy?: ProjectEscalationPolicy | null;
  managementPolicy?: ProjectManagementPolicy | null;
  ownerId: string;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  members?: Array<UserEntity & { projectRole: "OWNER" | "MEMBER" }>;
  taskCount?: number;
}

export interface PhaseEntity {
  id: string;
  projectId: string;
  number: number;
  goal: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  branchName?: string | null;
  taskCount?: number;
  nonDoneTaskCount?: number;
  completedTaskCount?: number;
  cancelledTaskCount?: number;
}

export interface TaskEntity {
  id: string;
  projectId: string;
  number: number;
  title: string;
  description: string;
  expectedFiles?: string[];
  fileWarnings?: Array<{ number: number; title: string; paths: string[] }>;
  definitionOfDone: string;
  criteria?: import("@taskforge/contracts").Criterion[];
  status: TaskStatus;
  priority: TaskPriority;
  type: TaskType;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  branch: string | null;
  dueDate: string | null;
  estimatePoints: number | null;
  phaseId: string | null;
  pullRequestUrl: string | null;
  pullRequestTitle: string | null;
  pullRequestState: PullRequestState | null;
  statusDurations?: Partial<Record<TaskStatus, number>>;
  position: number;
  createdAt: string;
  updatedAt: string;
  assignee?: UserEntity | null;
  phase?: PhaseEntity | null;
  tags?: TaskTagEntity[];
  dependencies?: TaskDependencyEntity[];
  blockedReason?: string | null;
  attachments?: AttachmentEntity[];
  updates?: TaskUpdateEntity[];
  updatesPage?: PageInfo;
  projectName?: string;
  projectKey?: string;
  projectColor?: string;
}

export interface TaskDispatchEntity {
  taskId: string;
  status: TaskStatus;
  role: ManagementRole;
  agentId: string;
  dispatchedAt: string;
}

export interface TaskHoldEntity {
  taskId: string;
  id: string;
  kind: ManagementHold["kind"];
  reason: string;
  request: RunLimitRequest | null;
  heldAt: string;
  /** When the owner declined more runs. The task stays on hold. */
  stoppedAt: string | null;
  /** When a person let the manager continue. */
  releasedAt: string | null;
}

export interface TaskDependencyEntity {
  taskId: string;
  dependsOnTaskId: string;
  projectId: string;
  number: number;
  title: string;
  status: TaskStatus;
  projectKey?: string;
  isBlocking?: boolean;
}

export interface TaskTagEntity {
  id: string;
  projectId: string;
  name: string;
  createdAt: string;
}

export interface TaskUpdateEntity {
  id: string;
  taskId: string;
  authorId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  author?: UserEntity;
}

export type AgentLogStream = "stdout" | "stderr" | "system" | "callback";
export type AgentLogCategory = "output" | "progress" | "tool" | "callback" | "lifecycle";
export interface AgentLogEntity {
  id: string;
  taskId: string;
  runId: string | null;
  provider: string;
  stream: AgentLogStream;
  category: AgentLogCategory;
  sequence: number;
  eventId: string | null;
  content: string;
  createdAt: string;
}

export interface AttachmentEntity {
  id: string;
  taskId: string;
  fileName: string;
  mimeType: string;
  size: number;
  storageKey: string;
  uploadedById: string;
  createdAt: string;
  uploadedBy?: UserEntity;
}

export interface ApiTokenEntity {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  revealable: boolean;
  ciphertext?: string | null;
  permissions: string[] | null;
}

export interface NotificationEntity {
  id: string;
  userId: string;
  projectId: string | null;
  taskId: string | null;
  type: string;
  title: string;
  message: string;
  readAt: string | null;
  createdAt: string;
  projectName?: string | null;
  projectKey?: string | null;
  taskNumber?: number | null;
}

export interface Page<T> {
  items: T[];
  page: PageInfo;
}

export interface PageRequest {
  cursor?: string;
  limit: number;
}

export interface PageInfo {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}
