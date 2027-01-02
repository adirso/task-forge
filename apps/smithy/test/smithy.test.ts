import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeCommand, providerEnvironment, renderCommand } from "../src/command.js";
import { parseProviderUsage } from "../src/provider-output.js";
import { SmithyRunner, createPlanningHome, planningPolicy, preparePlanningLogin, parsePlanningOutput } from "../src/runner.js";
import { sign, verifySignature, redact } from "../src/security.js";
import { MemoryJobStore } from "../src/store.js";
import { inactivityLimit } from "../src/activity.js";
import { HEADLESS_PROVIDER_COMMANDS, loadConfig } from "../src/config.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { readProviders, readSandboxBrowser, writeProviders, writeSandboxBrowser } from "../src/env-file.js";
import { checkBrowser, checkProvider, runProviderPreflight } from "../src/preflight.js";
import { createSmithyServer } from "../src/server.js";
import { buildSandboxInvocation, DEFAULT_SANDBOX_POLICY, DISABLED_SANDBOX_POLICY, MAC_BROWSER_RULES, parseSandboxPolicy, playwrightBrowsersPath } from "../src/sandbox.js";

const secret = "runner-secret";
const event = { id: "event-1", event: "task.assigned", task: { id: "00000000-0000-4000-8000-000000000064", number: 64, projectKey: "TAS", title: "Build runner", description: "Implement it", definitionOfDone: "Tests pass" } };
const provider = { cmd: "claude -p {prompt}", repo: "/tmp/repo", webhookSecret: secret, apiToken: "tf_test" };
const runCredential = { credential: { token: "tfr_test_scoped", expiresAt: "2099-01-01T00:00:00.000Z" } };

test("only streaming defaults enable inactivity and explicit limits take precedence", () => {
  assert.equal(inactivityLimit(HEADLESS_PROVIDER_COMMANDS.codex!), 600_000);
  assert.equal(inactivityLimit(HEADLESS_PROVIDER_COMMANDS.claude!), 0);
  assert.equal(inactivityLimit(HEADLESS_PROVIDER_COMMANDS.cursor!), 0);
  assert.equal(inactivityLimit(HEADLESS_PROVIDER_COMMANDS.codex!, 0), 0);
  for (const cmd of ["/opt/homebrew/bin/codex exec --json", "env A=b codex exec --json", "codex -m gpt exec --json"]) {
    assert.equal(inactivityLimit(cmd), 600_000);
  }
  assert.equal(inactivityLimit("codex exec"), 0);
  assert.equal(inactivityLimit("env -u FOO claude -p {prompt}"), 0);
  assert.equal(inactivityLimit("env -i codex exec --json"), 0);
  assert.equal(inactivityLimit("env -u FOO claude -p {prompt}", 900), 900);
  const read = (inactivityMs: number) => loadConfig({ SMITHY_PROVIDERS: JSON.stringify({ custom: { ...provider, inactivityMs } }) });
  assert.equal(read(900).providers.custom?.inactivityMs, 900);
  assert.throws(() => read(-1), /inactivityMs/);
});

async function scriptedRun(script: string, inactivityMs?: number) {
  const logs: string[] = [];
  type Completion = { status: string; error?: string };
  let complete!: (result: Completion) => void;
  const completed = new Promise<Completion>((resolve) => { complete = resolve; });
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task };
    if (path.endsWith("/runs")) return { run: { id: "script" } };
    if (path.endsWith("/agent-logs")) logs.push(JSON.parse(String(init?.body)).content);
    if (path.endsWith("/complete")) complete(JSON.parse(String(init?.body)));
    return {};
  } };
  const config = { ...provider, repo: process.cwd(), cmd: `${process.execPath} -e "${script}"`, inactivityMs };
  const runner = new SmithyRunner({ claude: config }, () => api as never, executeCommand,
    () => 1_700_000_000_000, undefined, undefined, 50, undefined, { ...DISABLED_SANDBOX_POLICY, runtimeMs: 3000 });
  const body = JSON.stringify(event);
  const signed = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", signed, body)).status, 202);
  return { result: await completed, logs };
}

test("silence warns then fails despite provider pings and lease renewals", async () => {
  const { result, logs } = await scriptedRun("setTimeout(()=>process.exit(0),1200);setInterval(()=>console.log(JSON.stringify({type:'ping'})),20)", 250);
  assert.equal(result.status, "FAILED");
  assert.match(result.error!, /inactivity limit/);
  assert.match(logs.at(-2)!, /Warning/);
});

test("repeated failed commands warn then fail before runtime expiry", async () => {
  const { result, logs } = await scriptedRun("setTimeout(()=>process.exit(0),1200);setInterval(()=>console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'npm test',exit_code:1,aggregated_output:'duration_ms='+Date.now()}})),20)");
  assert.equal(result.status, "FAILED");
  assert.match(result.error!, /repetition limit/);
  assert.equal(logs.filter(line => line.startsWith("Ran ")).length, 6);
  assert.match(logs.at(-4)!, /Warning/);
});

test("reasoning and todo progress refresh activity without exposing contents", async () => {
  const { result, logs } = await scriptedRun("let i=0;const timer=setInterval(()=>{console.log(JSON.stringify({type:i%2?'item.completed':'item.updated',item:{type:i%2?'reasoning':'todo_list',text:'hidden'}}));if(++i===8)clearInterval(timer)},80)", 400);
  assert.equal(result.status, "SUCCEEDED");
  assert.equal(logs.filter(line => line === "Provider item activity").length, 8);
  assert.ok(!logs.some(line => /hidden|Warning/.test(line)));
});

test("a running command suspends inactivity until completion", async () => {
  const script = "const emit=type=>console.log(JSON.stringify({type,item:{type:'command_execution',id:'build',command:'build'}}));emit('item.started');setTimeout(()=>emit('item.completed'),650)";
  const { result, logs } = await scriptedRun(script, 400);
  assert.equal(result.status, "SUCCEEDED");
  assert.ok(logs.includes("Command in progress"));
  assert.ok(!logs.some(line => line.includes("Warning")));
  const stalled = await scriptedRun(script + ";setTimeout(()=>{},2000)", 400);
  assert.match(stalled.result.error!, /inactivity limit/);
});

test("quiet final JSON providers and changing command results are safe by default", async () => {
  const quiet = await scriptedRun("setTimeout(()=>console.log(JSON.stringify({type:'result',result:'done'})),350)");
  assert.equal(quiet.result.status, "SUCCEEDED");
  const polling = await scriptedRun("for(let i=0;i<8;i++)console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'poll',exit_code:0,aggregated_output:String(i)}}))");
  assert.equal(polling.result.status, "SUCCEEDED");
  assert.ok(!polling.logs.some(line => line.includes("Warning")));
});

test("signature verification enforces timestamp and exact body", () => {
  const timestamp = 1_700_000_000;
  const body = JSON.stringify(event);
  const header = `t=${timestamp},v1=${sign(secret, timestamp, body)}`;
  assert.equal(verifySignature(secret, header, body, timestamp), true);
  assert.equal(verifySignature(secret, header, body + " ", timestamp), false);
  assert.equal(verifySignature(secret, header, body, timestamp + 301), false);
});

test("provider-neutral usage envelopes aggregate valid values and ignore malformed metrics", () => {
  assert.deepEqual(parseProviderUsage('TASKFORGE_USAGE: {"inputTokens":12,"outputTokens":3,"costMicros":42,"toolCalls":2}\nnoise\nTASKFORGE_USAGE={"inputTokens":8}\nTASKFORGE_USAGE: secret'), { inputTokens: 20, outputTokens: 3, costMicros: 42, toolCalls: 2 });
});

test("configuration rejects non-loopback execution hosts", () => {
  assert.throws(() => loadConfig({ SMITHY_HOST: "0.0.0.0", SMITHY_PROVIDERS: "{}" }), /loopback/);
  assert.equal(loadConfig({ SMITHY_HOST: "127.0.0.1", SMITHY_PROVIDERS: "{}" }).host, "127.0.0.1");
  assert.throws(() => loadConfig({ SMITHY_CANCEL_SECRET: "too-short", SMITHY_PROVIDERS: "{}" }), /at least 32 characters/);
  assert.equal(loadConfig({ SMITHY_CANCEL_SECRET: "a".repeat(32), SMITHY_PROVIDERS: "{}" }).cancelSecret, "a".repeat(32));
  assert.equal(loadConfig({ SMITHY_HOST: "127.0.0.1", SMITHY_PREFLIGHT: "true", SMITHY_PROVIDERS: JSON.stringify({ codex: { cmd: "codex exec {prompt}", healthCmd: "codex login status", webhookSecret: "secret", apiToken: "token" } }) }).preflight, true);
  assert.equal(loadConfig({ SMITHY_PROVIDERS: "{}" }).sandbox.mode, "required");
  assert.deepEqual(loadConfig({ SMITHY_PROVIDERS: "{}" }).sandbox.networkAllow, []);
});

test("sandbox configuration validates allowlists and resource limits", () => {
  const sandbox = parseSandboxPolicy(JSON.stringify({
    readPaths: ["~/provider-config"], writePaths: ["/tmp/smithy-cache"],
    networkAllow: ["github.com:443"], environmentAllow: ["GH_CONFIG_DIR"],
    cpuSeconds: 60, memoryMb: 512, runtimeMs: 10_000, maxProcesses: 8, maxOutputBytes: 2_048,
  }), "/home/smithy");
  assert.deepEqual(sandbox.readPaths, ["/home/smithy/provider-config"]);
  assert.deepEqual(sandbox.networkAllow, ["github.com:443"]);
  assert.equal(sandbox.maxProcesses, 8);
  assert.throws(() => parseSandboxPolicy('{"readPaths":["/"]}'), /filesystem root/);
  assert.throws(() => parseSandboxPolicy('{"environmentAllow":["SMITHY_PROVIDERS"]}'), /cannot be inherited/);
  assert.throws(() => parseSandboxPolicy('{"networkAllow":["*","github.com:443"]}'), /wildcard/);
  assert.throws(() => parseSandboxPolicy('{"networkAllow":["github.com:99999"]}'), /host:port/);
  assert.throws(() => parseSandboxPolicy('{"memoryMb":1}'), /memoryMb/);
});

test("planning retains model access without publishing credentials or shared paths", () => {
  assert.throws(() => parsePlanningOutput("done"), /without submitting/);
  const policy = planningPolicy({ ...DISABLED_SANDBOX_POLICY, networkAllow: ["*"],
    environmentAllow: ["OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "CODEX_HOME", "CLAUDE_CODE_TMPDIR", "CUSTOM_CONFIG_DIR"],
    readPaths: ["/home/user"], writePaths: [process.cwd()] });
  assert.deepEqual(policy.networkAllow, ["*"]);
  assert.deepEqual(policy.environmentAllow, ["OPENAI_API_KEY"]);
  assert.deepEqual(policy.readPaths, []);
  assert.deepEqual(policy.writePaths, []);
});

test("planning rejects unknown programs and env options before staging", async () => {
  for (const cmd of ["other claude", "env NAME=x other codex", "env NAME=x"]) {
    await assert.rejects(preparePlanningLogin(cmd, [], "", {}), /Planning could not identify the provider.*claude, codex, cursor-agent/);
  }
  for (const cmd of ["env -i claude", "env -u HOME codex"]) {
    await assert.rejects(preparePlanningLogin(cmd, [], "", {}), /Unsupported env option/);
  }
});

test("provider env accepts only Git identity strings", () => {
  const load = (env: unknown) => loadConfig({ SMITHY_PROVIDERS: JSON.stringify({ claude: { ...provider, env } }) }).providers.claude!.env;
  const identity = { GIT_AUTHOR_NAME: "Test Agent", GIT_COMMITTER_EMAIL: "agent@example.org" };
  assert.deepEqual(load(identity), identity);
  for (const env of [null, [], { HOME: "x" }, { GIT_CONFIG: "x" }, { GIT_AUTHOR_NAME: 1 }, { GIT_AUTHOR_EMAIL: "x\ny" }]) {
    assert.throws(() => load(env), /claude.env/);
  }
});

test("planning stages only the selected provider login in its private home", async () => {
  const source = await mkdtemp(path.join(realpathSync(tmpdir()), "login-"));
  try {
    const home = path.join(source, "private");
    const allowed = [".claude.json", ".claude", ".codex", ".config/gh", ".gitconfig", ".ssh", ".netrc", ".git-credentials"]
      .map(name => path.join(source, name));
    for (const relative of [".claude.json", ".claude/settings.json", ".codex/auth.json", ".config/gh/hosts.yml", ".gitconfig"]) {
      const file = path.join(source, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "fixture");
    }
    const policy = planningPolicy({ ...DEFAULT_SANDBOX_POLICY, readPaths: [...allowed, path.join(source, "Library/Keychains"), "/Library/Keychains"] });
    assert.deepEqual(policy.readPaths, []);
    const invocation = await buildSandboxInvocation("claude", [], "/work/task", { ...policy, privateHome: home },
      { platform: "darwin", resolveExecutable: async name => "/usr/bin/" + name });
    const profile = invocation.args.join(" ");
    assert.ok(profile.includes(home));
    assert.doesNotMatch(profile, /\.config\/gh|\.gitconfig|\.ssh|\.netrc|\.git-credentials/);
    assert.doesNotMatch(profile, /mDNSResponder|"com.apple.trustd"/);
    const online = await buildSandboxInvocation("codex", [], "/work/task", { ...policy, networkAllow: ["*"], privateHome: home },
      { platform: "darwin", resolveExecutable: async name => "/usr/bin/" + name });
    const rules = online.args.join(" ");
    for (const compiled of [profile, rules]) {
      // Codex needs SecurityServer for HTTPS trust evaluation. The lookup grants no Keychain file reads.
      assert.ok(compiled.includes('(allow mach-lookup (global-name "com.apple.SecurityServer"))'));
      assert.ok(!compiled.includes(path.join(source, "Library/Keychains")));
      assert.doesNotMatch(compiled, /subpath "\/Library"|\/Library\/Keychains/);
      assert.match(compiled, /subpath "\/Library\/Frameworks"/);
    }
    assert.doesNotMatch(rules, /mDNSResponder/);
    const restricted = await buildSandboxInvocation("codex", [], "/work/task", { ...policy, networkAllow: ["example.org:443"], privateHome: home },
      { platform: "darwin", resolveExecutable: async name => "/usr/bin/" + name });
    assert.ok(restricted.args.join(" ").includes('(allow network-outbound (literal "/private/var/run/mDNSResponder"))'));
    assert.ok(rules.includes('(subpath "/Library/Developer/CommandLineTools")'));
    assert.ok(rules.includes('(allow mach-lookup (global-name "com.apple.trustd"))'));
    assert.doesNotMatch(rules, /\.config\/gh|\.gitconfig|\.ssh|\.netrc|\.git-credentials|\.codex|\.claude/);
    assert.deepEqual(rules.match(/allow file-write\* \(subpath "[^"]+"/g), ['allow file-write* (subpath "' + home + '"']);
    const config = { oauthAccount: { accountUuid: "fixture" }, hasCompletedOnboarding: true };
    const mcpServers = { github: { headers: { Authorization: "excluded" } } };
    await writeFile(path.join(source, ".claude.json"), JSON.stringify({ ...config, mcpServers, projects: { repo: { mcpServers } } }));
    const credentials = path.join(source, ".claude/.credentials.json");
    await writeFile(credentials, JSON.stringify({ claudeAiOauth: { accessToken: "fixture", refreshToken: "excluded" } }));
    const env: NodeJS.ProcessEnv = {};
    assert.match(await preparePlanningLogin("env GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=x@example.org claude -p {prompt}", allowed, home, env, source) ?? "", /--strict-mcp-config/);
    assert.deepEqual(JSON.parse(await readFile(path.join(home, ".claude.json"), "utf8")), config);
    assert.ok(env.CLAUDE_CODE_OAUTH_TOKEN === "fixture");
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
      assert.equal(env[key], home);
    }
    for (const relative of [".claude/.credentials.json", ".claude/settings.json", ".codex/auth.json", ".config/gh/hosts.yml", ".gitconfig"]) {
      assert.equal(existsSync(path.join(home, relative)), false);
    }
    await writeFile(credentials, JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 1 } }));
    await assert.rejects(preparePlanningLogin("claude", allowed, home, {}, source), /Renew this login/);
    const auth = { last_refresh: new Date().toISOString(), tokens: { access_token: "fixture", refresh_token: "excluded" } };
    for (const key of ["TMPDIR", "TMP", "TEMP", "CLAUDE_CODE_TMPDIR"]) assert.equal(env[key], path.join(home, "tmp"));
    assert.equal(statSync(env.TMPDIR!).mode & 0o777, 0o700);
    const alias = path.join(source, "alias");
    await symlink(source, alias);
    const configured = path.join(alias, ".codex-smithy");
    await mkdir(configured);
    const file = path.join(configured, "auth.json");
    await writeFile(file, JSON.stringify(auth));
    const command = "/usr/bin/env GIT_AUTHOR_NAME=test /opt/bin/codex exec --approve-for-me --json {prompt}";
    const isolated = command + " --disable apps --disable plugins";
    const keyHome = path.join(source, "api-key");
    const keyEnv: NodeJS.ProcessEnv = { CODEX_API_KEY: "fixture" };
    assert.equal(await preparePlanningLogin(command, [], keyHome, keyEnv, source), isolated);
    assert.equal(keyEnv.CODEX_HOME, path.join(keyHome, ".codex"));
    assert.equal(keyEnv.TMPDIR, path.join(keyHome, "tmp"));
    assert.ok(!keyEnv.CODEX_HOME.startsWith(keyEnv.TMPDIR + path.sep));
    assert.ok((await stat(keyEnv.CODEX_HOME)).isDirectory());
    assert.equal(await preparePlanningLogin(command, allowed, home, {}, source, { codexHome: configured, writePaths: [configured] }), isolated);
    const staged = JSON.parse(await readFile(path.join(home, ".codex/auth.json"), "utf8"));
    assert.deepEqual(staged.tokens, { access_token: "fixture", refresh_token: "" });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), auth);
    const linkedHome = path.join(source, "linked-home");
    await symlink(configured, linkedHome);
    await assert.rejects(preparePlanningLogin("codex", [linkedHome], keyHome, {}, source, { codexHome: linkedHome }), /real login directory/);
    const linkedFile = path.join(source, "linked-file");
    await mkdir(linkedFile);
    await symlink(file, path.join(linkedFile, "auth.json"));
    await preparePlanningLogin("codex", [linkedFile], keyHome, {}, source, { codexHome: linkedFile });
    assert.equal(existsSync(path.join(keyHome, ".codex/auth.json")), false);
    const expired = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
    await writeFile(file, JSON.stringify({ ...auth, tokens: { access_token: "a." + expired + ".b" } }));
    await assert.rejects(preparePlanningLogin("codex", [...allowed, file], home, {}, source, { codexHome: configured }), /Renew this login/);
    await writeFile(file, JSON.stringify({ ...auth, last_refresh: new Date(0).toISOString() }));
    await assert.rejects(preparePlanningLogin("codex", [...allowed, file], home, {}, source, { codexHome: configured }), /Renew this login/);
    const valid = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    await writeFile(file, JSON.stringify({ last_refresh: new Date(0).toISOString(), tokens: { ...auth.tokens, access_token: "a." + valid + ".b" } }));
    await preparePlanningLogin("codex", [file], home, {}, source, { codexHome: configured });
    const validLogin = JSON.parse(await readFile(path.join(home, ".codex/auth.json"), "utf8"));
    assert.equal(validLogin.tokens.access_token, "a." + valid + ".b");
    assert.equal(validLogin.tokens.refresh_token, "");
    await assert.rejects(preparePlanningLogin("cursor-agent", allowed, home, {}, source), /CURSOR_API_KEY.*environmentAllow/);
    await preparePlanningLogin("cursor-agent", allowed, home, { CURSOR_API_KEY: "fixture" }, source);
  } finally { await rm(source, { recursive: true, force: true }); }
});

test("planning rejects roots under system temp or the repository before creating them", () => {
  for (const base of [tmpdir(), process.cwd()]) {
    const root = path.join(base, "invalid-plan-" + process.pid);
    assert.throws(() => createPlanningHome(process.cwd(), root), /SMITHY_PLANNING_ROOT/);
    assert.equal(existsSync(root), false);
  }
});

test("planning reads tracked files but blocks repository and Git writes", async t => {
  // Linux applies RLIMIT_NPROC to the runner UID, including unrelated CI processes.
  const policy = planningPolicy({ ...DISABLED_SANDBOX_POLICY, maxProcesses: 512, networkAllow: ["*"], writePaths: [process.cwd()] });
  const cwd = await mkdtemp(path.join(process.cwd(), ".planning-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const home = createPlanningHome(cwd);
  t.after(() => rm(home, { recursive: true, force: true }));
  policy.privateHome = home;
  const env = providerEnvironment({ ...process.env, CLAUDE_CODE_TMPDIR: cwd, CODEX_HOME: cwd }, undefined,
    ["CLAUDE_CODE_TMPDIR", "CODEX_HOME"]);
  await preparePlanningLogin("codex", [], home, env, homedir(), { codexHome: cwd });
  assert.equal(env.CLAUDE_CODE_TMPDIR, path.join(home, "tmp"));
  assert.equal(env.CODEX_HOME, path.join(home, ".codex"));
  const run = (cmd: string) => executeCommand(cmd, "", cwd, 5000, undefined, undefined, env, policy);
  try {
    git("init", "-q");
    await writeFile(path.join(cwd, "tracked"), "original");
    git("add", "tracked");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
    const read = await run("/bin/cat tracked");
    const reason = read.error?.message ?? read.stderr;
    if (read.code !== 0 && !process.env.REQUIRE_PLAN_SANDBOX && /not installed|No supported sandbox|sandbox_apply|namespace|Operation not permitted/i.test(reason)) {
      return t.skip("Sandbox unavailable: " + reason);
    }
    assert.equal(read.code, 0, reason);
    assert.equal(read.stdout, "original");
    const write = await run(`/usr/bin/touch "${env.CODEX_HOME}/helper" "${env.CLAUDE_CODE_TMPDIR}/temp"`);
    assert.equal(write.code, 0, write.stderr);
    const version = await run("git --version");
    assert.equal(version.code, 0, version.stderr);
    for (const cmd of ['/bin/sh -c "echo changed > tracked"', "git update-ref refs/heads/blocked " + git("rev-parse", "HEAD")]) {
      const result = await run(cmd);
      assert.ok(result.code && result.code > 0, result.error?.message ?? result.stderr);
      assert.match(result.stderr, /permission denied|operation not permitted|read-only|not a git repository/i);
    }
    assert.equal(await readFile(path.join(cwd, "tracked"), "utf8"), "original");
    assert.equal(git("branch", "--list", "blocked"), "");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("planning understands structured provider responses", () => {
  const text = JSON.stringify({ summary: "Start with the route" });
  assert.equal(parsePlanningOutput(JSON.stringify({ result: "The parser scans for `{` first. " + text })).summary, "Start with the route");
  assert.equal(parsePlanningOutput(JSON.stringify({ result: text })).summary, "Start with the route");
  const message = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
  const fenced = "```json\n" + text + "\n```";
  for (const result of [fenced, "My approach: " + text, 'The parser scans for "{" first. ' + text, '{ unmatched " ' + text]) {
    assert.equal(parsePlanningOutput(JSON.stringify({ result })).summary, "Start with the route");
    assert.equal(parsePlanningOutput(message(result)).summary, "Start with the route");
  }
  const stream = [message('{"summary":"draft"}'), message("Exploring"), message(text), message("Done")].join("\n");
  assert.equal(parsePlanningOutput(stream).summary, "Start with the route");
});

test("planning mounts the repository read-only and excludes Git write grants while preserving networking", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    const invocation = await buildSandboxInvocation("provider", [], "/work/task", planningPolicy({ ...DISABLED_SANDBOX_POLICY, networkAllow: ["*"] }), {
      platform, resolveExecutable: async name => "/usr/bin/" + name, pathExists: async () => true,
      extraWritePaths: ["/repo/.git/refs"],
    });
    const args = invocation.args.join(" ");
    assert.match(args, /--share-net|network-outbound/);
    assert.doesNotMatch(args, /\/repo\/\.git\/refs/);
    if (platform === "linux") {
      assert.match(args, /--ro-bind \/work\/task \/work\/task/);
      assert.ok(!invocation.args.includes("--bind"));
    } else {
      assert.doesNotMatch(args, /allow file-write\* \(subpath/);
    }
  }
});

test("sandbox command compilation is backend-neutral and fails closed", async () => {
  const policy = { ...DEFAULT_SANDBOX_POLICY, networkAllow: ["github.com:443"], readPaths: ["/opt/provider-auth"], writePaths: ["/tmp/provider-cache"] };
  const mac = await buildSandboxInvocation("provider", ["run"], "/work/task", policy, {
    platform: "darwin",
    extraReadPaths: ["/repo/.git"], extraWritePaths: ["/repo/.git/objects"], denyWritePaths: ["/repo/.git/hooks", "/repo/.git/config"],
    resolveExecutable: async (name) => name === "provider" ? "/usr/bin/provider" : name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null,
  });
  assert.equal(mac.executable, "/bin/sh");
  assert.equal(mac.backend, "sandbox-exec");
  assert.match(mac.args.join(" "), /github\.com:443/);
  assert.match(mac.args.join(" "), /\/work\/task/);
  assert.match(mac.args.join(" "), /ulimit|smithy-limits/);
  assert.doesNotMatch(mac.args.join(" "), /\(allow process\*\)/);
  assert.match(mac.args.join(" "), /\(allow process-exec\)/);
  assert.match(mac.args.join(" "), /\(deny file-write\* .*\/repo\/\.git\/hooks/);

  const linux = await buildSandboxInvocation("provider", ["run"], "/work/task", { ...policy, networkAllow: ["*"] }, {
    platform: "linux", pathExists: async () => true,
    extraReadPaths: ["/repo/.git"], extraWritePaths: ["/repo/.git/objects"], denyWritePaths: ["/repo/.git/hooks"],
    resolveExecutable: async (name) => ({ provider: "/usr/bin/provider", bwrap: "/usr/bin/bwrap", prlimit: "/usr/bin/prlimit" })[name] ?? null,
  });
  assert.equal(linux.executable, "/usr/bin/prlimit");
  assert.equal(linux.backend, "bwrap");
  assert.ok(linux.args.includes("--share-net"));
  assert.ok(linux.args.includes(`--cpu=${policy.cpuSeconds}:${policy.cpuSeconds}`));
  assert.ok(linux.args.includes(`--as=${policy.memoryMb * 1024 * 1024}:${policy.memoryMb * 1024 * 1024}`));
  assert.ok(linux.args.includes(`--nproc=${policy.maxProcesses}:${policy.maxProcesses}`));
  const linuxArguments = linux.args.join("\0");
  assert.match(linuxArguments, /--ro-bind\0\/repo\/\.git\0\/repo\/\.git/);
  assert.match(linuxArguments, /--bind\0\/repo\/\.git\/objects\0\/repo\/\.git\/objects/);
  assert.doesNotMatch(linuxArguments, /--bind\0\/repo\/\.git\0\/repo\/\.git(?:\0|$)/);
  assert.match(linuxArguments, /--ro-bind\0\/repo\/\.git\/hooks\0\/repo\/\.git\/hooks/);
  await assert.rejects(buildSandboxInvocation("provider", [], "/work/task", policy, {
    platform: "linux", pathExists: async () => true,
    resolveExecutable: async (name) => ({ provider: "/usr/bin/provider", bwrap: "/usr/bin/bwrap", prlimit: "/usr/bin/prlimit" })[name] ?? null,
  }), /cannot enforce a host-level network allowlist/);
  await assert.rejects(buildSandboxInvocation("provider", [], "/work/task", policy, {
    platform: "darwin", resolveExecutable: async (name) => name === "provider" ? "/usr/bin/provider" : null,
  }), /not installed/);
});

test("provider preflight is optional, provider-neutral, and redacts diagnostics", async () => {
  const labels = ["claude", "codex", "cursor", "custom"];
  const providers = Object.fromEntries(labels.map((label) => [label, { cmd: `${label} {prompt}`, webhookSecret: "secret", apiToken: "tf_private" } ]));
  const commands: string[] = [];
  const execute = async (command: string) => { commands.push(command); return { code: 0, stdout: `${command} version 1`, stderr: "" }; };
  providers.claude!.cmd = "env GIT_AUTHOR_NAME=test claude -p {prompt}";
  const healthy = await runProviderPreflight(providers, execute as never);
  assert.deepEqual(healthy.map((result) => result.status), ["OK", "OK", "OK", "OK"]);
  assert.deepEqual(commands, ["claude --version", "codex --version", "cursor --version", "custom --version"]);
  assert.ok(healthy.every((result) => !result.message.includes("tf_private")));
  const missing = await checkProvider("codex", providers.codex!, async () => ({ code: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }) }) as never);
  assert.equal(missing.status, "MISSING");
  const unauthenticated = await checkProvider("claude", providers.claude!, async () => ({ code: 1, stdout: "", stderr: "Error: authentication required; token=tf_private" }) as never);
  assert.equal(unauthenticated.status, "UNAUTHENTICATED");
  assert.doesNotMatch(unauthenticated.message, /tf_private/);
  const denied = await checkProvider("cursor", providers.cursor!, async () => ({ code: null, stdout: "", stderr: "permission denied", error: Object.assign(new Error("permission denied"), { code: "EACCES" }) }) as never);
  assert.equal(denied.status, "PERMISSION_DENIED");
  const sandboxed = await checkProvider("custom", providers.custom!, async () => ({ code: null, stdout: "", stderr: "", error: new Error("backend unavailable token=tf_private"), policyViolation: "sandbox" }) as never);
  assert.equal(sandboxed.status, "FAILED");
  assert.match(sandboxed.message, /sandbox policy check failed/);
  assert.doesNotMatch(sandboxed.message, /tf_private/);
});

test("health endpoint runs on-demand checks even when startup preflight is disabled", async () => {
  const runner = { resume: async () => undefined, handle: async () => ({ status: 202, body: "{}" }) };
  const config = { host: "127.0.0.1", port: 0, apiUrl: "http://127.0.0.1:4000", dbPath: ":memory:", preflight: false, sandbox: { ...DISABLED_SANDBOX_POLICY }, providers: { claude: { cmd: `${process.execPath} {prompt}`, webhookSecret: "secret", apiToken: "tf_private" } } };
  const server = createSmithyServer(config, runner as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/health/providers`);
    assert.equal(response.status, 200);
    const body = await response.json() as { enabled: boolean; providers: Array<{ provider: string; status: string; message: string }> };
    assert.equal(body.enabled, true);
    assert.equal(body.providers[0]?.provider, "claude");
    assert.equal(body.providers[0]?.status, "OK");
    assert.doesNotMatch(JSON.stringify(body), /tf_private/);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

test("Smithy exposes the provider force-cycle endpoint", async () => {
  let received: { provider: string; signature?: string; body: string } | null = null;
  const runner = { resume: async () => undefined, handle: async () => ({ status: 202, body: "{}" }), cancel: () => false, forceCycle: async (providerLabel: string, headers: Record<string, string | undefined>, body: string) => { received = { provider: providerLabel, signature: headers["x-taskforge-signature"], body }; return { status: 202, body: JSON.stringify({ accepted: true }) }; } };
  const config = { host: "127.0.0.1", port: 0, apiUrl: "http://127.0.0.1:4000", dbPath: ":memory:", preflight: false, sandbox: { ...DISABLED_SANDBOX_POLICY }, providers: { claude: provider } };
  const server = createSmithyServer(config, runner as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/agents/claude/force-cycle`, { method: "POST", headers: { "X-TaskForge-Signature": "signed" }, body: JSON.stringify({ id: "force-1" }) });
    assert.equal(response.status, 202);
    assert.deepEqual(received, { provider: "claude", signature: "signed", body: JSON.stringify({ id: "force-1" }) });
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

test("Smithy cancellation requires a signed request and rejects browser-originated requests", async () => {
  const cancelSecret = "cancel-secret-for-tests-that-is-long-enough";
  let cancellations = 0;
  const runner = { resume: async () => undefined, handle: async () => ({ status: 202, body: "{}" }), cancel: (eventId: string) => { assert.equal(eventId, "event-cancel-auth"); cancellations += 1; return true; } };
  const config = { host: "127.0.0.1", port: 0, apiUrl: "http://127.0.0.1:4000", dbPath: ":memory:", preflight: false, cancelSecret, sandbox: { ...DISABLED_SANDBOX_POLICY }, providers: { claude: provider } };
  const server = createSmithyServer(config, runner as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}/jobs/event-cancel-auth/cancel`;
    const body = JSON.stringify({ eventId: "event-cancel-auth" });
    const unauthenticated = await fetch(url, { method: "POST", body });
    assert.equal(unauthenticated.status, 401);
    assert.equal(cancellations, 0);

    const browserRequest = await fetch(url, { method: "POST", headers: { Origin: "https://attacker.example", "Content-Type": "text/plain" }, body });
    assert.equal(browserRequest.status, 401);
    assert.equal(browserRequest.headers.get("access-control-allow-origin"), null);
    assert.equal(cancellations, 0);

    const badSignature = await fetch(url, { method: "POST", headers: { "X-TaskForge-Signature": "t=1,v1=00" }, body });
    assert.equal(badSignature.status, 401);
    assert.equal(cancellations, 0);

    const timestamp = Math.floor(Date.now() / 1000);
    const authorized = await fetch(url, { method: "POST", headers: { "X-TaskForge-Signature": `t=${timestamp},v1=${sign(cancelSecret, timestamp, body)}` }, body });
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), { cancelled: true, eventId: "event-cancel-auth" });
    assert.equal(cancellations, 1);
  } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});


test("editing a provider token in the configurator preserves Git identity", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "smithy-edit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, ".env");
  const env = { GIT_AUTHOR_NAME: "Review Agent", GIT_COMMITTER_NAME: "Review Agent" };
  await writeProviders(file, { claude: { cmd: "claude -p {prompt}", env, webhookSecret: "stub", apiToken: "old" } });

  const script = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const cli = spawn(process.execPath, ["--import", "tsx", script, "--file", file], { timeout: 10000 });
  const answers = ["e", "claude", "", "", "", "updated", "q"];
  // Wait for each readline question before sending its answer.
  let output = "";
  cli.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    if (output.endsWith(": ") && answers.length) {
      cli.stdin.write(answers.shift() + "\n");
      output = "";
    }
  });
  const [code] = await once(cli, "close");
  assert.equal(code, 0);
  const { claude } = await readProviders(file);
  assert.equal(claude?.apiToken, "updated");
  assert.deepEqual(claude?.env, env);
});

test("provider env updates preserve unrelated settings and support custom labels", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "smithy-env-"));
  const file = path.join(directory, ".env");
  try {
    await writeProviders(file, { claude: { cmd: "claude -p {prompt}", webhookSecret: "secret", apiToken: "token" } });
    const first = await readFile(file, "utf8");
    await writeProviders(file, { other: { cmd: "my-agent {prompt}", webhookSecret: "secret-2", apiToken: "token-2" } });
    const second = await readFile(file, "utf8");
    assert.match(first, /SMITHY_PROVIDERS=/);
    assert.match(second, /"other"/);
    assert.deepEqual(await readProviders(file), { other: { cmd: "my-agent {prompt}", webhookSecret: "secret-2", apiToken: "token-2" } });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("job store deduplicates events and survives status transitions", () => {
  const store = new MemoryJobStore();
  const first = store.accept("event-store", "claude", event.task.id, JSON.stringify(event));
  assert.equal(first.duplicate, false);
  assert.equal(store.accept("event-store", "claude", event.task.id, JSON.stringify(event)).duplicate, true);
  store.markRunning("event-store");
  store.setRunId("event-store", "run-store");
  assert.equal(store.pending()[0]?.status, "RUNNING");
  store.markComplete("event-store", "SUCCEEDED");
  assert.equal(store.pending().length, 0);
  store.markComplete("event-store", "FAILED");
  assert.equal(store.requeue("event-store"), true);
  assert.equal(store.pending()[0]?.status, "PENDING");
  store.cancel("event-store");
  assert.equal(store.pending().length, 0);
});

test("force-cycle authentication grants one retry of the exact failed event", async () => {
  const store = new MemoryJobStore();
  store.accept(event.id, "claude", event.task.id, JSON.stringify(event));
  store.markRunning(event.id);
  store.markComplete(event.id, "FAILED");
  let executions = 0;
  const api = { request: async (requestPath: string) => {
    if (requestPath.endsWith("/credential")) return runCredential;
    if (requestPath.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task };
    if (requestPath.endsWith("/runs")) return { run: { id: "forced-run" } };
    if (requestPath.endsWith("/findings")) return { findings: [] };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { executions += 1; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000, store);
  const body = JSON.stringify({ id: "force-request-1", taskId: event.task.id, eventId: event.id, priorCount: 6, newLimit: 7 });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.forceCycle("claude", { "x-taskforge-signature": "invalid" }, body)).status, 401);
  assert.equal((await runner.forceCycle("claude", headers, JSON.stringify({ ...JSON.parse(body), eventId: "unknown" }))).status, 401, "changing the signed body invalidates authentication");
  const missingBody = JSON.stringify({ ...JSON.parse(body), id: "force-missing", eventId: "unknown" });
  assert.equal((await runner.forceCycle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, missingBody)}` }, missingBody)).status, 404);
  const activeEvent = { ...event, id: "event-not-failed" };
  store.accept(activeEvent.id, "claude", activeEvent.task.id, JSON.stringify(activeEvent));
  const activeBody = JSON.stringify({ ...JSON.parse(body), id: "force-active", eventId: activeEvent.id });
  assert.equal((await runner.forceCycle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, activeBody)}` }, activeBody)).status, 409);
  assert.equal((await runner.forceCycle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(executions, 1);
  const duplicate = await runner.forceCycle("claude", headers, body);
  assert.match(duplicate.body, /"duplicate":true/);
  assert.equal(executions, 1);
});

test("SQLite job store persists dedupe and recovery state", async (t) => {
  let SqliteJobStore: typeof import("../src/store.js").SqliteJobStore;
  try { ({ SqliteJobStore } = await import("../src/store.js")); } catch { t.skip("better-sqlite3 is unavailable for this Node ABI"); return; }
  const directory = await mkdtemp(path.join(tmpdir(), "smithy-"));
  const file = path.join(directory, "jobs.sqlite");
  let first: InstanceType<typeof SqliteJobStore>;
  try { first = new SqliteJobStore(file); } catch { t.skip("better-sqlite3 is unavailable for this Node ABI"); await rm(directory, { recursive: true, force: true }); return; }
  first.accept("event-sqlite", "codex", event.task.id, JSON.stringify(event));
  first.markRunning("event-sqlite");
  first.setRunId("event-sqlite", "run-sqlite");
  first.close?.();
  const second = new SqliteJobStore(file);
  const duplicate = second.accept("event-sqlite", "codex", event.task.id, JSON.stringify(event));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.job.runId, "run-sqlite");
  assert.equal(second.pending()[0]?.status, "RUNNING");
  second.markComplete("event-sqlite", "FAILED");
  assert.equal(second.requeue("event-sqlite"), true);
  const concurrent = new SqliteJobStore(file);
  assert.equal(concurrent.accept("event-sqlite", "codex", event.task.id, JSON.stringify(event)).duplicate, true);
  assert.equal(concurrent.cancel("event-sqlite"), true);
  assert.equal(concurrent.pending().length, 0);
  concurrent.close?.();
  second.close?.();
  await rm(directory, { recursive: true, force: true });
});

test("command templates become argument arrays without shell execution", () => {
  const command = renderCommand("codex exec '{prompt}'", "quote; echo unsafe");
  assert.equal(command.executable, "codex");
  assert.deepEqual(command.args, ["exec", "quote; echo unsafe"]);
});

test("provider environments expose only allowed process values and the run credential", () => {
  const environment = providerEnvironment({
    PATH: "/usr/bin",
    HOME: "/tmp/provider-home",
    LANG: "en_US.UTF-8",
    SMITHY_PROVIDERS: "contains-webhook-and-api-secrets",
    TASKFORGE_TOKEN: "tf_long_lived",
    TASKFORGE_WEBHOOK_SECRET: "whsec_private",
    GH_TOKEN: "github-private",
    OPENAI_API_KEY: "provider-private",
    GH_CONFIG_DIR: "/tmp/gh-config",
  }, { token: "tfr_run_only", apiUrl: "http://127.0.0.1:4000", runId: "run-1", taskId: "task-1", projectId: "project-1" }, ["GH_CONFIG_DIR", "SMITHY_PROVIDERS", "TASKFORGE_WEBHOOK_SECRET"]);
  assert.deepEqual(environment, {
    PATH: "/usr/bin",
    HOME: "/tmp/provider-home",
    LANG: "en_US.UTF-8",
    GH_CONFIG_DIR: "/tmp/gh-config",
    TASKFORGE_TOKEN: "tfr_run_only",
    TASKFORGE_API_URL: "http://127.0.0.1:4000",
    TASKFORGE_RUN_ID: "run-1",
    TASKFORGE_TASK_ID: "task-1",
    TASKFORGE_PROJECT_ID: "project-1",
  });
});

test("provider output limits stop noisy processes with an explicit policy violation", async () => {
  const result = await executeCommand(`${process.execPath} -e "process.stdout.write('x'.repeat(4096)); setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 2_000, undefined, undefined, undefined, { ...DISABLED_SANDBOX_POLICY, maxOutputBytes: 1_024 });
  assert.equal(result.policyViolation, "output");
  assert.equal(Buffer.byteLength(result.stdout), 1_024);
  assert.match(result.error?.message ?? "", /1024-byte sandbox limit/);
});

test("provider memory, process, and runtime policies terminate the process group", async () => {
  const directInvocation = async (executable: string, args: string[]) => ({ executable, args, backend: "disabled" as const });
  const memory = await executeCommand(`${process.execPath} -e "setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 2_000, undefined, undefined, undefined, { ...DEFAULT_SANDBOX_POLICY, memoryMb: 64 }, { buildInvocation: directInvocation, processGroupUsage: async () => ({ processes: 1, memoryKb: 65 * 1024 }) });
  assert.equal(memory.policyViolation, "memory");
  const processes = await executeCommand(`${process.execPath} -e "setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 2_000, undefined, undefined, undefined, { ...DEFAULT_SANDBOX_POLICY, maxProcesses: 1 }, { buildInvocation: directInvocation, processGroupUsage: async () => ({ processes: 2, memoryKb: 1 }) });
  assert.equal(processes.policyViolation, "process");
  const runtime = await executeCommand(`${process.execPath} -e "setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 2_000, undefined, undefined, undefined, { ...DEFAULT_SANDBOX_POLICY, runtimeMs: 20 }, { buildInvocation: directInvocation, processGroupUsage: async () => ({ processes: 1, memoryKb: 1 }) });
  assert.equal(runtime.timedOut, true);
});

test("provider commands cannot hang on stdin and stream output", async () => {
  const output: string[] = [];
  const result = await executeCommand(
    `${process.execPath} -e "console.log('ready'); process.stdin.resume(); setTimeout(() => process.exit(0), 20)"`,
    "ignored",
    process.cwd(),
    2_000,
    (stream, chunk) => output.push(`${stream}:${chunk}`),
  );
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /ready/);
  assert.ok(output.some((chunk) => chunk.includes("stdout:ready")));
});

test("provider command timeout is explicit", async () => {
  const result = await executeCommand(`${process.execPath} -e "setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 20);
  assert.equal(result.code, null);
  assert.equal(result.timedOut, true);
});

test("provider command cancellation terminates the child", async () => {
  const controller = new AbortController();
  const resultPromise = executeCommand(`${process.execPath} -e "setTimeout(() => {}, 1000)"`, "ignored", process.cwd(), 2_000, undefined, controller.signal);
  controller.abort();
  const result = await resultPromise;
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
});

test("runner routes signed events, executes once, and deduplicates delivery", async () => {
  const calls: string[] = [];
  const bodies: Record<string, string> = {};
  const artifacts: Array<{ type: string; metadata?: { fingerprint?: string } }> = [];
  let providerEnv: NodeJS.ProcessEnv | undefined;
  const api = { request: async (path: string, init?: RequestInit) => { calls.push(path); bodies[path] = String(init?.body ?? ""); if (path.endsWith("/artifacts")) artifacts.push(JSON.parse(String(init?.body))); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; return path.endsWith("/runs") ? { run: { id: "run-1" } } : {}; } };
  const runner = new SmithyRunner({ claude: { ...provider, repo: process.cwd() } }, () => api as never, async (...args: unknown[]) => { providerEnv = args[6] as NodeJS.ProcessEnv; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify(event);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  assert.equal((await runner.handle("claude", headers, body)).body, JSON.stringify({ accepted: true, duplicate: true }));
  for (let attempt = 0; attempt < 50 && !calls.includes("/api/runs/run-1/complete"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(calls.includes(`/api/context?project=TAS&task=TAS-64`));
  assert.ok(calls.includes(`/api/tasks/${event.task.id}/runs`));
  assert.ok(calls.includes("/api/runs/run-1/claim"));
  assert.ok(calls.includes("/api/runs/run-1/credential"));
  assert.ok(calls.includes("/api/runs/run-1/usage"));
  // A fourth record lists changed files when this checkout is ahead of its base.
  assert.ok([3, 4].includes(calls.filter((path) => path === "/api/runs/run-1/artifacts").length));
  assert.match(artifacts.find((artifact) => artifact.type === "EXECUTION_ENVIRONMENT")?.metadata?.fingerprint ?? "", /^[0-9a-f]{64}$/);
  assert.ok(calls.includes("/api/runs/run-1/complete"));
  assert.equal(bodies["/api/runs/run-1/claim"], JSON.stringify({ leaseMs: 120000 }));
  assert.ok(calls.includes(`/api/tasks/${event.task.id}/agent-logs`));
  assert.equal(providerEnv?.TASKFORGE_TOKEN, "tfr_test_scoped");
  assert.equal(providerEnv?.SMITHY_PROVIDERS, undefined);
  assert.equal(providerEnv?.TASKFORGE_WEBHOOK_SECRET, undefined);
  assert.doesNotMatch(String((JSON.parse(bodies[`/api/tasks/${event.task.id}/updates`] ?? "{}") as { body?: string }).body), /Provider response/);
});

test("runner rejects unknown providers, bad signatures, and missing local commands", async () => {
  const calls: Array<{ path: string; body?: string }> = [];
  const api = { request: async (path: string, init?: RequestInit) => { calls.push({ path, body: String(init?.body ?? "") }); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; return path.endsWith("/runs") ? { run: { id: "run-failed" } } : {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: null, stdout: "", stderr: "", error: new Error("spawn ENOENT token=tf_private") }), () => 1_700_000_000_000);
  const body = JSON.stringify(event);
  assert.equal((await runner.handle("cursor", {}, body)).status, 404);
  assert.equal((await runner.handle("claude", {}, body)).status, 401);
  assert.match(redact("Authorization: Bearer tf_secret token=abc"), /REDACTED/);
  const signed = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", signed, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  const failed = calls.find((call) => call.path.endsWith("/complete"));
  assert.match(failed?.body ?? "", /FAILED/);
  assert.doesNotMatch(failed?.body ?? "", /tf_private/);
});

test("runner reports redacted publication authentication failures", async () => {
  let update = "";
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task };
    if (path.endsWith("/runs")) return { run: { id: "run-publish-auth" } };
    if (path.endsWith("/updates")) update = String(init?.body ?? "");
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: 1, stdout: "", stderr: "git push failed: authentication required token=tf_private" }), () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-publish-auth" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(update, /publication or authentication failed/);
  assert.doesNotMatch(update, /tf_private/);
});

test("runner reports sandbox violations with redacted actionable diagnostics", async () => {
  let activity = "";
  const api = { request: async (requestPath: string, init?: RequestInit) => {
    if (requestPath.endsWith("/credential")) return runCredential;
    if (requestPath.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task };
    if (requestPath.endsWith("/runs")) return { run: { id: "run-sandbox" } };
    if (requestPath.endsWith("/updates") || requestPath.endsWith("/agent-logs")) activity += String(init?.body ?? "");
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: null, stdout: "", stderr: "", error: new Error("denied token=tf_private"), policyViolation: "sandbox" as const }), () => 1_700_000_000_000);
  const sandboxEvent = { ...event, id: "event-sandbox" };
  const body = JSON.stringify(sandboxEvent);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(activity, /sandbox policy violation \(sandbox\)/i);
  assert.doesNotMatch(activity, /tf_private/);
  assert.match(activity, /\[REDACTED\]/);
});

test("runner ignores an out-of-order status event after the task has moved on", async () => {
  const calls: string[] = [];
  const api = { request: async (path: string) => { calls.push(path); if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["IN_PROGRESS", "IN_REVIEW"] }, task: { ...event.task, status: "IN_REVIEW" } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { throw new Error("must not execute"); }, () => 1_700_000_000_000);
  const stale = { ...event, event: "task.status_changed", task: { ...event.task, status: "IN_PROGRESS" } };
  const body = JSON.stringify(stale);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some((path) => path.includes("/api/context")));
  assert.equal(calls.some((path) => path.includes("/runs")), false);
});

test("runner processes a status event when context is still at the previous status", async () => {
  const calls: string[] = [];
  const api = { request: async (path: string) => { calls.push(path); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["IN_PROGRESS", "IN_REVIEW"] }, task: { ...event.task, status: "IN_PROGRESS" } }; return path.endsWith("/runs") ? { run: { id: "run-lagged" } } : {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: 0, stdout: "ok", stderr: "" }), () => 1_700_000_000_000);
  const valid = { ...event, event: "task.status_changed", previousStatus: "IN_PROGRESS", task: { ...event.task, status: "IN_REVIEW" } };
  const body = JSON.stringify(valid); const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.some((path) => path.endsWith("/runs")));
});

test("legacy projects do not interpret IN_PROGRESS as a fix run", async () => {
  const calls: string[] = [];
  const api = { request: async (path: string) => {
    calls.push(path);
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: { ...event.task, status: "IN_PROGRESS" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { throw new Error("must not execute"); }, () => 1_700_000_000_000);
  const statusEvent = { ...event, id: "event-legacy-in-progress", event: "task.status_changed", previousStatus: "TODO", task: { ...event.task, status: "IN_PROGRESS" } };
  const body = JSON.stringify(statusEvent);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((path) => path.endsWith("/runs")), false);
});

test("runner leaves task transitions to the assigned agent and explains the workflow", async () => {
  const statusUpdates: string[] = [];
  let prompt = "";
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["BACKLOG", "TODO", "IN_PROGRESS", "READY_FOR_REVIEW"] }, task: { ...event.task, status: "BACKLOG" } };
    if (path.includes("/api/tasks/") && init?.method === "PATCH") statusUpdates.push(String(init.body));
    if (path.endsWith("/runs")) return { run: { id: "run-backlog" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify(event);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statusUpdates, []);
  assert.match(prompt, /Smithy never changes the task status/);
  assert.match(prompt, /Branch: \(no branch configured\)/);
  assert.match(prompt, /Enabled workflow statuses: BACKLOG, TODO, IN_PROGRESS, READY_FOR_REVIEW/);
  assert.match(prompt, /PATCH \/api\/tasks\/00000000-0000-4000-8000-000000000064 with \{"status":"IN_PROGRESS","runId":"run-backlog"\}/);
  assert.match(prompt, /PATCH \/api\/tasks\/00000000-0000-4000-8000-000000000064 with \{"status":"READY_FOR_REVIEW","runId":"run-backlog"\}/);
  assert.match(prompt, /commit all changes, push the existing task branch/);
  assert.match(prompt, /PUT \/api\/runs\/run-backlog\/handoff/);
  assert.match(prompt, /Pull request details must be on the task before handoff.*refuses the handoff for review or re-review without one\. Always include the pull-request title/);
  assert.match(prompt, /POST a CHANGED_FILES artifact for the pushed head SHA to \/api\/runs\/run-backlog\/artifacts/);
  assert.match(prompt, /cannot be handed off or approved without visual proof/);
  assert.match(prompt, /If you cannot capture a screenshot, do not hand off\. Request input .* leave the task in progress/);
});

test("runner consumes the immutable context-pack version and redacts durable memory", async () => {
  let prompt = "";
  const calls: string[] = [];
  const api = { request: async (path: string) => {
    calls.push(path);
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["BACKLOG", "IN_PROGRESS", "READY_FOR_REVIEW"] }, task: { ...event.task, status: "BACKLOG" } };
    if (path.endsWith("/runs")) return { run: { id: "run-context-pack" } };
    if (path.endsWith("/context-pack")) return { contextPack: { version: 3, fingerprint: "b".repeat(64), content: {
      history: { decisions: [{ body: "Approved approach token=memory-secret" }], recentUpdates: [{ body: "Implementation is ready" }], findings: [], summary: { omittedSummary: "12 routine updates were summarized." } },
      dependencies: [{ projectKey: "TAS", number: 114, title: "Planning", status: "DONE", isBlocking: false }],
      attachments: [{ fileName: "evidence.txt", mimeType: "text/plain", size: 12, downloadUrl: "/api/attachments/attachment-1/download" }],
      repository: { guidanceFiles: ["AGENTS.md"], relevantFiles: ["src/context.ts"] },
    } } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-context-pack", task: { ...event.task, status: "BACKLOG" } });
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.includes("/api/runs/run-context-pack/context-pack"));
  assert.match(prompt, new RegExp(`Durable context pack: version 3; fingerprint ${"b".repeat(64)}`));
  assert.match(prompt, /TAS-114: Planning \(DONE\)/);
  assert.match(prompt, /evidence\.txt/);
  assert.match(prompt, /Historical context: Approved approach/);
  assert.doesNotMatch(prompt, /memory-secret/);
});

test("runner gives fix and re-review jobs focused, status-aware prompts", async () => {
  for (const [status, expected] of [["FIX_NEEDED", /existing branch/], ["RE_REVIEW", /previously reviewed/] ] as const) {
    let prompt = "";
    const api = { request: async (path: string) => {
      if (path.endsWith("/credential")) return runCredential;
      if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["IN_PROGRESS", "READY_FOR_REVIEW", "RE_REVIEW", "FIX_NEEDED"] }, task: { ...event.task, branch: "agent/tas-64-existing", status } };
      if (path.endsWith("/runs")) return { run: { id: `run-${status.toLowerCase()}` } };
      return {};
    } };
    const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
    const modeEvent = { ...event, id: `event-${status}`, event: "task.status_changed", task: { ...event.task, status, branch: "agent/tas-64-existing" } };
    const body = JSON.stringify(modeEvent); const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
    assert.equal((await runner.handle("claude", headers, body)).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(prompt, expected);
    assert.match(prompt, /\/api\/tasks\/00000000-0000-4000-8000-000000000064\/updates/);
    assert.match(prompt, /\/api\/tasks\/00000000-0000-4000-8000-000000000064\/agent-logs/);
    assert.match(prompt, /Enabled workflow statuses/);
    if (status === "FIX_NEEDED") {
      assert.match(prompt, /commit the fixes, push this same branch/);
      assert.match(prompt, /PUT \/api\/runs\/run-fix_needed\/handoff/);
    }
  }
});

test("review prompts include verified publication handoff context", async () => {
  let prompt = "";
  const api = { request: async (path: string) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["READY_FOR_REVIEW", "IN_REVIEW", "APPROVED"] }, task: { ...event.task, status: "READY_FOR_REVIEW", branch: "agent/published" } };
    if (path.endsWith("/runs")) return path.includes("/tasks/") ? { runs: [{ id: "run-review-published" }, { id: "run-publisher" }] } : { run: { id: "run-review-published" } };
    if (path.endsWith("/handoff")) return path.includes("run-publisher") ? { handoff: { status: "PUBLISHED", branch: "agent/published", headSha: "a".repeat(40), branchPublished: true, pullRequestUrl: "https://github.com/example/repo/pull/9", pullRequestState: "OPEN" } } : { handoff: null };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, value) => { prompt = value; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const review = { ...event, id: "event-review-published", event: "task.status_changed", runId: "run-review-published", previousStatus: "IN_PROGRESS", task: { ...event.task, status: "READY_FOR_REVIEW", branch: "agent/published" } };
  const body = JSON.stringify(review);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(prompt, /Canonical publication \(verified\)/);
  assert.match(prompt, new RegExp(`head SHA ${"a".repeat(40)}`));
  assert.match(prompt, /pull request https:\/\/github.com\/example\/repo\/pull\/9/);
});

test("runner uses the project workflow mapping and ignores ordinary updates", async () => {
  let prompt = "";
  const calls: string[] = [];
  let contextStatus = "QUEUE";
  const workflow = { implementationQueue: "QUEUE", implementationStart: "BUILDING", reviewHandoff: "HANDOFF", reviewStart: "REVIEWING", approved: "APPROVED", fixNeeded: "CHANGES", fixStart: "FIXING", reReview: "RECHECK" };
  const api = { request: async (path: string) => {
    if (path.endsWith("/credential")) return runCredential;
    calls.push(path);
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: Object.values(workflow), agentWorkflow: workflow }, task: { ...event.task, status: contextStatus, branch: "agent/custom" } };
    if (path.endsWith("/findings")) return { findings: [{ severity: "P2", disposition: "OPEN", title: "Review item", body: "Inspect this path." }] };
    if (path.endsWith("/runs")) return { run: { id: "run-custom" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const assigned = { ...event, id: "event-custom", task: { ...event.task, status: "QUEUE", branch: "agent/custom" } };
  const body = JSON.stringify(assigned);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(prompt, /status":"BUILDING/);
  assert.match(prompt, /status":"HANDOFF/);
  assert.match(prompt, /Branch: agent\/custom/);

  contextStatus = "HANDOFF";
  const review = { ...event, id: "event-custom-review", event: "task.status_changed", previousStatus: "BUILDING", task: { ...event.task, status: "HANDOFF", branch: "agent/custom" } };
  const reviewBody = JSON.stringify(review);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, reviewBody)}` }, reviewBody);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(prompt, /status":"REVIEWING/);
  assert.match(prompt, /Review findings:/);
  assert.match(prompt, /Review item/);

  const update = { ...event, id: "event-comment", event: "task.update_added", task: { ...event.task, status: "QUEUE" } };
  const updateBody = JSON.stringify(update);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, updateBody)}` }, updateBody);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((path) => path.endsWith("/runs")).length, 3);
});

test("runner executes the configured implementation-review-fix-re-review loop with correlated runs", async () => {
  const workflow = { implementationQueue: "TODO", implementationStart: "IN_PROGRESS", reviewHandoff: "READY_FOR_REVIEW", reviewStart: "IN_REVIEW", approved: "APPROVED", fixNeeded: "FIX_NEEDED", fixStart: "FIX_IN_PROGRESS", reReview: "RE_REVIEW" };
  const calls: Array<{ path: string; body?: string }> = [];
  const prompts: string[] = [];
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    calls.push({ path, body: String(init?.body ?? "") });
    if (path.includes("/api/context")) {
      return { project: { key: "TAS", availableStatuses: Object.values(workflow), agentWorkflow: workflow }, task: { ...event.task, status: currentStatus, branch: "agent/tas-83-loop" } };
    }
    return {};
  } };
  let currentStatus = "TODO";
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, prompt) => { prompts.push(prompt); return { code: 0, stdout: "fake provider ok", stderr: "" }; }, () => 1_700_000_000_000);
  const events = [
    { id: "loop-implementation", event: "task.assigned", status: "TODO", previousStatus: undefined, runId: "run-implementation" },
    { id: "loop-review", event: "task.status_changed", status: "READY_FOR_REVIEW", previousStatus: "IN_PROGRESS", runId: "run-review" },
    { id: "loop-fix", event: "task.status_changed", status: "FIX_NEEDED", previousStatus: "IN_REVIEW", runId: "run-fix" },
    { id: "loop-rereview", event: "task.status_changed", status: "RE_REVIEW", previousStatus: "FIX_IN_PROGRESS", runId: "run-rereview" },
  ];
  for (const item of events) {
    currentStatus = item.status;
    const body = JSON.stringify({ ...event, id: item.id, event: item.event, runId: item.runId, previousStatus: item.previousStatus, task: { ...event.task, status: item.status, branch: "agent/tas-83-loop" } });
    const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
    assert.equal((await runner.handle("claude", headers, body)).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(prompts.length, 4);
  assert.match(prompts[0]!, /implementation start/);
  assert.match(prompts[1]!, /review start/);
  assert.match(prompts[2]!, /fix start/);
  assert.match(prompts[3]!, /re-review start/);
  for (const [index, instructed] of [false, true, false, true].entries()) assert.equal(/"disposition":"ACCEPTED".*"headSha"/.test(prompts[index]!), instructed, "only reviewers are told how to accept a verified fix");
  assert.deepEqual(calls.filter((call) => call.path.endsWith("/claim")).map((call) => call.path.split("/").at(-2)), ["run-implementation", "run-review", "run-fix", "run-rereview"]);
  assert.equal(calls.filter((call) => call.path.endsWith("/runs") && call.body?.includes("kind")).length, 0, "webhook run IDs are reused rather than creating duplicate runs");
});

test("runner includes redacted findings in fix prompts and rejects invalid mappings visibly", async () => {
  let prompt = "";
  const workflow = { implementationQueue: "QUEUE", implementationStart: "BUILDING", reviewHandoff: "HANDOFF", reviewStart: "REVIEWING", approved: "APPROVED", fixNeeded: "CHANGES", fixStart: "FIXING", reReview: "RECHECK" };
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: Object.values(workflow), agentWorkflow: workflow }, task: { ...event.task, status: "CHANGES", branch: "agent/custom" } };
    if (path.endsWith("/findings")) return { findings: [{ severity: "P1", disposition: "OPEN", title: "Leaked token", body: "token=secret-value" }] };
    if (path.endsWith("/runs")) return { run: { id: "run-findings" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const fixEvent = { ...event, id: "event-findings", event: "task.status_changed", task: { ...event.task, status: "CHANGES", branch: "agent/custom" } };
  const body = JSON.stringify(fixEvent);
  assert.equal((await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(prompt, /Review findings:/);
  assert.match(prompt, /Leaked token/);
  assert.doesNotMatch(prompt, /secret-value/);

  let failure = "";
  const invalidApi = { request: async (path: string, init?: RequestInit) => {
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["QUEUE", "BUILDING"], agentWorkflow: { ...workflow, reviewHandoff: "HANDOFF" } }, task: { ...event.task, status: "QUEUE" } };
    if (path.endsWith("/updates")) { failure = String(init?.body ?? ""); return {}; }
    return {};
  } };
  const invalidRunner = new SmithyRunner({ claude: provider }, () => invalidApi as never, async () => { throw new Error("must not execute"); }, () => 1_700_000_000_000);
  const invalidBody = JSON.stringify({ ...event, id: "event-invalid-map", task: { ...event.task, status: "QUEUE" } });
  await invalidRunner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, invalidBody)}` }, invalidBody);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(failure, /Invalid project agent workflow mapping/);

  failure = "";
  const update = { ...event, id: "event-invalid-map-update", event: "task.update_added", task: { ...event.task, status: "QUEUE" } };
  const updateBody = JSON.stringify(update);
  await invalidRunner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, updateBody)}` }, updateBody);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failure, "", "ordinary updates remain inert even when a mapping is invalid");
});

test("runner fails closed when a fix run has no existing branch", async () => {
  const calls: Array<{ path: string; body?: string }> = [];
  const api = { request: async (path: string, init?: RequestInit) => {
    calls.push({ path, body: String(init?.body ?? "") });
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["FIX_NEEDED", "IN_PROGRESS"] }, task: { ...event.task, status: "FIX_NEEDED", branch: null } };
    return path.endsWith("/runs") ? { run: { id: "run-no-branch" } } : {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { throw new Error("must not execute"); }, () => 1_700_000_000_000);
  const fixEvent = { ...event, id: "event-fix-no-branch", event: "task.status_changed", task: { ...event.task, status: "FIX_NEEDED", branch: null } };
  const body = JSON.stringify(fixEvent); const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((call) => call.path.endsWith("/runs")), false);
  assert.match(calls.find((call) => call.path.endsWith("/updates"))?.body ?? "", /existing task branch/);
});

test("runner does not invent a transition when the workflow lacks semantic statuses", async () => {
  let prompt = "";
  const patches: string[] = [];
  const api = { request: async (path: string, init?: RequestInit) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO"] }, task: { ...event.task, status: "TODO" } };
    if (init?.method === "PATCH") patches.push(path);
    if (path.endsWith("/runs")) return { run: { id: "run-minimal" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => { prompt = commandPrompt; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify(event);
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  assert.equal((await runner.handle("claude", headers, body)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(patches, []);
  assert.match(prompt, /IN_PROGRESS is not enabled/);
  assert.match(prompt, /ask the operator if no suitable transition exists/);
  assert.match(prompt, /If a status PATCH returns 4xx/);
});

test("runner resumes a persisted pending job with the same event and run correlation", async () => {
  const store = new MemoryJobStore(); const accepted = store.accept("event-resume", "claude", event.task.id, JSON.stringify(event)); store.setRunId("event-resume", "run-existing");
  const calls: string[] = [];
  const api = { request: async (path: string) => { calls.push(path); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: 0, stdout: "ok", stderr: "" }), () => 1_700_000_000_000, store);
  await runner.resume(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted.job.runId, "run-existing");
  assert.ok(calls.includes("/api/runs/run-existing/claim"));
  assert.ok(calls.includes("/api/runs/run-existing/complete"));
});

test("replacing a planning event preserves the active delivery owner", async () => {
  const api = { request: () => new Promise(() => {}) };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, undefined, () => 1_700_000_000_000);
  const send = async (id: string, runKind?: string) => {
    const body = JSON.stringify({ ...event, id, runKind, runId: runKind ? id : undefined });
    const response = await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
    return JSON.parse(response.body);
  };
  await send("delivery", "IMPLEMENTATION");
  await send("plan-a", "PLAN");
  await send("plan-b", "PLAN");
  assert.equal((await send("duplicate")).activeEventId, "delivery");
});

for (const [signal, expected] of [
  ["", null],
  ["output", /output.*1024-byte sandbox limit.*Check the sandbox output limit/],
  ["authentication: Connection failed: error sending request", /Network unavailable in planning sandbox/],
  ["workspace routing discovery failed", /Network unavailable in planning sandbox/],
  ["TLS handshake failed", /Network unavailable in planning sandbox/],
  ['Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error"}}', /Authentication failed/],
  ["Invalid API key · Please run /login", /Authentication failed/],
  ["API Error: Unable to connect to API (ConnectionRefused)", /Network unavailable/],
  ["API Error: Connection error.", /Network unavailable/],
  ["stdout:Not logged in · Please run /login excluded", /Authentication failed/],
  ['stdout:{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"ECONNREFUSED"}}\n{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized"}}', /Authentication failed/],
  ['stdout:{"type":"error","message":"Connection failed"}\n{"type":"result","is_error":true,"api_error_status":401}', /Authentication failed/],
  ["HTTP 401", /Authentication failed/],
  ["not logged in", /Authentication failed/],
  ["authentication unauthorized", /Provider exited with code 1/],
  ["rate limit exceeded", /usage or rate limit/],
] as const) test(`planning isolates and removes the home after ${signal || "success"}`, async t => {
  const repo = await mkdtemp(path.join(tmpdir(), "repo-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  let home = "";
  const calls: Array<{ path: string; body: string }> = [];
  const api = { request: async (path: string, init?: RequestInit) => {
    calls.push({ path, body: String(init?.body ?? "") });
    if (path.endsWith("/claim")) return { run: { controlVersion: 1 } };
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO"] }, task: { ...event.task, criteria: [{ number: 1, text: "Keep exports" }] } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: { ...provider, repo, env: { GIT_AUTHOR_NAME: "Test Agent" } } }, () => api as never, async (_, prompt, cwd, _timeout, _log, _signal, env, policy) => {
    assert.equal(env?.GIT_AUTHOR_NAME, "Test Agent");
    assert.equal(cwd, repo);
    assert.equal(env?.TASKFORGE_TOKEN, undefined);
    assert.equal(policy?.readOnly, true);
    assert.ok(policy.privateHome && existsSync(policy.privateHome));
    home = policy.privateHome;
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.ok(!home.startsWith(realpathSync(tmpdir()) + path.sep));
    assert.deepEqual(policy.writePaths, []);
    assert.equal(env?.CLAUDE_CODE_TMPDIR, path.join(home, "tmp"));
    assert.equal(env?.HOME, policy.privateHome);
    assert.equal(env?.TMPDIR, path.join(home, "tmp"));
    assert.match(prompt, /Existing acceptance criteria: .*Keep exports/);
    assert.match(prompt, /acceptanceCriteria .*applicable subtask/);
    assert.doesNotMatch(prompt, /handoff|pull request|screenshot/i);
    if (signal && signal !== "output") {
      if (signal.startsWith("stdout:")) return { code: 1, stdout: signal.slice(7), stderr: "excluded" };
      const stderr = signal + ' {"login":"excluded"}';
      _log?.("stderr", stderr);
      return { code: 1, stdout: "", stderr };
    }
    if (signal) return { code: null, stdout: "", stderr: "", policyViolation: "output" as const,
      error: new Error("Provider output exceeded the 1024-byte sandbox limit token=excluded") };
    return { code: 0, stdout: JSON.stringify({ summary: "Inspect tests", requiresApproval: false }), stderr: "" };
  }, () => 1_700_000_000_000, undefined, async () => { throw new Error("unexpected worktree"); });
  const body = JSON.stringify({ ...event, runId: "plan-run", runKind: "PLAN" });
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(home && !existsSync(home));
  if (expected) {
    const failure = calls.find(call => call.path.endsWith("/complete"))!.body;
    assert.match(failure, expected);
    assert.doesNotMatch(JSON.stringify(calls), /excluded/);
    return assert.equal(calls.some(call => call.path.endsWith("/plans")), false);
  }
  assert.deepEqual(JSON.parse(calls.find(call => call.path.endsWith("/plans"))!.body), { sourceRunId: "plan-run", summary: "Inspect tests", requiresApproval: true });
  assert.equal(calls.some(call => /handoff|artifacts/.test(call.path)), false);
});

test("runner resumes an intervened run with operator input and fences callbacks by control version", async () => {
  let prompt = "";
  const calls: Array<{ path: string; body: string }> = [];
  const api = { request: async (requestPath: string, init?: RequestInit) => {
    calls.push({ path: requestPath, body: String(init?.body ?? "") });
    if (requestPath.endsWith("/claim")) return { run: { controlVersion: 7 } };
    if (requestPath.endsWith("/credential")) return runCredential;
    if (requestPath.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: { ...event.task, status: "IN_PROGRESS", branch: "agent/intervened" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, commandPrompt) => {
    prompt = commandPrompt;
    return { code: 0, stdout: "ok", stderr: "" };
  }, () => 1_700_000_000_000);
  const interventionEvent = { ...event, id: "event-answer", runId: "run-answer", runKind: "IMPLEMENTATION" as const, interventionAction: "ANSWER", operatorInput: "Use eu-west-1", task: { ...event.task, status: "IN_PROGRESS", branch: "agent/intervened" } };
  const body = JSON.stringify(interventionEvent);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(prompt, /Operator input: Use eu-west-1/);
  assert.match(prompt, /"action":"REQUEST_INPUT","controlVersion":7/);
  assert.equal(calls.some((call) => call.path.endsWith("/runs")), false, "the existing run is resumed rather than duplicated");
  assert.deepEqual(JSON.parse(calls.find((call) => call.path.endsWith("/complete"))!.body), { status: "SUCCEEDED", controlVersion: 7 });
});

test("an operator decision stops the stale worker without failure or recovery writes", async () => {
  const calls: Array<{ path: string; body: string }> = [];
  const api = { request: async (requestPath: string, init?: RequestInit) => {
    calls.push({ path: requestPath, body: String(init?.body ?? "") });
    if (requestPath.endsWith("/credential")) return runCredential;
    if (requestPath.endsWith("/claim")) return { run: { controlVersion: 4 } };
    if (requestPath.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: { ...event.task, status: "TODO", branch: "agent/waiting" } };
    if (requestPath.endsWith("/handoff") && init?.method === "PUT") throw new Error('TaskForge API returned HTTP 409: {"error":"Agent run control decision superseded this worker"}');
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => ({ code: 0, stdout: "waiting", stderr: "" }), () => 1_700_000_000_000);
  const controlled = { ...event, id: "event-control-superseded", runId: "run-control-superseded", runKind: "IMPLEMENTATION" as const, task: { ...event.task, status: "TODO", branch: "agent/waiting" } };
  const body = JSON.stringify(controlled);
  await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(calls.filter((call) => call.path.endsWith("/handoff") && call.body.includes('"status":"PENDING"')).length, 1);
  assert.equal(calls.some((call) => call.path.endsWith("/complete")), false);
  assert.equal(calls.some((call) => call.path.endsWith("/updates") && /run failed/i.test(call.body)), false);
});

test("runner only resumes stale RUNNING jobs after the lease window", async () => {
  const freshStore = new MemoryJobStore();
  const fresh = freshStore.accept("event-fresh-running", "claude", event.task.id, JSON.stringify(event)).job;
  freshStore.markRunning(fresh.eventId);
  let freshExecutions = 0;
  const api = { request: async (path: string) => { if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: "run-recovered" } }; return {}; } };
  const freshRunner = new SmithyRunner({ claude: provider }, () => api as never, async () => { freshExecutions += 1; return { code: 0, stdout: "", stderr: "" }; }, () => Date.parse(fresh.updatedAt) + 60_000, freshStore);
  await freshRunner.resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(freshExecutions, 0);

  const staleStore = new MemoryJobStore();
  const stale = staleStore.accept("event-stale-running", "claude", event.task.id, JSON.stringify(event)).job;
  staleStore.markRunning(stale.eventId);
  const staleUpdatedAt = Date.parse(stale.updatedAt);
  let staleExecutions = 0;
  const staleRunner = new SmithyRunner({ claude: provider }, () => api as never, async () => { staleExecutions += 1; return { code: 0, stdout: "", stderr: "" }; }, () => staleUpdatedAt + 120_001, staleStore);
  await staleRunner.resume();
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(staleExecutions, 1);
});

test("lease loss requeues a SQLite job and resumes the same run without terminal overwrite", async (t) => {
  let SqliteJobStore: typeof import("../src/store.js").SqliteJobStore;
  try { ({ SqliteJobStore } = await import("../src/store.js")); } catch { t.skip("better-sqlite3 is unavailable for this Node ABI"); return; }
  const directory = await mkdtemp(path.join(tmpdir(), "smithy-lease-recovery-"));
  let store: InstanceType<typeof SqliteJobStore>;
  try { store = new SqliteJobStore(path.join(directory, "jobs.sqlite")); } catch { t.skip("better-sqlite3 is unavailable for this Node ABI"); await rm(directory, { recursive: true, force: true }); return; }
  let executions = 0;
  let heartbeats = 0;
  let runCreates = 0;
  let completions = 0;
  const api = { request: async (path: string) => {
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task };
    if (path.endsWith("/runs")) { runCreates += 1; return { run: { id: "run-lease-recovery" } }; }
    if (path.endsWith("/heartbeat")) { heartbeats += 1; if (heartbeats === 1) throw new Error('TaskForge API returned HTTP 400: {"error":"Agent run lease is not owned by this actor"}'); return {}; }
    if (path.endsWith("/complete")) { completions += 1; return {}; }
    return {};
  } };
  const execute = async (_command: string, _prompt: string, _cwd: string, _timeout: unknown, _onChunk: unknown, signal?: AbortSignal) => {
    executions += 1;
    if (executions === 1) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    return { code: 0, stdout: "ok", stderr: "" };
  };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, execute as never, () => 1_700_000_000_000, store, undefined, 1);
  const body = JSON.stringify({ ...event, id: "event-lease-recovery" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  try {
    await runner.handle("claude", headers, body);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(executions, 2);
    assert.equal(runCreates, 1);
    assert.equal(completions, 1);
    assert.equal(store.pending().length, 0);
  } finally { store.close?.(); await rm(directory, { recursive: true, force: true }); }
});

test("runner replays a failed duplicate without creating a second run", async () => {
  let executions = 0;
  const calls: string[] = [];
  const api = { request: async (path: string) => { calls.push(path); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: "run-retry" } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { executions += 1; return executions === 1 ? { code: 1, stdout: "", stderr: "first failure" } : { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-retry" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  const retry = await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(retry.body, /\"retried\":true/);
  assert.equal(executions, 2);
  assert.equal(calls.filter((path) => path.endsWith("/runs")).length, 1);
  assert.equal(calls.filter((path) => path.endsWith("/complete")).length, 2);
});

test("runner bounds failed duplicate replays to three local attempts", async () => {
  let executions = 0;
  const api = { request: async (path: string) => { if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: "run-bounded" } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { executions += 1; return { code: 1, stdout: "", stderr: "failure" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-bounded" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  const exhausted = await runner.handle("claude", headers, body);
  assert.match(exhausted.body, /retryExhausted/);
  assert.equal(executions, 3);
});

test("runner prevents concurrent jobs for the same task", async () => {
  let executions = 0;
  let release!: () => void;
  const running = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  const api = { request: async (path: string) => { calls.push(path); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: `run-${calls.length}` } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { executions += 1; await running; return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const first = { ...event, id: "event-concurrent-1" };
  const second = { ...event, id: "event-concurrent-2" };
  const signed = (value: object) => { const body = JSON.stringify(value); return { body, headers: { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` } }; };
  await runner.handle("claude", signed(first).headers, signed(first).body);
  await new Promise((resolve) => setImmediate(resolve));
  await runner.handle("claude", signed(second).headers, signed(second).body);
  assert.equal(executions, 1);
  assert.equal(calls.filter((path) => path.endsWith("/runs")).length, 1);
  release();
  await new Promise((resolve) => setImmediate(resolve));
});

test("a structured intervention supersedes the active local job and resumes the same API run", async () => {
  const prompts: string[] = [];
  const calls: Array<{ path: string; body: string }> = [];
  let executions = 0;
  const api = { request: async (path: string, init?: RequestInit) => {
    calls.push({ path, body: String(init?.body ?? "") });
    if (path.endsWith("/credential")) return runCredential;
    if (path.endsWith("/claim")) return { run: { controlVersion: executions + 1 } };
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: { ...event.task, status: "TODO", branch: "agent/intervention" } };
    return {};
  } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (_command, prompt, _cwd, _timeout, _onChunk, signal?: AbortSignal) => {
    executions += 1;
    prompts.push(prompt);
    if (executions === 1) {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { code: null, stdout: "", stderr: "", cancelled: true };
    }
    return { code: 0, stdout: "resumed", stderr: "" };
  }, () => 1_700_000_000_000);
  const signed = (value: object) => { const body = JSON.stringify(value); return { body, headers: { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` } }; };
  const initial = { ...event, id: "event-intervention-initial", runId: "run-intervention", runKind: "IMPLEMENTATION" as const, task: { ...event.task, status: "TODO", branch: "agent/intervention" } };
  await runner.handle("claude", signed(initial).headers, signed(initial).body);
  await new Promise((resolve) => setImmediate(resolve));
  const answer = { ...initial, id: "event-intervention-answer", interventionAction: "ANSWER", operatorInput: "Use eu-west-1" };
  await runner.handle("claude", signed(answer).headers, signed(answer).body);
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(executions, 2);
  assert.match(prompts[1]!, /Operator input: Use eu-west-1/);
  assert.equal(calls.filter((call) => call.path.endsWith("/runs")).length, 0);
  assert.equal(calls.filter((call) => call.path.endsWith("/complete")).length, 1);
});

test("runner cancellation aborts the provider without a stale terminal overwrite", async () => {
  let signal!: AbortSignal;
  const calls: Array<{ path: string; body?: string }> = [];
  const api = { request: async (path: string, init?: RequestInit) => { calls.push({ path, body: String(init?.body ?? "") }); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: "run-cancel" } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async (...args: unknown[]) => {
    signal = args[5] as AbortSignal;
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { code: null, stdout: "", stderr: "", cancelled: true };
  }, () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-cancel" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(signal);
  assert.equal(runner.cancel("event-cancel"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.some((call) => call.path.endsWith("/complete")), false);
});

test("runner cancellation during worktree preparation prevents provider start", async () => {
  let executions = 0;
  let release!: () => void;
  const preparing = new Promise<void>((resolve) => { release = resolve; });
  const calls: Array<{ path: string; body?: string }> = [];
  const api = { request: async (path: string, init?: RequestInit) => { calls.push({ path, body: String(init?.body ?? "") }); if (path.endsWith("/credential")) return runCredential; if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"] }, task: event.task }; if (path.endsWith("/runs")) return { run: { id: "run-pre-cancel" } }; return {}; } };
  const runner = new SmithyRunner({ claude: provider }, () => api as never, async () => { executions += 1; return { code: 0, stdout: "", stderr: "" }; }, () => 1_700_000_000_000, new MemoryJobStore(), async () => { await preparing; return "/tmp/repo"; });
  const body = JSON.stringify({ ...event, id: "event-pre-cancel" });
  const headers = { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` };
  await runner.handle("claude", headers, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.cancel("event-pre-cancel"), true);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executions, 0);
});

async function runFix(config: object, claimedRun: object, modelEndpoint: () => unknown = () => ({})) {
  const commands: string[] = [];
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const api = { request: async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : {} });
    if (path.endsWith("/credential")) return runCredential;
    if (path.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["FIX_NEEDED"] }, task: { ...event.task, status: "FIX_NEEDED", branch: "agent/escalate" } };
    if (path.endsWith("/claim")) return { run: { controlVersion: 4, ...claimedRun } };
    if (path.endsWith("/model")) return modelEndpoint();
    return {};
  } };
  const runner = new SmithyRunner({ claude: { ...provider, ...config } }, () => api as never, async (command) => { commands.push(command); return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000);
  const body = JSON.stringify({ ...event, id: "event-escalated", event: "task.status_changed", previousStatus: "IN_REVIEW", runId: "run-fix", task: { ...event.task, status: "FIX_NEEDED", branch: "agent/escalate" } });
  assert.equal((await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body)).status, 202);
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  const last = (suffix: string) => calls.filter((call) => call.path.endsWith(suffix)).at(-1)?.body;
  return { commands, reported: last("/model"), usage: last("/usage"), completed: last("/complete") };
}

test("runner uses the command an operator configured for the requested model", async () => {
  const result = await runFix({ model: "cheap", models: { strong: "claude --strong -p {prompt}" } }, { requestedModel: "strong" });
  assert.deepEqual(result.commands, ["claude --strong -p {prompt}"]);
  assert.deepEqual(result.reported, { provider: "claude", model: "strong", controlVersion: 4 });
  assert.equal(result.usage?.model, "strong");
  assert.equal(result.completed?.status, "SUCCEEDED");
});

test("runner falls back to its default command when the requested model is not configured", async () => {
  for (const requestedModel of ["missing", "toString", "cheap"]) {
    const result = await runFix({ model: "cheap", models: { strong: "claude --strong -p {prompt}" } }, { requestedModel });
    assert.deepEqual(result.commands, ["claude -p {prompt}"], requestedModel);
    assert.deepEqual(result.reported, { provider: "claude", model: "cheap", controlVersion: 4 }, requestedModel);
    assert.equal(result.usage?.model, "cheap");
  }
  const unlabelled = await runFix({}, { requestedModel: "missing" });
  assert.deepEqual(unlabelled.reported, { provider: "claude", model: null, controlVersion: 4 });
});

test("runner without a requested model keeps its command and tolerates an API without model reporting", async () => {
  const result = await runFix({ model: "cheap" }, {}, () => { throw new Error("TaskForge API returned HTTP 404"); });
  assert.deepEqual(result.commands, ["claude -p {prompt}"]);
  assert.equal(result.completed?.status, "SUCCEEDED");
  assert.deepEqual((await runFix({}, {})).reported, { provider: "claude", model: null, controlVersion: 4 });
});

test("provider model commands are validated and survive reconfiguration", async () => {
  const base = { cmd: "claude -p {prompt}", webhookSecret: "secret", apiToken: "token" };
  const load = (models: unknown) => loadConfig({ SMITHY_PROVIDERS: JSON.stringify({ claude: { ...base, models } }) }).providers.claude!.models;
  assert.deepEqual(load({ strong: "claude --strong -p {prompt}" }), { strong: "claude --strong -p {prompt}" });
  assert.equal(load(undefined), undefined);
  for (const invalid of [[], "strong", { strong: "" }, { strong: 1 }, { "bad label": "claude" }]) assert.throws(() => load(invalid), /models/);
});

test("implementation runs record the branch's changed files and ask for visual proof", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "smithy-changed-files-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(repo, "App.tsx"), "old");
  await writeFile(path.join(repo, "Old.css"), "renamed content");
  git("add", "."); git("commit", "-qm", "base");
  git("remote", "add", "origin", repo);
  git("switch", "-qc", "agent/ui");
  await writeFile(path.join(repo, "App.tsx"), "new");
  await writeFile(path.join(repo, "New view.tsx"), "new");
  await rename(path.join(repo, "Old.css"), path.join(repo, "Renamed.css"));
  git("add", "."); git("commit", "-qm", "ui");
  const run = async (project: object, browser = false) => {
    const artifacts: Array<{ type: string; headSha: string; metadata: { files: string[]; added: string[] } }> = [];
    let prompt = ""; let done = false;
    const api = { request: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/artifacts")) artifacts.push(JSON.parse(String(init?.body)));
      if (url.endsWith("/claim") && "mergeTarget" in project && project.mergeTarget === "phase") return { run: { targetBase: "phase/tas-23" } };
      if (url.endsWith("/complete")) done = true;
      if (url.endsWith("/credential")) return runCredential;
      if (url.includes("/api/context")) return { project: { key: "TAS", availableStatuses: ["TODO", "IN_PROGRESS"], ...project }, task: event.task };
      return url.endsWith("/runs") ? { run: { id: "run-1" } } : {};
    } };
    const runner = new SmithyRunner({ claude: { ...provider, repo } }, () => api as never, async (...args: unknown[]) => { prompt = String(args[1]); return { code: 0, stdout: "ok", stderr: "" }; }, () => 1_700_000_000_000, undefined, undefined, undefined, undefined, { ...DEFAULT_SANDBOX_POLICY, browser });
    const body = JSON.stringify(event);
    await runner.handle("claude", { "x-taskforge-signature": `t=1700000000,v1=${sign(secret, 1700000000, body)}` }, body);
    for (let attempt = 0; attempt < 200 && !done; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return { changed: artifacts.filter((item) => item.type === "CHANGED_FILES"), prompt };
  };
  const { changed, prompt } = await run({ mergeTarget: "main" });
  assert.equal(changed.length, 1);
  assert.equal(changed[0]!.headSha, git("rev-parse", "HEAD").toString().trim());
  assert.deepEqual(changed[0]!.metadata, { files: ["App.tsx", "New view.tsx", "Old.css", "Renamed.css"], added: ["New view.tsx", "Renamed.css"] });
  assert.match(prompt, /"stage":"BEFORE"/);
  assert.match(prompt, /"stage":"AFTER"/);
  assert.doesNotMatch(prompt, /Screenshots are possible/);
  assert.match((await run({ mergeTarget: "main" }, true)).prompt, /Screenshots are possible.*\/api\/runs\/run-1\/artifacts.*"type":"SCREENSHOT"/);
  // A phase branch carries other tasks' changes, so a diff against main would blame this task for them.
  const phase = await run({ mergeTarget: "phase" });
  assert.equal(phase.changed.length, 0);
  assert.match(phase.prompt, /--base phase\/tas-23/);
  assert.deepEqual(git("rev-parse", "phase/tas-23"), git("rev-parse", "main"));
  git("branch", "-f", "phase/tas-23", "HEAD");
  await run({ mergeTarget: "phase" });
  assert.deepEqual(git("rev-parse", "phase/tas-23"), git("rev-parse", "HEAD"));
});

test("the macOS sandbox lets a command start but not read outside its grants", { skip: process.platform !== "darwin" }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "smithy-sandbox-"));
  try {
    const run = async (executable: string, ...args: string[]) => {
      const sandboxed = await buildSandboxInvocation(executable, args, cwd, DEFAULT_SANDBOX_POLICY);
      return spawnSync(sandboxed.executable, sandboxed.args, { cwd, encoding: "utf8", timeout: 15_000 });
    };
    const started = await run("/bin/echo", "started");
    assert.equal(started.signal, null);
    assert.equal(started.stdout.trim(), "started");
    assert.notEqual((await run("/bin/ls", homedir())).status, 0);
    assert.equal((await run("/bin/sh", "-c", "echo discarded > /dev/null")).status, 0);
    // macOS temp directories are symlinks, and the sandbox only sees the real path.
    assert.equal((await run("/bin/sh", "-c", 'echo kept > "$1/kept"', "sh", cwd)).status, 0);
    assert.equal((await run("/bin/sh", "-c", 'echo x > "$TMPDIR/smithy-sandbox-probe" && cat "$TMPDIR/smithy-sandbox-probe" && rm "$TMPDIR/smithy-sandbox-probe"')).status, 0);
    assert.notEqual((await run("/usr/bin/touch", path.join(homedir(), "smithy-sandbox-probe"))).status, 0);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

const BASE_MAC_PROFILE = '(version 1) (deny default) (allow process-exec) (allow process-fork) (allow signal (target self)) (allow sysctl-read) (allow mach-lookup (global-name "com.apple.cfprefsd.agent")) (allow mach-lookup (global-name "com.apple.SecurityServer")) (allow mach-lookup (global-name "com.apple.trustd.agent")) (allow mach-lookup (global-name "com.apple.system.logger")) (allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo")) (allow mach-lookup (global-name "com.apple.dnssd.service")) (allow file-read-metadata) (allow file-read* (literal "/")) (allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/tty") (literal "/dev/autofs_nowait") (literal "/dev/dtracehelper")) (allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")) (allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/work/tmp") (subpath "/opt/auth") (subpath "/work/task") (subpath "/private/etc") (subpath "/usr/local/bin") (subpath "/private/var/db/timezone")) (allow file-write* (subpath "/work/tmp") (subpath "/work/task")) (deny file-write* (literal "/repo/.git/hooks") (subpath "/repo/.git/hooks")) (allow network-outbound (remote tcp "github.com:443"))';

test("the browser setting changes the macOS profile only when it is on", async () => {
  const temporary = process.env.TMPDIR;
  process.env.TMPDIR = "/work/tmp";
  try {
    const profile = async (browser: boolean) => {
      const { args } = await buildSandboxInvocation("provider", [], "/work/task", { ...DEFAULT_SANDBOX_POLICY, networkAllow: ["github.com:443"], readPaths: ["/opt/auth"], browser }, { platform: "darwin", denyWritePaths: ["/repo/.git/hooks"], resolveExecutable: async (name) => `/usr/local/bin/${name}` });
      // Linux hosts resolve /bin and /sbin to /usr/bin and /usr/sbin and list both.
      return args[args.indexOf("-p") + 1]!.replace(' (subpath "/usr/bin")', "").replace(' (subpath "/usr/sbin")', "");
    };
    assert.equal(await profile(false), BASE_MAC_PROFILE);
    assert.equal(await profile(true), [BASE_MAC_PROFILE, ...MAC_BROWSER_RULES].join(" "));
    assert.doesNotMatch(MAC_BROWSER_RULES.join(" "), /file-|network|default|process/);
    // Every rule must name what it opens; a bare "(allow mach-lookup)" would open every service.
    for (const rule of MAC_BROWSER_RULES) assert.match(rule, /^\(allow [\w-]+ \(.+\)\)$/);
    assert.ok(MAC_BROWSER_RULES.includes(String.raw`(allow mach-lookup (global-name-regex #"^org\.chromium\.Chromium\.MachPortRendezvousServer\.[0-9]+$"))`));
  } finally { if (temporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temporary; }
});

test("the browser setting is off by default and grants only the Playwright browsers folder", async () => {
  const off = parseSandboxPolicy("{}", "/home/smithy", { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" });
  assert.equal(off.browser, false);
  assert.deepEqual([off.readPaths, off.environmentAllow], [[], []]);
  const on = parseSandboxPolicy('{"browser":true}', "/home/smithy", { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" });
  assert.deepEqual([on.readPaths, on.writePaths, on.environmentAllow], [["/opt/browsers"], [], ["PLAYWRIGHT_BROWSERS_PATH"]]);
  assert.equal(providerEnvironment({ PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" }, undefined, on.environmentAllow).PLAYWRIGHT_BROWSERS_PATH, "/opt/browsers");
  assert.equal(playwrightBrowsersPath({}, "darwin", "/Users/smithy"), "/Users/smithy/Library/Caches/ms-playwright");
  assert.equal(playwrightBrowsersPath({}, "linux", "/home/smithy"), "/home/smithy/.cache/ms-playwright");
  assert.deepEqual(parseSandboxPolicy('{"browser":true}', "/home/smithy", { PLAYWRIGHT_BROWSERS_PATH: "0" }).readPaths, []);
  assert.throws(() => parseSandboxPolicy('{"browser":true}', "/home/smithy", { PLAYWRIGHT_BROWSERS_PATH: "/" }), /filesystem root/);
  assert.throws(() => parseSandboxPolicy('{"browser":"yes"}'), /browser must be true or false/);
  await assert.rejects(buildSandboxInvocation("provider", [], "/work/task", { ...DEFAULT_SANDBOX_POLICY, browser: true }, { platform: "linux", pathExists: async () => true, resolveExecutable: async (name) => `/usr/bin/${name}` }), /browser is supported only by the macOS/);
});

test("the configurator setting keeps the rest of the sandbox policy", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "smithy-browser-env-"));
  const file = path.join(directory, ".env");
  try {
    await writeFile(file, "# keep\nSMITHY_SANDBOX_POLICY='{\"networkAllow\":[\"*\"]}'\nSMITHY_PORT=4500\n");
    assert.equal(await readSandboxBrowser(file), false);
    await writeSandboxBrowser(file, true);
    assert.equal(await readFile(file, "utf8"), "# keep\nSMITHY_SANDBOX_POLICY='{\"networkAllow\":[\"*\"],\"browser\":true}'\nSMITHY_PORT=4500\n");
    assert.equal(await readSandboxBrowser(file), true);
    await writeSandboxBrowser(file, false);
    assert.equal(await readSandboxBrowser(file), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the browser health check reports a real screenshot, a missing browser, and a crash", async () => {
  const browsers = await mkdtemp(path.join(tmpdir(), "smithy-browsers-"));
  const env = { PLAYWRIGHT_BROWSERS_PATH: browsers };
  const policy = { ...DEFAULT_SANDBOX_POLICY, browser: true };
  try {
    assert.equal(await checkBrowser(DISABLED_SANDBOX_POLICY), undefined);
    assert.equal((await checkBrowser(policy, undefined, env))?.status, "MISSING");
    for (const revision of ["999", "1234"]) {
      const build = path.join(browsers, `chromium_headless_shell-${revision}`, "chrome-headless-shell-mac-arm64");
      await mkdir(build, { recursive: true });
      await writeFile(path.join(build, "chrome-headless-shell"), "");
    }
    let started = "";
    const screenshot = async (command: string) => {
      const { executable, args } = renderCommand(command, "");
      started = executable;
      await writeFile(args.find((arg) => arg.startsWith("--screenshot="))!.slice("--screenshot=".length), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return { code: 0, stdout: "", stderr: "" };
    };
    const sandboxed = await checkBrowser(policy, screenshot as never, env);
    assert.equal(sandboxed?.status, "OK");
    assert.match(sandboxed!.message, /started in the sandbox/);
    assert.match(started, /chromium_headless_shell-1234/);
    const unsandboxed = await checkBrowser({ ...DISABLED_SANDBOX_POLICY, browser: true }, screenshot as never, env);
    assert.match(unsandboxed!.message, /without isolation, because the sandbox mode is disabled/);
    assert.doesNotMatch(unsandboxed!.message, /started in the sandbox/);
    const crashed = await checkBrowser(policy, (async () => ({ code: null, stdout: "", stderr: "Received signal 11 SEGV_ACCERR token=tf_private" })) as never, env);
    assert.equal(crashed?.status, "FAILED");
    assert.match(crashed!.message, /SEGV_ACCERR/);
    assert.doesNotMatch(crashed!.message, /tf_private/);
    assert.equal((await checkBrowser(policy, (async () => ({ code: 0, stdout: "", stderr: "" })) as never, env))?.status, "FAILED");
  } finally { await rm(browsers, { recursive: true, force: true }); }
});

// sandbox-exec cannot nest, so these two cannot run from inside a Smithy run.
const sandboxUnavailable = process.platform !== "darwin" ? "needs macOS"
  : spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status !== 0 ? "sandbox-exec cannot run here (already sandboxed)" : false;

test("with browser on, the macOS sandbox still refuses writes outside its paths", { skip: sandboxUnavailable }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "smithy-browser-writes-"));
  const outside = path.join(homedir(), `smithy-browser-probe-${process.pid}`);
  try {
    const touch = async (target: string) => {
      const sandboxed = await buildSandboxInvocation("/usr/bin/touch", [target], cwd, { ...DEFAULT_SANDBOX_POLICY, browser: true });
      return spawnSync(sandboxed.executable, sandboxed.args, { cwd, encoding: "utf8", timeout: 15_000 });
    };
    assert.equal((await touch(path.join(cwd, "allowed"))).status, 0);
    const refused = await touch(outside);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /not permitted/);
    assert.equal(existsSync(outside), false);
  } finally { await rm(cwd, { recursive: true, force: true }); await rm(outside, { force: true }); }
});

const playwright = createRequire(import.meta.url).resolve("@playwright/test");

/** Run code against Playwright's `chromium` in its own process, because Playwright reads the browsers folder once, on load. */
function runChromium(code: string, browsersPath?: string) {
  return spawnSync(process.execPath, ["-e", `const { chromium } = require(${JSON.stringify(playwright)}); ${code}`], { encoding: "utf8", timeout: 60_000, env: { ...process.env, ...(browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath } : {}) } });
}

/**
 * The executable chromium.launch() needs, when it is not installed. This launches rather than checking
 * chromium.executablePath(), which names the full browser while headless launches use the headless shell.
 * Any other launch failure returns null, so the screenshot test still runs and reports it.
 */
function missingBrowser(browsersPath?: string): string | null {
  const { stderr } = runChromium("chromium.launch().then((browser) => browser.close()).catch((error) => { console.error(error.message); process.exit(1); });", browsersPath);
  return /Executable doesn't exist at (.+)/.exec(stderr)?.[1] ?? null;
}

test("the screenshot test is skipped only when the headless shell is missing", async () => {
  const browsers = await mkdtemp(path.join(tmpdir(), "smithy-browser-layouts-"));
  const install = async (executable: string) => {
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  };
  try {
    const shell = missingBrowser(browsers);
    assert.ok(shell && shell.startsWith(browsers));
    // Like "playwright install --no-shell": the full browser alone does not serve chromium.launch().
    const fullBrowser = runChromium("console.log(chromium.executablePath());", browsers).stdout.trim();
    assert.ok(fullBrowser.startsWith(browsers));
    assert.notEqual(fullBrowser, shell);
    await install(fullBrowser);
    assert.equal(missingBrowser(browsers), shell);
    // Like "playwright install --only-shell". This shell fails to start, which must not count as missing.
    await rm(fullBrowser);
    await install(shell);
    assert.equal(missingBrowser(browsers), null);
  } finally { await rm(browsers, { recursive: true, force: true }); }
});

const browserUnavailable = sandboxUnavailable || (missingBrowser() ? "Playwright's headless Chromium is not installed" : false);

test("with browser on, sandboxed Playwright takes a screenshot", { skip: browserUnavailable }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "smithy-browser-shot-"));
  try {
    const repository = path.resolve(import.meta.dirname, "../../..");
    const policy = parseSandboxPolicy(JSON.stringify({ browser: true, readPaths: [repository, path.resolve(process.execPath, "../.."), "/opt/homebrew"] }));
    const script = path.join(cwd, "shot.cjs");
    await writeFile(script, `const { chromium } = require(${JSON.stringify(playwright)});
      (async () => { const browser = await chromium.launch(); const page = await browser.newPage(); await page.setContent("<h1>Hello</h1>"); await page.screenshot({ path: "shot.png" }); await browser.close(); })()
        .catch((error) => { console.error(error); process.exit(1); });`);
    const result = await executeCommand(`"${process.execPath}" "${script}"`, "", cwd, 60_000, undefined, undefined, providerEnvironment(process.env, undefined, policy.environmentAllow), policy);
    assert.equal(result.code, 0, result.error?.message ?? result.stderr);
    assert.equal((await readFile(path.join(cwd, "shot.png"))).subarray(1, 4).toString(), "PNG");
    assert.equal((await checkBrowser(policy))?.status, "OK");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

for (const provider of ["codex", "claude"]) test(`live macOS planning with ${provider}`, {
  skip: process.platform !== "darwin" || process.env.SMITHY_LIVE_PLANNING !== "1",
}, async t => {
  const base = parseSandboxPolicy(process.env.SMITHY_SANDBOX_POLICY);
  const cwd = await mkdtemp(path.join(tmpdir(), "planning-probe-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const home = createPlanningHome(cwd);
  t.after(() => rm(home, { recursive: true, force: true }));
  const policy = { ...planningPolicy(base), privateHome: home };
  const env = providerEnvironment(process.env, undefined, policy.environmentAllow);
  const template = provider === "codex" ? "codex exec --ephemeral --json --skip-git-repo-check {prompt}" : "claude -p {prompt}";
  const cmd = await preparePlanningLogin(template, base.readPaths, home, env, homedir(), { writePaths: base.writePaths });
  if (provider === "codex") {
    assert.ok(existsSync(path.join(home, ".codex/auth.json")), "Missing staged Codex login");
  }
  const { executable, args } = renderCommand(cmd ?? template, "Reply hi");
  const invocation = await buildSandboxInvocation(executable, args, cwd, policy, { env });
  const result = spawnSync(invocation.executable, invocation.args, {
    cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 90000,
  });
  assert.equal(result.status, 0, /sandbox_apply: Operation not permitted/.test(result.stderr)
    ? "Host refused sandbox startup" : "Planning probe failed");
  assert.ok(/\bhi\b/i.test(result.stdout), "Missing provider reply");
});
