/**
 * TEMPORARY (TAS-155): find the smallest MAC_BROWSER_RULES on this Mac.
 * Run from a normal Terminal, not from inside a Smithy run, because sandbox-exec cannot nest:
 *   node --import tsx apps/smithy/scripts/narrow-browser-rules.mts
 * It only starts headless Chromium in sandboxes, reads the system sandbox log, and prints rules.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSandboxInvocation, MAC_BROWSER_RULES, parseSandboxPolicy } from "../src/sandbox.js";

const root = path.resolve(import.meta.dirname, "../../..");
const playwright = createRequire(path.join(root, "package.json")).resolve("@playwright/test");
const cwd = mkdtempSync(path.join(tmpdir(), "narrow-browser-"));
const policy = parseSandboxPolicy(JSON.stringify({ browser: true, readPaths: [root, "/opt/homebrew", path.resolve(process.execPath, "../..")] }));
const script = `const { chromium } = require(${JSON.stringify(playwright)});
(async () => { const b = await chromium.launch({ timeout: 15000 }); const p = await b.newPage();
await p.goto("data:text/html,<h1>Hello</h1><input type=date><canvas></canvas>"); await p.screenshot({ path: "shot.png" }); await b.close(); })()
.catch((e) => { console.error(String(e.message).split("\\n").slice(0, 12).join("\\n")); process.exit(1); });`;
const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\d{2,}/g, "[0-9]+");

async function launch(rules: string[]) {
  const sandboxed = await buildSandboxInvocation(process.execPath, ["-e", script], cwd, { ...policy, browser: false });
  const index = sandboxed.args.indexOf("-p") + 1;
  sandboxed.args[index] = [sandboxed.args[index], ...rules].join(" ");
  return spawnSync(sandboxed.executable, sandboxed.args, { cwd, encoding: "utf8", timeout: 40_000 });
}
async function works(rules: string[], tries = 3) {
  for (let attempt = 0; attempt < tries; attempt += 1) if ((await launch(rules)).status !== 0) return false;
  return true;
}
type Rules = Record<string, string[]>;
const flat = (rules: Rules) => Object.values(rules).flat();

try {
  if (spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status !== 0) throw new Error("sandbox-exec cannot run here. Use a normal Terminal outside Smithy.");
  const current: Rules = Object.fromEntries(MAC_BROWSER_RULES.map((rule) => [rule.match(/^\(allow ([\w-]+)/)![1]!, [rule]]));
  const first = await launch(flat(current));
  if (first.status !== 0) throw new Error(`Chromium fails even with every rule:\n${first.stderr.slice(0, 1_500)}`);

  const started = Math.floor(Date.now() / 1000) - 1;
  await launch(flat(current).map((rule) => rule.replace(/\)$/, " (with report))")));
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  const log = execFileSync("log", ["show", "--start", `@${started}`, "--style", "compact", "--info", "--debug", "--predicate", 'eventMessage CONTAINS "Sandbox: "'], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const used: Record<string, Set<string>> = {};
  for (const line of log.split("\n")) {
    const match = line.match(/Sandbox: (?:node|chrome-headless|headless_shell)[^ ]* allow (mach-lookup|mach-register|ipc-posix-shm|iokit-open)[\w-]* (\S+)/);
    if (match) (used[match[1]!] ??= new Set()).add(escape(match[2]!));
  }
  const filters: Record<string, string> = { "mach-lookup": "global-name-regex", "mach-register": "global-name-regex", "ipc-posix-shm": "ipc-posix-name-regex", "iokit-open": "iokit-user-client-class" };
  const named = (operation: string): string[] => operation === "system-socket"
    ? ["AF_SYSTEM", "AF_ROUTE"].map((domain) => `(allow system-socket (socket-domain ${domain}))`)
    : [...(used[operation] ?? [])].map((name) => operation === "iokit-open" ? `(allow iokit-open (iokit-user-client-class "${name.replaceAll("\\", "")}"))` : `(allow ${operation} (${filters[operation]} #"^${name}$"))`);

  const notes: string[] = [];
  for (const operation of Object.keys(current)) {
    if (await works(flat({ ...current, [operation]: [] }))) { current[operation] = []; notes.push(`${operation}: not needed`); continue; }
    const rules = named(operation);
    if (!rules.length || !await works(flat({ ...current, [operation]: rules }))) { notes.push(`${operation}: needed; the ${rules.length} named rules seen were not enough: ${rules.join(" ")}`); continue; }
    current[operation] = rules;
    for (const rule of rules) {
      const without = current[operation]!.filter((other) => other !== rule);
      if (await works(flat({ ...current, [operation]: without }))) current[operation] = without;
    }
    notes.push(`${operation}: ${current[operation]!.length} of ${rules.length} named rules needed`);
  }
  console.log(`\nmacOS ${execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()} ${process.arch}`);
  console.log(notes.join("\n"));
  console.log(`Final set works 5 of 5: ${await works(flat(current), 5)}\nRULES:\n${flat(current).join("\n")}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally { rmSync(cwd, { recursive: true, force: true }); }
