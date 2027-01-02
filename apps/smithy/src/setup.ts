import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, rename, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { executeCommand } from "./command.js";
import { parseSandboxPolicy, type SandboxPolicy } from "./sandbox.js";

export interface Setup {
  commands: string[];
  copyIgnored: string[];
  networkAllow: string[];
  readPaths: string[];
  cleanup: boolean;
  disposableIgnored: string[];
}

const protectedNames = [
  /^\.(?:env|git|npm|yarnrc|netrc|pypirc|ssh|aws|docker|gnupg|config|auth|kube|azure|vault|htpasswd)/i,
  /\.env(?:\.|$)|^id_(?:rsa|ed25519|ecdsa|dsa)|\.(?:key|pem|p12|pfx|jks|kdbx)$/i,
];
const credentialFiles = [
  /^\.?(?:credentials?|secrets?|passwords?|tokens?|auth)$/i,
  /(?:^|[._-])(?:credentials?|secrets?|passwords?|token|auth|access[_-]?tokens?|service[_-]?account)(?:[._-].*)?\.(?:json|ya?ml|txt|ini|toml|xml|conf|properties)$/i,
];
const sensitive = (name: string, directory = false) => protectedNames.some(pattern => pattern.test(name))
  || (!directory && credentialFiles.some(pattern => pattern.test(name)));

export function parseSetup(raw?: string): Setup | undefined {
  if (!raw) return;
  const invalid = new Error("Invalid SMITHY_WORKTREE_SETUP");
  let value;
  try { value = JSON.parse(raw); } catch { throw invalid; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid;
  const { commands = [], copyIgnored = [], disposableIgnored = [], networkAllow = [], readPaths = [], cleanup = false } = value;
  for (const list of [commands, copyIgnored, disposableIgnored, networkAllow]) {
    if (!Array.isArray(list) || list.some(item => typeof item !== "string" || !item.trim())) throw invalid;
  }
  for (const folder of [...copyIgnored, ...disposableIgnored]) {
    if (folder.split("/").some((part: string) => !/^[\w.@-]+$/.test(part) || [".", "..", ".smithy-worktrees"].includes(part.toLowerCase()) || sensitive(part, true))) throw invalid;
  }
  if (typeof cleanup !== "boolean") throw invalid;
  const policy = parseSandboxPolicy(JSON.stringify({ networkAllow, readPaths, browser: false }));
  return { commands, copyIgnored, disposableIgnored, cleanup, networkAllow: policy.networkAllow, readPaths: policy.readPaths };
}

const run = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (await run("git", args, { cwd })).stdout.trimEnd();
}

async function exists(file: string) {
  try { return await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// Store success alongside the linked checkout's private index. Git removes it
// when the checkout is removed, even if the same task path is later reused.
async function markerPath(repo: string, cwd: string) {
  const common = await realpath(await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const dir = await realpath(await git(cwd, "rev-parse", "--absolute-git-dir"));
  if (path.dirname(dir) !== path.join(common, "worktrees") ||
      await realpath((await readFile(path.join(dir, "gitdir"), "utf8")).trim()) !== path.join(await realpath(cwd), ".git")) {
    throw new Error("Unrecognized linked checkout");
  }
  return path.join(dir, "smithy-setup");
}

// npm records release metadata alongside the resolved dependency graph.
function dependencyContent(file: string, bytes: Buffer) {
  if (!["package-lock.json", "npm-shrinkwrap.json"].includes(path.basename(file))) return bytes;
  try {
    const lock = JSON.parse(bytes.toString());
    delete lock.version;
    for (const [location, entry] of Object.entries(lock.packages ?? {})) {
      if (!location.split("/").includes("node_modules") && entry && typeof entry === "object") {
        Reflect.deleteProperty(entry, "version");
      }
    }
    return JSON.stringify(lock);
  } catch { return bytes; }
}

async function fingerprint(cwd: string, setup: Setup) {
  const hash = createHash("sha256").update(JSON.stringify(setup));
  const dependencies = createHash("sha256");
  const files = await git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard",
    ...["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "bun.lockb", "*.lock", "go.sum", "deno.lock"].map(name => ":(glob)**/" + name));
  for (const file of files.split("\0").filter(Boolean).sort()) {
    const source = path.join(cwd, file);
    if ((await exists(source))?.isFile() && await realpath(source) === source) {
      const bytes = await readFile(source);
      hash.update(file).update("\0").update(bytes);
      dependencies.update(file).update("\0").update(dependencyContent(file, bytes));
    }
  }
  return { key: hash.digest("hex"), dependencies: dependencies.digest("hex") };
}

async function seed(repo: string, cwd: string, folder: string) {
  const src = path.join(repo, folder);
  const dst = path.join(cwd, folder);
  if (!(await exists(src))?.isDirectory() || await exists(dst)) return;
  if (await realpath(src) !== src) throw new Error("Unsafe cache path");
  for (let parent = path.dirname(dst); parent !== cwd; parent = path.dirname(parent)) {
    if ((await exists(parent))?.isSymbolicLink()) throw new Error("Unsafe cache destination");
  }
  await git(repo, "check-ignore", "-q", "--", folder + "/");
  await git(cwd, "check-ignore", "-q", "--", folder + "/");
  if (await git(repo, "ls-files", "--", folder)) throw new Error("Tracked cache");
  await mkdir(path.dirname(dst), { recursive: true });
  const staging = await mkdtemp(path.join(cwd, ".smithy-copy-"));
  let skipped = 0;
  try {
    await cp(src, path.join(staging, "cache"), {
      recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, force: false,
      async filter(file) {
        const stat = await lstat(file);
        if (!sensitive(path.basename(file), stat.isDirectory() || stat.isSymbolicLink())) {
          if (stat.isDirectory() || stat.isFile()) return true;
          if (stat.isSymbolicLink()) {
            const link = await readlink(file);
            const target = path.resolve(path.dirname(file), link);
            const relative = path.relative(repo, target);
            const mapped = path.join(cwd, relative);
            // Keep package binaries and workspace links only when neither
            // checkout redirects the target through another symlink.
            if (link === path.relative(path.dirname(file), target) && target.startsWith(repo + path.sep)
                && await realpath(file).catch(() => "") === target
                && (target.startsWith(src + path.sep) || await realpath(mapped).catch(() => "") === mapped)) {
              const directory = (await lstat(target)).isDirectory();
              if (!sensitive(path.basename(file), directory) &&
                  !relative.split(path.sep).some((part, index, parts) =>
                    sensitive(part, index < parts.length - 1 || directory) || part === ".smithy-worktrees")) return true;
            }
          }
        }
        skipped++;
        return false;
      },
    });
    if (skipped) console.warn("Smithy skipped %d protected or unsupported cache entries", skipped);
    await rename(path.join(staging, "cache"), dst);
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export async function setupWorktree(repo: string, cwd: string, setup: Setup, sandbox: SandboxPolicy, signal?: AbortSignal, execute = executeCommand) {
  if (!setup.commands.length && !setup.copyIgnored.length) return;
  let stage = "cache preparation";
  try {
    repo = await realpath(repo);
    cwd = await realpath(cwd);
    const marker = await markerPath(repo, cwd);
    const { key, dependencies } = await fingerprint(cwd, setup);
    const previous = await exists(marker);
    if (previous?.isFile() && await readFile(marker, "utf8") === key) return;
    if (previous) await rm(marker);
    if (setup.copyIgnored.length) {
      const matches = (await fingerprint(repo, setup)).dependencies === dependencies;
      const stamp = marker + "-cache";
      const known = (await exists(stamp))?.isFile() && await readFile(stamp, "utf8") === dependencies;
      const stale = !known && (await Promise.all(setup.copyIgnored.map(folder => exists(path.join(cwd, folder))))).some(Boolean);
      if (!matches || stale) {
        // Let the configured installer reconcile existing folders. Never
        // recursively delete an unknown tree or certify it as a base copy.
        if (!setup.commands.length) {
          stage = matches ? "cache validation (stale or unknown cache, configure install commands)"
            : "cache validation (base and worktree lockfiles differ, rebuild the base cache or use install commands)";
          throw new Error();
        }
        await rm(stamp, { force: true });
        console.warn("Smithy skipped incompatible caches. Setup commands must install dependencies.");
      } else {
        if (!known) {
          await rm(stamp, { force: true });
          await writeFile(stamp, dependencies, { flag: "wx" });
        }
        for (const folder of setup.copyIgnored) await seed(repo, cwd, folder);
      }
    }
    const policy: SandboxPolicy = { ...sandbox, browser: false, mode: "required", networkAllow: setup.networkAllow, readPaths: setup.readPaths, writePaths: [], environmentAllow: [] };
    const home = await mkdtemp(path.join(cwd, ".smithy-home-"));
    try {
      for (const [index, command] of setup.commands.entries()) {
        stage = "command " + (index + 1);
        signal?.throwIfAborted();
        const result = await execute(command, "", cwd, policy.runtimeMs, undefined, signal,
          { PATH: [path.dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].join(path.delimiter), HOME: home, TMPDIR: home }, policy, { setup: true });
        if (result.code !== 0 || result.error || result.policyViolation || result.cancelled || result.timedOut) {
          if (result.policyViolation) stage += " (" + result.policyViolation + ")";
          else if (result.timedOut) stage += " (timeout)";
          else if (result.code !== null) stage += " (exit " + result.code + ")";
          throw new Error();
        }
      }
    } finally { await rm(home, { recursive: true, force: true }); }
    stage = "saving setup state";
    await writeFile(marker, key, { flag: "wx" });
  } catch {
    throw new Error("Smithy worktree setup failed during " + stage);
  }
}

export async function cleanupWorktree(repo: string, taskId: string, setup: Setup) {
  if (!setup.cleanup || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) return false;
  try {
    const cwd = path.join(await realpath(repo), ".smithy-worktrees", taskId);
    if (await realpath(cwd) !== cwd) return retained("unexpected checkout path");
    await markerPath(repo, cwd);
    const status = await git(cwd, "status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none");
    for (const entry of status.split("\0").filter(Boolean)) {
      if (![...setup.copyIgnored, ...setup.disposableIgnored].some(folder => entry === "!! " + folder + "/")) {
        return retained("local changes or undeclared ignored files");
      }
    }
    const head = await git(cwd, "rev-parse", "HEAD");
    if (!await git(cwd, "for-each-ref", "--contains=" + head, "--format=%(refname)", "refs/remotes/")) return retained("HEAD is absent from remote-tracking refs");
    await git(repo, "worktree", "remove", cwd);
    return true;
  } catch { return retained("could not verify or remove checkout"); }

  function retained(reason: string) {
    console.warn("Smithy retained worktree %s: %s", taskId, reason);
    return false;
  }
}
