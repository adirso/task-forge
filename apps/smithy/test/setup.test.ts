import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { verify } from "../src/verification.js";
import { cleanupWorktree, parseSetup, setupWorktree } from "../src/setup.js";
import { buildSandboxInvocation, DISABLED_SANDBOX_POLICY } from "../src/sandbox.js";
import { prepareWorktree } from "../src/worktree.js";
import { executeCommand } from "../src/command.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

async function fixture(t: TestContext) {
  const repo = mkdtempSync(path.join(tmpdir(), "smithy-test-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init");
  git(repo, "config", "user.email", "test@example.org");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\ndist/\n.env\n");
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
  symlinkSync("credentials.json", path.join(modules, "alias"));
  symlinkSync("../../outside", path.join(modules, "external"));
  assert.ok(!existsSync(path.join(cwd, "node_modules")));
  await setupWorktree(repo, cwd, parseSetup('{"copyIgnored":["node_modules"]}')!, DISABLED_SANDBOX_POLICY);
  execFileSync(process.execPath, ["-e", "require('node:assert').equal(require('fixture'),42)"], { cwd, env: {} });
  for (const file of [...excluded, "external", "alias"]) assert.ok(!existsSync(path.join(cwd, "node_modules", file)));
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
  const cleanup = () => cleanupWorktree(repo, "task", parseSetup('{"cleanup":true,"disposableIgnored":["dist"]}')!);
  git(cwd, "commit", "--allow-empty", "-m", "local");
  assert.equal(await cleanup(), false);
  git(cwd, "update-ref", "refs/remotes/origin/task", "HEAD");
  for (const file of ["notes", ".env", "package-lock.json"]) {
    writeFileSync(path.join(cwd, file), "changed");
    assert.equal(await cleanup(), false);
    rmSync(path.join(cwd, file));
  }
  git(cwd, "restore", "package-lock.json");
  mkdirSync(path.join(cwd, "dist"));
  writeFileSync(path.join(cwd, "dist/index.js"), "generated");
  assert.equal(await cleanup(), true);
  assert.ok(!existsSync(cwd));
});

test("workspace imports use checkout edits and ordinary auth directories survive", async t => {
  const { repo, cwd } = await fixture(t);
  for (const root of [repo, cwd]) {
    mkdirSync(path.join(root, "packages/auth"), { recursive: true });
    writeFileSync(path.join(root, "packages/auth/index.js"), "module.exports = " + Number(root === cwd));
  }
  const modules = path.join(repo, "node_modules");
  mkdirSync(path.join(modules, "@x"), { recursive: true });
  symlinkSync("../../packages/auth", path.join(modules, "@x/auth"));
  mkdirSync(path.join(modules, ".bin"));
  symlinkSync("../pkg/auth/cli.js", path.join(modules, ".bin/tool"));
  mkdirSync(path.join(modules, "pkg/auth"), { recursive: true });
  writeFileSync(path.join(modules, "pkg/auth/cli.js"), "");
  for (const file of ["authors.json", "tokens.json"]) writeFileSync(path.join(modules, "pkg/auth", file), "{}");
  await setupWorktree(repo, cwd, parseSetup('{"copyIgnored":["node_modules"]}')!, DISABLED_SANDBOX_POLICY);
  execFileSync(process.execPath, ["-e", "require('node:assert').equal(require('@x/auth'),1)"], { cwd, env: {} });
  assert.ok(existsSync(path.join(cwd, "node_modules/.bin/tool")));
  for (const file of ["authors.json", "tokens.json"]) assert.ok(existsSync(path.join(cwd, "node_modules/pkg/auth", file)));
});

test("copy rejects mismatched lockfiles and refuses to certify stale dependencies", async t => {
  const { repo, cwd } = await fixture(t);
  mkdirSync(path.join(repo, "node_modules"));
  const prepare = () => setupWorktree(repo, cwd, parseSetup('{"copyIgnored":["node_modules"]}')!, DISABLED_SANDBOX_POLICY);
  writeFileSync(path.join(cwd, "package-lock.json"), "new");
  await assert.rejects(prepare(), /lockfiles differ/);
  assert.ok(!existsSync(path.join(cwd, "node_modules")));
  git(cwd, "restore", "package-lock.json");
  await prepare();
  for (const root of [repo, cwd]) writeFileSync(path.join(root, "package-lock.json"), "new");
  await assert.rejects(prepare(), /stale/);
  rmSync(path.join(cwd, "node_modules"), { recursive: true });
  writeFileSync(path.join(repo, "node_modules/new.js"), "");
  await prepare();
  assert.ok(existsSync(path.join(cwd, "node_modules/new.js")));
});

test("setup grants the npm package outside system paths on both backends", async () => {
  const root = "/opt/custom/lib/node_modules/npm";
  for (const platform of ["darwin", "linux"] as const) {
    const result = await buildSandboxInvocation("npm", ["ci"], "/checkout",
      { ...DISABLED_SANDBOX_POLICY, mode: "required" }, {
        platform, privateTemp: true,
        resolveExecutable: async name => name === "npm" ? root + "/bin/npm-cli.js" : "/usr/bin/" + name,
      });
    assert.ok(result.args.some(arg => arg === root || arg.includes('(subpath "' + root + '")')));
  }
});

test("successful setup stderr cannot trigger inferred policy violations", async () => {
  const result = await executeCommand("sh -c 'echo permission denied >&2'", "", process.cwd(),
    5000, undefined, undefined, {}, DISABLED_SANDBOX_POLICY, { setup: true });
  assert.equal(result.code, 0);
  assert.match(result.stderr, /permission denied/);
  assert.equal(result.policyViolation, undefined);
});

test("setup validates its own library grants and excludes provider paths", async t => {
  for (const entry of ["/", "relative", 123]) {
    assert.throws(() => parseSetup(JSON.stringify({ readPaths: [entry] })));
  }
  const { repo, cwd } = await fixture(t);
  const readPaths = ["/opt/homebrew/opt", "/opt/homebrew/Cellar"];
  const setup = parseSetup(JSON.stringify({ commands: ["node"], readPaths }))!;
  await setupWorktree(repo, cwd, setup, { ...DISABLED_SANDBOX_POLICY, readPaths: ["/provider"] },
    undefined, async (_, __, ___, ____, _____, ______, env, policy) => {
      assert.deepEqual(policy?.readPaths, readPaths);
      return { code: 0, stdout: "", stderr: "" };
    });
});

test("npm release bumps reuse copies while dependency changes run the installer without seeding", async t => {
  const { repo, cwd } = await fixture(t);
  function lock(root: string, version: string, dependency: string) {
    writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
      version, packages: { "": { version }, "apps/mcp": { version }, "node_modules/pkg": { version: dependency } },
    }));
  }
  lock(repo, "1", "1");
  lock(cwd, "2", "1");
  mkdirSync(path.join(repo, "node_modules"));
  writeFileSync(path.join(repo, "node_modules/base"), "");
  const setup = parseSetup('{"commands":["npm ci"],"copyIgnored":["node_modules"]}')!;
  const seeded: boolean[] = [];
  const installed = path.join(cwd, "node_modules/installed");
  const prepare = () => setupWorktree(repo, cwd, setup, DISABLED_SANDBOX_POLICY, undefined, async () => {
    seeded.push(existsSync(path.join(cwd, "node_modules/base")));
    if (seeded.length >= 3) {
      mkdirSync(path.dirname(installed), { recursive: true });
      writeFileSync(installed, "updated");
    }
    return { code: 0, stdout: "", stderr: "" };
  });
  await prepare();
  lock(cwd, "3", "1");
  await prepare();
  await prepare();
  lock(cwd, "3", "2");
  await prepare();
  assert.ok(existsSync(installed));
  rmSync(path.join(cwd, "node_modules"), { recursive: true });
  lock(cwd, "3", "3");
  await prepare();
  await prepare();
  assert.deepEqual(seeded, [true, true, true, false]);
});

test("verification checks only the published tree with offline, credential-free commands", async t => {
  const { repo, cwd } = await fixture(t);
  git(repo, "remote", "add", "origin", repo);
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const headSha = git(repo, "rev-parse", "HEAD").toString().trim();
  git(repo, "branch", "published", headSha);
  writeFileSync(path.join(cwd, "agent-output"), "uncommitted");
  const publication = { branch: "published", headSha, status: "PUBLISHED" };
  const policy = { digest: "test", commands: ["trusted-check"] };
  let checkout = "";
  const execute: typeof executeCommand = async (command, _, dir, __, ___, ____, env, sandbox) => {
    checkout = dir;
    assert.equal(command, "trusted-check");
    assert.equal(git(dir, "rev-parse", "HEAD").toString().trim(), headSha);
    assert.equal(existsSync(path.join(dir, "agent-output")), false);
    assert.deepEqual(Object.keys(env!).sort(), ["HOME", "PATH", "TMPDIR"]);
    assert.equal(sandbox?.mode, "required");
    assert.deepEqual(sandbox.networkAllow, []);
    return { code: 0, stdout: "", stderr: "" };
  };
  const check = () => verify(repo, publication, "main", policy, DISABLED_SANDBOX_POLICY, new AbortController().signal, undefined, execute);
  assert.equal((await check()).status, "PASS");
  assert.ok(checkout && !existsSync(checkout));
  publication.headSha = "a".repeat(40);
  assert.equal((await check()).status, "FAIL");
});
