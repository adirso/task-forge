import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { BackupScheduleStatus } from "@taskforge/contracts";
import { redactArtifactText } from "./artifact-service.js";
import type { RequestContext } from "./context.js";
import { ForbiddenError } from "./errors.js";
import type { UnitOfWork } from "./repositories.js";

const POLL_INTERVAL_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
export const BACKUP_RETRY_MS = 15 * 60_000;
/** How long a server that stopped mid-backup blocks the next one. A running backup keeps extending it. */
export const BACKUP_LEASE_MS = 10 * 60_000;
const PARTIAL = ".partial";
/** Ties a file to the run that made it, and keeps names apart when two workspaces share a folder. */
const fileId = (owner: string) => owner.slice(0, 8);
const FILE_NAME = /^taskforge-scheduled-\d{8}T\d{6}Z-[0-9a-f]{8}\.tar\.gz$/;

export interface BackupSettings { directory: string | null; keep: number; includeSecrets: boolean; }

type Options = {
  /** Write a complete, checked archive to this path, or throw. */
  createArchive: (outputPath: string) => Promise<void>;
  verifyArchive: (inputPath: string) => Promise<{ createdAt: string }>;
  now?: () => Date;
  logger?: { info?: (details: Record<string, unknown>, message: string) => void; warn?: (details: Record<string, unknown>, message: string) => void };
};

/**
 * Makes one backup a day. The schedule lives in the database, so a restart does not start it again,
 * and a server must claim the day's backup there before making it.
 */
export class BackupScheduler {
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly unitOfWork: UnitOfWork, private readonly settings: BackupSettings, private readonly options: Options) {
    this.now = options.now ?? (() => new Date());
  }

  start() {
    if (this.timer || !this.settings.directory) return;
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  tick(): Promise<void> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run() {
    const { directory } = this.settings;
    if (!directory) return;
    try {
      const owner = randomUUID();
      const startedAt = this.now();
      const claim = await this.claim(owner, startedAt);
      if (!claim) return;
      // A server that stopped mid-backup leaves an incomplete file behind.
      if (claim.abandonedBy && /^[0-9a-f]{8}-/.test(claim.abandonedBy) && claim.recover) {
        await fs.rm(this.partialPath(directory, claim.fileName, claim.abandonedBy), { force: true }).catch(() => undefined);
      }
      if (await this.backUp(directory, owner, startedAt, claim.fileName, claim.recover)) await this.prune(directory);
    } catch (error) {
      this.options.logger?.warn?.({ reason: describeBackupFailure(error) }, "Could not run the scheduled backup");
    }
  }

  private async claim(owner: string, now: Date) {
    const time = now.toISOString();
    return this.unitOfWork.run(async ({ backupSchedule }) => {
      const schedule = await backupSchedule.find();
      if (schedule && (schedule.nextRunAt > time || (schedule.lockedUntil && schedule.lockedUntil > time))) return null;
      const pending = schedule?.pendingFileName;
      const stamp = time.replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
      const recover = Boolean(pending && FILE_NAME.test(pending));
      const fileName = recover && pending ? pending : `taskforge-scheduled-${stamp}-${fileId(owner)}.tar.gz`;
      if (!await backupSchedule.claim(owner, time, this.after(now, BACKUP_LEASE_MS), fileName)) return null;
      return { abandonedBy: schedule?.lockedBy, fileName, recover };
    });
  }

  // A replacement server must never publish the previous writer's partial file.
  private partialPath(directory: string, fileName: string, owner: string) {
    return path.join(directory, `${fileName}.${fileId(owner)}${PARTIAL}`);
  }

  private async backUp(directory: string, owner: string, startedAt: Date, fileName: string, recover: boolean) {
    const target = path.join(directory, fileName);
    const partial = this.partialPath(directory, fileName, owner);
    const heartbeat = setInterval(() => {
      void this.unitOfWork.run(({ backupSchedule }) => backupSchedule.renew(owner, this.after(this.now(), BACKUP_LEASE_MS))).catch(() => undefined);
    }, BACKUP_LEASE_MS / 10);
    heartbeat.unref?.();
    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      // Rename can survive a rolled-back transaction. Verify that exact file before
      // recording success, even if several recovery attempts have failed.
      const existing = recover ? await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      }) : null;
      let snapshotAt = startedAt;
      if (existing) {
        if (!existing.isFile() || (existing.mode & 0o077)) throw new Error("Invalid backup archive");
        const manifest = await this.options.verifyArchive(target);
        // Recovery can happen days later. Keep the next run relative to the snapshot.
        snapshotAt = new Date(manifest.createdAt);
        if (!Number.isFinite(snapshotAt.getTime()) || snapshotAt > startedAt) throw new Error("Invalid backup timestamp");
      } else {
        await this.options.createArchive(partial);
      }
      const { size } = existing ?? await fs.stat(partial);
      // Renamed inside the transaction: the file appears only if this server still holds the claim.
      const saved = await this.unitOfWork.run(async ({ backupSchedule }) => {
        const recorded = await backupSchedule.succeed(owner, { startedAt: snapshotAt.toISOString(), folder: directory, fileName, fileSize: size, nextRunAt: this.after(snapshotAt, DAY_MS) });
        if (recorded && !existing) await fs.rename(partial, target);
        return recorded;
      });
      if (saved) this.options.logger?.info?.({ fileName, size }, "Scheduled backup created");
      else await fs.rm(partial, { force: true });
      return saved;
    } catch (error) {
      await fs.rm(partial, { force: true }).catch(() => undefined);
      await this.recordFailure(owner, error);
      return false;
    } finally { clearInterval(heartbeat); }
  }

  private async recordFailure(owner: string, error: unknown) {
    const reason = describeBackupFailure(error);
    const detail = redactArtifactText(error instanceof Error ? error.message : String(error)).slice(0, 500);
    this.options.logger?.warn?.({ reason, detail }, "Scheduled backup failed");
    const now = this.now();
    await this.unitOfWork.run(async ({ backupSchedule, notifications, users }) => {
      const alreadyFailing = Boolean((await backupSchedule.find())?.failingSince);
      if (!(await backupSchedule.fail(owner, { error: reason, now: now.toISOString(), nextRunAt: this.after(now, BACKUP_RETRY_MS) })) || alreadyFailing) return;
      const administrators = (await users.list()).filter((user) => user.kind === "HUMAN" && user.role === "ADMIN" && !user.deactivatedAt);
      for (const { id } of administrators) await notifications.notify({ userId: id, type: "BACKUP_FAILED", title: "Scheduled backup failed", message: reason });
    });
  }

  /** Delete the oldest scheduled copies. Runs only after a new one is in place, and only touches recorded files. */
  private async prune(directory: string) {
    const files = await this.unitOfWork.run(({ backupSchedule }) => backupSchedule.listFiles(directory));
    for (const fileName of files.slice(this.settings.keep)) {
      try {
        // The list can come from a restored archive, so a name that is not ours is never used as a path.
        if (FILE_NAME.test(fileName)) await fs.rm(path.join(directory, fileName), { force: true });
        await this.unitOfWork.run(({ backupSchedule }) => backupSchedule.forgetFile(fileName));
      } catch { this.options.logger?.warn?.({ fileName }, "Could not delete an old scheduled backup"); }
    }
  }

  private after(from: Date, ms: number) { return new Date(from.getTime() + ms).toISOString(); }
}

export class BackupScheduleApplicationService {
  constructor(private readonly unitOfWork: UnitOfWork, private readonly settings: BackupSettings, private readonly now: () => Date = () => new Date()) {}

  async status(context: RequestContext): Promise<BackupScheduleStatus> {
    if (context.actor.role !== "ADMIN") throw new ForbiddenError("Administrator access is required for database backups");
    const schedule = await this.unitOfWork.run(({ backupSchedule }) => backupSchedule.find());
    const enabled = Boolean(this.settings.directory);
    return {
      enabled, folder: this.settings.directory, keep: this.settings.keep, includeSecrets: this.settings.includeSecrets,
      running: Boolean(schedule?.lockedUntil && schedule.lockedUntil > this.now().toISOString()),
      lastSuccessAt: schedule?.lastSuccessAt ?? null, lastFileName: schedule?.lastFileName ?? null, lastFileSize: schedule?.lastFileSize ?? null,
      lastError: schedule?.lastError ?? null, lastFailedAt: schedule?.lastFailedAt ?? null, failing: Boolean(schedule?.failingSince),
      nextRunAt: enabled ? schedule?.nextRunAt ?? null : null,
    };
  }
}

/** A reason that is safe to store and show. Raw errors can contain command output, SQL or connection details. */
export function describeBackupFailure(error: unknown) {
  const { code = "", message = "" } = (error ?? {}) as { code?: unknown; message?: unknown };
  const detail = `${String(code)} ${String(message)}`;
  if (/ENOSPC|EDQUOT|SQLITE_FULL|No space left|quota exceeded/i.test(detail)) return "There is not enough disk space for the backup";
  if (/EACCES|EPERM|EROFS|Permission denied|Read-only file system/i.test(detail)) return "TaskForge may not write to the backup folder";
  if (/ENOENT|ENOTDIR|EEXIST/.test(String(code))) return "The backup folder does not exist or is not a folder";
  if (/MySQL snapshot failed|SQLITE_|SQLite|ECONNREFUSED|ER_/.test(detail)) return "The database could not be read";
  if (/Checksum mismatch|Invalid backup archive|Backup file is missing/.test(detail)) return "The new backup did not pass its check";
  return "The backup could not be created";
}
