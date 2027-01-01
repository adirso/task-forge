import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { prepareWorktree } from "./worktree.js";

type Project = { id?: string; key: string; localRepoPath?: string | null; repoUrl?: string | null };

export function repositoryUrl(input: string) {
  const invalid = new Error("Set the project repository URL to an HTTPS or ssh:// repository accessible to Smithy");
  if (!/^(https|ssh):\/\/[^/]/.test(input) || /[\s\\\x00-\x1f]/.test(input)) throw invalid;
  const url = URL.parse(input);
  if (!url || !url.hostname || url.hostname.startsWith("-") || url.hostname.includes("%") || url.pathname.length < 2) throw invalid;
  if (url.protocol === "https:") url.username = "";
  else if (url.username && !/^[a-zA-Z0-9_][\w.-]*$/.test(url.username)) throw invalid;
  url.password = url.search = url.hash = "";
  return url.href;
}

async function sshCommand(cwd: string) {
  if (process.env.GIT_SSH_COMMAND) return process.env.GIT_SSH_COMMAND;
  try {
    const { stdout } = await promisify(execFile)("git", ["config", "--get", "core.sshCommand"], { cwd, timeout: 5000 });
    return stdout.trimEnd();
  } catch (error) {
    if ((error as { code?: number }).code !== 1) throw error;
    return "ssh";
  }
}

async function git(cwd: string, ...args: string[]) {
  try {
    await promisify(execFile)("git", args, {
      cwd, timeout: 120_000, killSignal: "SIGKILL",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", GCM_INTERACTIVE: "never",
        GIT_SSH_COMMAND: await sshCommand(cwd) + " -o BatchMode=yes -o StrictHostKeyChecking=yes" },
    });
  } catch {
    // Remote helpers can echo credentials, even when the supplied URL was clean.
    throw new Error("Smithy git " + args[0] + " failed or timed out. Check the project URL and non-interactive Git access on the Smithy machine.");
  }
}

// SQLite releases the OS lock on process exit. Poll without blocking other jobs.
async function locked<T>(repo: string, work: () => Promise<T>) {
  const lock = new Database(repo + ".lock", { timeout: 0 });
  try {
    const deadline = Date.now() + 300_000;
    for (;;) {
      try { lock.exec("BEGIN IMMEDIATE"); break; }
      catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY" || Date.now() >= deadline) throw error;
        await delay(100);
      }
    }
    return await work();
  } finally { lock.close(); }
}

export async function taskWorkspace(project: Project, fallback: string | undefined, branch: string | null,
  taskId: string, planRun: string | undefined, worktree: typeof prepareWorktree,
  root = process.env.SMITHY_CLONE_ROOT || "./data/clones") {
  if (project.localRepoPath || !project.repoUrl) {
    const repo = project.localRepoPath || fallback;
    if (!repo) throw new Error("Set the project repository URL, localRepoPath or Smithy provider fallback repo");
    return planRun ? repo : worktree(repo, branch, taskId);
  }

  const url = repositoryUrl(project.repoUrl);
  const key = createHash("sha256").update(JSON.stringify([project.id ?? project.key, url])).digest("hex");
  const repo = path.resolve(root, key);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return locked(repo, async () => {
    const existing = await stat(repo).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!existing) {
      const staging = repo + ".partial";
      await rm(staging, { recursive: true, force: true });
      try {
        await git(root, "clone", "--no-checkout", "--", url, staging);
        // Free the initial branch for linked worktrees.
        await git(staging, "update-ref", "--no-deref", "HEAD", "HEAD");
        await rename(staging, repo);
      } finally { await rm(staging, { recursive: true, force: true }); }
    }
    return prepareWorktree(repo, planRun ? null : branch, planRun ? "plan-" + planRun : taskId, async () => {
      await git(repo, "fetch", "--prune", "origin", "+HEAD:refs/smithy/default", "+refs/heads/*:refs/remotes/origin/*");
      return "refs/smithy/default";
    });
  });
}

export async function removePlanningWorktree(cwd: string) {
  const repo = path.dirname(path.dirname(cwd));
  await locked(repo, () => git(repo, "worktree", "remove", "--", cwd));
}
