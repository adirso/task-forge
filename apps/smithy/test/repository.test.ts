import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { projectUpdateSchema } from "@taskforge/contracts";
import { buildSandboxInvocation, DEFAULT_SANDBOX_POLICY } from "../src/sandbox.js";
import { gitSandboxPaths } from "../src/command.js";
import { gitFailure, removePlanningWorktree, repositoryUrl, taskWorkspace } from "../src/repository.js";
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
  for (const input of ["git@github.com:owner/repo", "git@github.com:owner/repo.git"]) {
    const expected = "ssh://git@github.com/owner/repo.git";
    assert.equal(repositoryUrl(input), expected);
    assert.equal(projectUpdateSchema.parse({ repoUrl: input }).repoUrl, expected);
  }
  for (const invalid of ["git@-host:a/b", "git@host:../repo", "git@host:owner/repo arg"]) {
    assert.throws(() => repositoryUrl(invalid));
  }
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
  const previousHelper = process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER;
  delete process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER;
  const old = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(async () => {
    if (previousHelper === undefined) delete process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER;
    else process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER = previousHelper;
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
  await assert.rejects(workspace("first"), /ls-remote failed \[NOT_FOUND\]/);
  assert.deepEqual(await readdir(root), []);
  const key = createHash("sha256").update(JSON.stringify(["A", url])).digest("hex");
  const lock = key + ".lock";
  const repo = path.join(root, key);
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
  const helper = "!/opt/bin/gh auth git-credential";
  process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER = helper;
  assert.doesNotMatch(git(first, "config", "--local", "--list"), /credential\./);
  const second = await workspace("second");
  assert.equal(git(second, "rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"));
  assert.equal(git(first, "config", "--local", "--get-all", "credential.https://example.invalid.helper"), helper);
  assert.doesNotMatch(git(second, "config", "--local", "--list"), /pushurl/);
  git(dir, "config", "--global", "--add", "url." + remote + ".insteadOf", "ssh://git@github.com/owner/repo.git");
  const cacheLog = path.join(dir, "cache-log");
  git(dir, "config", "--global", "credential.helper", "");
  git(dir, "config", "--global", "--add", "credential.helper",
    '!f() { echo "$1" >> "' + cacheLog + '"; echo username=cached; echo password=stale; }; f');
  const current = path.join(dir, "current");
  await writeFile(current, '#!/bin/sh\nif test "$1" = get; then echo username=current; echo password=fresh; fi\n', { mode: 0o700 });
  process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER = current;
  const ssh = await workspace("ssh", null, "git@github.com:owner/repo");
  assert.equal(git(ssh, "config", "remote.origin.url"), "ssh://git@github.com/owner/repo.git");
  assert.equal(git(ssh, "remote", "get-url", "--push", "origin"), "https://github.com/owner/repo.git");
  const helpers = () => execFileSync("git", ["config", "--local", "--get-all", "credential.https://github.com.helper"],
    { cwd: ssh, encoding: "utf8" });
  assert.equal(helpers(), "\n" + current + "\n");
  for (const suffix of ["repo/", "repo.git/"]) {
    const origin = "ssh://git@github.com/owner/" + suffix;
    git(dir, "config", "--global", "--add", "url." + remote + ".insteadOf", origin);
    const clone = await workspace("slash", null, origin);
    assert.equal(git(clone, "config", "remote.origin.url"), origin);
    assert.equal(git(clone, "config", "remote.origin.pushurl"), "https://github.com/owner/repo.git");
  }
  assert.equal(await workspace("ssh", null, "ssh://git@github.com/owner/repo.git"), ssh);
  assert.equal(helpers(), "\n" + current + "\n");
  const filled = execFileSync("git", ["credential", "fill"], {
    cwd: ssh, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8",
  });
  assert.match(filled, /^username=current$/m);
  execFileSync("git", ["credential", "approve"], { cwd: ssh, input: filled });
  await assert.rejects(readFile(cacheLog), { code: "ENOENT" });
  process.env.SMITHY_GIT_PUSH_CREDENTIAL_HELPER = helper;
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
  await assert.rejects(workspace("offline"), /fetch failed \[NOT_FOUND\]/);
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
      undefined, null, "task", undefined, prepareWorktree, dir), /ls-remote failed \[UNKNOWN\]/);
    assert.match(await readFile(path.join(dir, "wrapper.log"), "utf8"), new RegExp(source + " -o BatchMode=yes"));
  }
});

test("git failures use fixed categories", () => {
  for (const [stderr, category] of Object.entries({
    "could not read Username": "AUTHENTICATION",
    "Permission denied (publickey)": "AUTHENTICATION",
    "Permission denied (keyboard-interactive,publickey)": "AUTHENTICATION",
    "Timeout, server example.invalid not responding.": "TIMEOUT",
    "fatal: repository 'https://example.invalid/timeout-lib.git/' not found": "NOT_FOUND",
    "Host key verification failed": "HOST_KEY",
    "Repository not found": "NOT_FOUND",
    "Connection timed out": "TIMEOUT",
    "Could not resolve host": "NETWORK",
    "unexpected error": "UNKNOWN",
  })) assert.equal(gitFailure({ stderr }), category);
  assert.equal(gitFailure({ killed: true }), "TIMEOUT");
});

test("failed clone after successful preflight removes staging and never echoes the helper", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "clone-"));
  const root = path.join(dir, "clones");
  const old = process.env;
  process.env = { ...old, PATH: dir + path.delimiter + old.PATH, GIT_SSH_COMMAND: "ssh",
    SMITHY_GIT_PUSH_CREDENTIAL_HELPER: "!/private/helper" };
  t.after(async () => {
    process.env = old;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, "git"), [
    "#!/bin/sh", '[ "$1" = ls-remote ] && exit 0', 'mkdir "$5"',
    'echo "could not read Username $SMITHY_GIT_PUSH_CREDENTIAL_HELPER" >&2', "exit 1",
  ].join("\n"), { mode: 0o700 });
  await assert.rejects(taskWorkspace({ key: "A", repoUrl: "https://example.invalid/repo" },
    undefined, null, "task", undefined, prepareWorktree, root), (error: Error) => {
    assert.match(error.message, /clone failed \[AUTHENTICATION\].*credential helper/);
    assert.doesNotMatch(error.message, /private|Username/);
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});
