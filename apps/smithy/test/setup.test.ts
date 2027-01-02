import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { cleanupWorktree, parseSetup, setupWorktree } from "../src/setup.js";
import { DISABLED_SANDBOX_POLICY } from "../src/sandbox.js";
import { prepareWorktree } from "../src/worktree.js";
import type { executeCommand } from "../src/command.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

async function fixture(t: TestContext) {
  const repo = mkdtempSync(path.join(tmpdir(), "smithy-test-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.org");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.env\n");
  writeFileSync(path.join(repo, "package-lock.json"), "{}");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  const cwd = await prepareWorktree(repo, null, "task");
  return { repo, cwd };
}

test("setup is opt-in and rejects unsafe cache paths", () => {
  assert.equal(parseSetup(), undefined);
  for (const folder of ["../outside", "/tmp", ".git", "a/.env", ".ssh"]) {
    assert.throws(() => parseSetup(JSON.stringify({ copyIgnored: [folder] })));
  }
});

test("ignored dependencies work offline and exclude credentials and external links", async t => {
  const { repo, cwd } = await fixture(t);
  const modules = path.join(repo, "node_modules");
  mkdirSync(modules);
  writeFileSync(path.join(modules, "fixture.js"), "module.exports = 42");
  const excluded = [".env", ".env.local", ".npmrc", "credentials.json", "private.pem"];
  for (const file of excluded) writeFileSync(path.join(modules, file), "");
  symlinkSync("../package-lock.json", path.join(modules, "external"));
  assert.ok(!existsSync(path.join(cwd, "node_modules")));
  await setupWorktree(repo, cwd, parseSetup('{"copyIgnored":["node_modules"]}')!, DISABLED_SANDBOX_POLICY);
  execFileSync(process.execPath, ["-e", "require('node:assert').equal(require('fixture'),42)"], { cwd, env: {} });
  for (const file of [...excluded, "external"]) assert.ok(!existsSync(path.join(cwd, "node_modules", file)));
});

test("setup retries failures, isolates credentials and permissions, and invalidates on lock changes", async t => {
  const { repo, cwd } = await fixture(t);
  const setup = parseSetup('{"commands":["npm ci"],"networkAllow":["*"]}')!;
  let calls = 0;
  const execute: typeof executeCommand = async (_, __, ___, ____, _____, ______, env, policy, options) => {
    assert.deepEqual(Object.keys(env!).sort(), ["HOME", "PATH", "TMPDIR"]);
    assert.ok(env!.HOME && existsSync(env!.HOME));
    assert.equal(policy?.mode, "required");
    assert.deepEqual(policy?.networkAllow, ["*"]);
    assert.deepEqual(policy?.readPaths, []);
    assert.equal(options?.setup, true);
    return { code: ++calls === 1 ? 1 : 0, stdout: "", stderr: "private output" };
  };
  const prepare = () => setupWorktree(repo, cwd, setup, DISABLED_SANDBOX_POLICY, undefined, execute);
  await assert.rejects(prepare(), { message: "Smithy worktree setup failed during command 1 (exit 1)" });
  await prepare();
  await prepare();
  assert.equal(calls, 2);
  writeFileSync(path.join(cwd, "package-lock.json"), "changed");
  await prepare();
  assert.equal(calls, 3);
  assert.deepEqual(DISABLED_SANDBOX_POLICY.networkAllow, []);
});

test("cleanup retains unpushed, modified, untracked and ignored personal files", async t => {
  const { repo, cwd } = await fixture(t);
  const cleanup = () => cleanupWorktree(repo, "task", parseSetup('{"cleanup":true}')!);
  git(cwd, "commit", "--allow-empty", "-m", "local");
  assert.equal(await cleanup(), false);
  git(cwd, "update-ref", "refs/remotes/origin/task", "HEAD");
  for (const file of ["notes", ".env", "package-lock.json"]) {
    writeFileSync(path.join(cwd, file), "changed");
    assert.equal(await cleanup(), false);
    rmSync(path.join(cwd, file));
  }
  git(cwd, "restore", "package-lock.json");
  assert.equal(await cleanup(), true);
  assert.ok(!existsSync(cwd));
});
