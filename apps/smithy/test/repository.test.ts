import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { projectUpdateSchema } from "@taskforge/contracts";
import { buildSandboxInvocation, DEFAULT_SANDBOX_POLICY } from "../src/sandbox.js";
import { gitSandboxPaths } from "../src/command.js";
import { removePlanningWorktree, repositoryUrl, taskWorkspace } from "../src/repository.js";
import { prepareWorktree } from "../src/worktree.js";
import { redact } from "../src/security.js";

test("local checkout wins and fallback requires both project settings to be absent", async () => {
  const resolve = (localRepoPath?: string, repoUrl?: string, fallback?: string) =>
    taskWorkspace({ key: "A", localRepoPath, repoUrl }, fallback, null, "task", undefined, async repo => repo);
  assert.equal(await resolve("local", "file:///bad", "fallback"), "local");
  assert.equal(await resolve(undefined, undefined, "fallback"), "fallback");
  await assert.rejects(resolve(), /Set the project repository URL/);
  await assert.rejects(resolve(undefined, "--option", "fallback"), /HTTPS/);
});

test("managed URLs allow only network repositories and omit secrets", () => {
  for (const input of ["./repo", "/repo", "file:///repo", "ext::command", "-u", "http://host/x", "ssh://-bad/x", "https://x/\narg"]) {
    assert.throws(() => repositoryUrl(input), /HTTPS/);
  }
  assert.equal(repositoryUrl("ssh://git@host:2222/team/repo"), "ssh://git@host:2222/team/repo");
  const input = "https://user:private@host/team/repo?key=hidden#fragment";
  assert.equal(repositoryUrl(input), "https://host/team/repo");
  assert.equal(projectUpdateSchema.parse({ repoUrl: input }).repoUrl, "https://host/team/repo");
  assert.doesNotMatch(redact("fatal: " + input), /private|hidden/);
});

test("managed clones serialize first use, recover, refresh and preserve worktrees", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "managed-"));
  const root = path.join(dir, "clones");
  const remote = path.join(dir, "source");
  const url = "https://example.invalid/source";
  const config = path.join(dir, "gitconfig");
  const old = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(async () => {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = old;
    await rm(dir, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(dir, "config", "--global", "url." + dir + "/.insteadOf", "https://example.invalid/");
  git(dir, "config", "--global", "user.email", "test@example.invalid");
  git(dir, "config", "--global", "user.name", "Test");
  const workspace = (id: string, branch: string | null = null, repoUrl = url, plan?: string) =>
    taskWorkspace({ key: "A", repoUrl }, "unused", branch, id, plan, prepareWorktree, root);
  await assert.rejects(workspace("first"), /non-interactive Git access/);
  const [lock] = await readdir(root);
  assert.deepEqual(await readdir(root), [lock]);
  const repo = path.join(root, lock!.replace(/\.lock$/, ""));
  await mkdir(repo + ".partial");
  await writeFile(repo + ".partial/junk", "interrupted");
  git(dir, "init", "-q", "-b", "main", remote);
  git(remote, "commit", "-qm", "initial", "--allow-empty");
  const [first, plan] = await Promise.all([workspace("first"), workspace("first", null, url, "run")]);
  assert.notEqual(first, plan);
  await removePlanningWorktree(plan);
  await assert.rejects(readdir(plan), { code: "ENOENT" });
  assert.doesNotMatch(git(repo, "worktree", "list"), /plan-run/);
  assert.equal(git(first, "rev-parse", "--path-format=absolute", "--git-common-dir"), await realpath(path.join(repo, ".git")));
  assert.deepEqual((await readdir(root)).sort(), [path.basename(repo), lock]);
  git(remote, "switch", "-qc", "next");
  git(remote, "commit", "-qm", "latest", "--allow-empty");
  git(remote, "branch", "feature");
  const second = await workspace("second");
  assert.equal(git(second, "rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"));
  const feature = await workspace("third", "feature");
  assert.equal(git(feature, "branch", "--show-current"), "feature");
  const grants = await gitSandboxPaths(feature);
  for (const name of ["refs", "objects", "logs"]) assert.ok(grants.writePaths.includes(await realpath(path.join(repo, ".git", name))));
  assert.ok(grants.writePaths.includes(git(feature, "rev-parse", "--absolute-git-dir")));
  assert.ok(grants.denyWritePaths.includes(path.join(await realpath(repo), ".git", "config")));
  git(feature, "commit", "-qm", "local", "--allow-empty");
  await t.test("commit under the macOS provider sandbox", {
    skip: process.platform !== "darwin" || spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status !== 0,
  }, async () => {
    const invocation = await buildSandboxInvocation("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "-qm", "sandbox", "--allow-empty"], feature, DEFAULT_SANDBOX_POLICY, {
      extraReadPaths: grants.readPaths, extraWritePaths: grants.writePaths, denyWritePaths: grants.denyWritePaths,
    });
    execFileSync(invocation.executable, invocation.args, { cwd: feature, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" } });
    assert.equal(git(feature, "log", "-1", "--format=%s"), "sandbox");
  });
  await writeFile(path.join(first, "draft"), "unfinished");
  git(dir, "clone", "-q", remote, "other");
  assert.notEqual(await workspace("first", null, "https://example.invalid/other"), first);
  await rm(remote, { recursive: true });
  assert.equal(await workspace("first"), first);
  assert.equal(await readFile(path.join(first, "draft"), "utf8"), "unfinished");
  await assert.rejects(workspace("offline"), /fetch failed/);
});

test("redaction preserves ordinary links and surrounding syntax", () => {
  for (const text of ["https://host/pr/1#issuecomment-9", "https://host/path?id=42&tab=b",
    "[spec](https://x.io/a?node=1)", '{"url":"https://x.io/a?a=1","next":42}']) {
    assert.equal(redact(text), text);
  }
});

test("managed git honors configured SSH commands and disables prompts", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "ssh-"));
  const original = { ...process.env };
  t.after(async () => {
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_SSH_COMMAND"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  delete process.env.GIT_SSH_COMMAND;
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
  await writeFile(path.join(dir, "wrapper"), 'echo "$@" >> "$0.log"\nexit 1\n');
  const wrapper = 'sh "' + path.join(dir, "wrapper") + '" ';
  execFileSync("git", ["config", "--global", "core.sshCommand", wrapper + "configured"]);
  for (const source of ["configured", "environment"]) {
    if (source === "environment") process.env.GIT_SSH_COMMAND = wrapper + source;
    await assert.rejects(taskWorkspace({ key: "A", repoUrl: "ssh://git@example.invalid/repo" },
      undefined, null, "task", undefined, prepareWorktree, dir), /clone failed/);
    assert.match(await readFile(path.join(dir, "wrapper.log"), "utf8"), new RegExp(source + " -o BatchMode=yes"));
  }
});
