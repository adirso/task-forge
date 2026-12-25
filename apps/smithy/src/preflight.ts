import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderConfig, ProviderLabel } from "./config.js";
import { executeCommand, providerEnvironment, renderCommand, type CommandResult } from "./command.js";
import { redact } from "./security.js";
import { DISABLED_SANDBOX_POLICY, playwrightBrowsersPath, type SandboxPolicy } from "./sandbox.js";

export type ProviderHealthStatus = "OK" | "MISSING" | "UNAUTHENTICATED" | "PERMISSION_DENIED" | "FAILED";
export interface ProviderHealth {
  provider: ProviderLabel;
  status: ProviderHealthStatus;
  message: string;
  checkedAt: string;
}

function safeOutput(result: CommandResult): string {
  return redact(`${result.stderr}\n${result.stdout}`).replace(/\s+/g, " ").trim().slice(0, 240);
}

function diagnostic(result: CommandResult): { status: ProviderHealthStatus; message: string } {
  const errorCode = result.error && (result.error as NodeJS.ErrnoException).code;
  const output = safeOutput(result);
  if (result.policyViolation) return { status: "FAILED", message: `Provider sandbox policy check failed (${result.policyViolation}): ${redact((result.error?.message ?? output) || "execution was stopped").slice(0, 240)}` };
  if (errorCode === "ENOENT") return { status: "MISSING", message: "Provider command was not found. Install the configured binary or update its command template." };
  if (errorCode === "EACCES" || /permission denied|operation not permitted/i.test(output)) return { status: "PERMISSION_DENIED", message: "Provider command permission was denied. Check executable and repository permissions." };
  if (/unauthori[sz]ed|not authenticated|authentication required|login required|invalid (api )?key|invalid token|credential/i.test(output)) return { status: "UNAUTHENTICATED", message: `Provider authentication is missing or invalid${output ? `: ${output}` : ". Run the provider login flow and retry."}` };
  if (result.timedOut) return { status: "FAILED", message: "Provider health check timed out. Check the command and local provider installation." };
  return { status: "FAILED", message: `Provider health check failed${output ? `: ${output}` : ". Check the command template and local installation."}` };
}

export async function checkProvider(provider: ProviderLabel, config: ProviderConfig, execute = executeCommand, now = () => new Date().toISOString(), sandbox: SandboxPolicy = DISABLED_SANDBOX_POLICY): Promise<ProviderHealth> {
  let command: string;
  try {
    const executable = renderCommand(config.cmd, "").executable;
    command = config.healthCmd?.trim() || `${executable} --version`;
    renderCommand(command, "");
    const result = await execute(command, "", config.repo || process.cwd(), 10_000, undefined, undefined, providerEnvironment(process.env, undefined, sandbox.environmentAllow), sandbox);
    if (result.code === 0) return { provider, status: "OK", message: "Provider command is installed and responded successfully.", checkedAt: now() };
    const failure = diagnostic(result);
    return { provider, ...failure, checkedAt: now() };
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : "Invalid provider health command").slice(0, 240);
    return { provider, status: "FAILED", message: `Provider health check could not run: ${message}`, checkedAt: now() };
  }
}

export async function runProviderPreflight(providers: Partial<Record<ProviderLabel, ProviderConfig>>, execute = executeCommand, sandbox: SandboxPolicy = DISABLED_SANDBOX_POLICY): Promise<ProviderHealth[]> {
  return Promise.all(Object.entries(providers).map(([provider, config]) => config ? checkProvider(provider, config, execute, undefined, sandbox) : Promise.resolve({ provider, status: "FAILED" as const, message: "Provider configuration is empty.", checkedAt: new Date().toISOString() })));
}

export type BrowserHealth = Omit<ProviderHealth, "provider">;

/** The newest installed headless shell, which is what Playwright's chromium.launch() starts by default. */
async function findHeadlessShell(browsersPath: string): Promise<string | null> {
  const revision = (name: string) => Number(name.split("-")[1]);
  const installed = (await readdir(browsersPath)).filter((name) => /^chromium_headless_shell-\d+$/.test(name)).sort((left, right) => revision(right) - revision(left));
  for (const name of installed) {
    for (const build of await readdir(path.join(browsersPath, name), { withFileTypes: true })) {
      if (!build.isDirectory()) continue;
      const directory = path.join(browsersPath, name, build.name);
      const executable = (await readdir(directory)).find((file) => file === "chrome-headless-shell" || file === "headless_shell");
      if (executable) return path.join(directory, executable);
    }
  }
  return null;
}

/** Take a real screenshot under the sandbox policy, saying so when that policy is disabled. Returns undefined when the browser setting is off. */
export async function checkBrowser(sandbox: SandboxPolicy, execute = executeCommand, env: NodeJS.ProcessEnv = process.env): Promise<BrowserHealth | undefined> {
  if (!sandbox.browser) return undefined;
  const health = (status: ProviderHealthStatus, message: string): BrowserHealth => ({ status, message, checkedAt: new Date().toISOString() });
  let directory: string | undefined;
  try {
    const browsersPath = playwrightBrowsersPath(env);
    if (!browsersPath) return health("FAILED", "The browser cannot be checked when PLAYWRIGHT_BROWSERS_PATH is 0, because each project has its own copy.");
    const executable = await findHeadlessShell(browsersPath).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!executable) return health("MISSING", "No Playwright Chromium was found. Run: npx playwright install chromium");
    directory = await mkdtemp(path.join(tmpdir(), "smithy-browser-"));
    const screenshot = path.join(directory, "check.png");
    // Chromium's own sandbox cannot start inside sandbox-exec; Playwright turns it off by default too.
    const command = `"${executable}" --headless --no-sandbox --disable-breakpad --use-mock-keychain --no-first-run "--user-data-dir=${path.join(directory, "profile")}" "--screenshot=${screenshot}" about:blank`;
    const result = await execute(command, "", directory, 20_000, undefined, undefined, providerEnvironment(env, undefined, sandbox.environmentAllow), sandbox);
    const image = await readFile(screenshot).catch(() => null);
    if (result.code === 0 && image?.subarray(1, 4).toString() === "PNG") return health("OK", sandbox.mode === "disabled"
      ? "Headless Chromium took a screenshot without isolation, because the sandbox mode is disabled. This does not show that it works in the sandbox."
      : "Headless Chromium started in the sandbox and took a screenshot.");
    const detail = redact(result.error?.message ?? "") || safeOutput(result);
    return health("FAILED", `Headless Chromium could not take a screenshot${result.timedOut ? " in time" : ""}${detail ? `: ${detail.slice(0, 240)}` : "."}`);
  } catch (error) {
    return health("FAILED", `Browser check could not run: ${redact(error instanceof Error ? error.message : "unknown error").slice(0, 240)}`);
  } finally { if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined); }
}
