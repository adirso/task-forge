import { normalizeScpUrl } from "@taskforge/contracts/repository-url";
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
  input = normalizeScpUrl(input);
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

const hints = {
  AUTHENTICATION: "Use SSH or configure a host credential helper for fetch. Set SMITHY_GIT_PUSH_CREDENTIAL_HELPER for agent pushes.",
  HOST_KEY: "Verify the SSH host fingerprint and update known_hosts for the Smithy account.",
  NOT_FOUND: "Check the project URL and repository permissions.",
  TIMEOUT: "Check server availability and retry on a stable connection.",
  NETWORK: "Check DNS, proxy and network access from Smithy.",
  UNKNOWN: "Check Git installation and non-interactive Git access on the Smithy machine.",
};

export function gitFailure(error: { killed?: boolean; stderr?: string; code?: string | number }) {
  const message = error.stderr ?? "";
  if (error.killed || error.code === "ETIMEDOUT" || /timed out|connection timeout|timeout was reached|^timeout, server .* not responding/im.test(message)) return "TIMEOUT";
  if (/host key verification failed|host identification has changed/i.test(message)) return "HOST_KEY";
  if (/could not read (username|password)|authentication failed|permission denied \([^)\r\n]*\bpublickey\b|invalid username|returned error: 40[13]/i.test(message)) return "AUTHENTICATION";
  if (/repository .*not found|returned error: 404|does not appear to be a git repository/i.test(message)) return "NOT_FOUND";
  if (/could not resolve|failed to connect|connection (refused|reset)|network is unreachable|no route to host/i.test(message)) return "NETWORK";
  return "UNKNOWN";
}

async function configurePush(repo: string, url: URL) {
  const helper = process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER?.trim();
  if (!helper) return;
  const ssh = url.protocol === "ssh:";
  if (ssh && url.hostname.toLowerCase() !== "github.com") return;
  // Accept executable names/paths and the gh invocation, never inline shell scripts or credentials.
  const executable = /^!?\/[\w./+-]+$/.test(helper);
  const githubCli = /^!(?:\/[\w./+-]*\/)?gh auth git-credential$/.test(helper);
  if (!executable && !githubCli && !["osxkeychain", "manager", "libsecret", "cache"].includes(helper)) {
    throw new Error("Invalid SMITHY_GIT_PUSH_CREDENTIAL_HELPER. Use a credential helper executable or !gh auth git-credential.");
  }
  const host = ssh ? "github.com" : url.host;
  const key = "credential.https://" + host + ".helper";
  if (host === "github.com") {
    // Reset inherited helpers so keychains cannot cache or replay expiring GitHub credentials.
    await git(repo, "config", "--local", "--replace-all", key, "");
    await git(repo, "config", "--local", "--add", key, helper);
  } else {
    await git(repo, "config", "--local", "--replace-all", key, helper);
  }
  if (ssh) {
    const pathname = url.pathname.replace(/\/+$/, "");
    const target = "https://" + host + pathname + (pathname.endsWith(".git") ? "" : ".git");
    await git(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", target);
  }
}

async function git(cwd: string, ...args: string[]) {
  try {
    await promisify(execFile)("git", args, {
      cwd, timeout: 120_000, killSignal: "SIGKILL",
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", GCM_INTERACTIVE: "never",
        GIT_SSH_COMMAND: await sshCommand(cwd) + " -o BatchMode=yes -o StrictHostKeyChecking=yes" },
    });
  } catch (error) {
    // Remote helpers can echo credentials, even when the supplied URL was clean.
    const category = gitFailure(error as Parameters<typeof gitFailure>[0]);
    throw new Error("Smithy git " + args[0] + " failed [" + category + "]. " + hints[category]);
  }
}

// SQLite releases the OS lock on process exit. Poll without blocking other jobs.
async function locked<T>(repo: string, work: () => Promise<T>) {
  const deadline = Date.now() + 300_000;
  for (;;) {
    // Reopen on contention because a failed first clone removes its lock while held.
    const lock = new Database(repo + ".lock", { timeout: 0 });
    try {
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        const code = (error as { code?: string }).code;
        if ((code !== "SQLITE_BUSY" && code !== "SQLITE_READONLY_DBMOVED") || Date.now() >= deadline) throw error;
        lock.close();
        await delay(100);
        continue;
      }
      return await work();
    } finally { if (lock.open) lock.close(); }
  }
}

function managedRepository(project: Project, url: string, root: string) {
  const key = createHash("sha256").update(JSON.stringify([project.id ?? project.key, url])).digest("hex");
  return path.resolve(root, key);
}

export function checkoutRepository(project: Project, fallback?: string) {
  if (project.localRepoPath || !project.repoUrl) return project.localRepoPath || fallback;
  return managedRepository(project, repositoryUrl(project.repoUrl), process.env.SMITHY_CLONE_ROOT || "./data/clones");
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
  const repo = managedRepository(project, url, root);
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
        await git(root, "ls-remote", "--", url, "HEAD");
        await git(root, "clone", "--no-checkout", "--", url, staging);
        // Free the initial branch for linked worktrees.
        await git(staging, "update-ref", "--no-deref", "HEAD", "HEAD");
        await rename(staging, repo);
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        await rm(repo + ".lock", { force: true });
        throw error;
      }
    }
    await configurePush(repo, new URL(url));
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
