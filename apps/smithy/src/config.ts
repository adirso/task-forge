import { parseSetup, type Setup } from "./setup.js";
import { parseSandboxPolicy, type SandboxPolicy } from "./sandbox.js";

/** Provider names are routing labels; only output parsing (provider-output.ts) knows provider formats. */
export type ProviderLabel = string;

/** Headless-safe defaults used by the configurator and integration matrix. */
export const HEADLESS_PROVIDER_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  claude: "claude -p --permission-mode auto --output-format json {prompt}",
  codex: "codex exec --approve-for-me --json {prompt}",
  cursor: "cursor-agent -p --force --trust --output-format json {prompt}",
});

/** Defaults from before Smithy read usage from provider output. */
const PREVIOUS_HEADLESS_COMMANDS: Readonly<Record<string, string>> = {
  claude: "claude -p --permission-mode auto {prompt}",
  codex: "codex exec --approve-for-me {prompt}",
  cursor: "cursor-agent -p --force --trust {prompt}",
};

/** Move an untouched earlier default to the current one; commands an operator changed are kept. */
export function upgradeHeadlessCommand(label: string, cmd: string) {
  return Object.hasOwn(PREVIOUS_HEADLESS_COMMANDS, label) && PREVIOUS_HEADLESS_COMMANDS[label] === cmd ? HEADLESS_PROVIDER_COMMANDS[label]! : cmd;
}

export interface ProviderConfig {
  env?: Record<string, string>;
  cmd: string;
  inactivityMs?: number;
  /** Stable provider model label used for usage aggregation. */
  model?: string;
  /** Commands for model labels a project may request, e.g. when it escalates a fix run. */
  models?: Record<string, string>;
  /** Optional operator-owned command used for authentication diagnostics. */
  healthCmd?: string;
  repo?: string;
  webhookSecret: string;
  apiToken: string;
}

export interface SmithyConfig {
  host: string;
  port: number;
  apiUrl: string;
  dbPath: string;
  preflight: boolean;
  cancelSecret?: string;
  setup?: Setup;
  sandbox: SandboxPolicy;
  providers: Record<ProviderLabel, ProviderConfig>;
}

function jsonObject(name: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const raw = env[name];
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("must be an object");
    return value as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${name} must be valid JSON: ${error instanceof Error ? error.message : "invalid value"}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SmithyConfig {
  const providerValues = jsonObject("SMITHY_PROVIDERS", env);
  const providers: Record<ProviderLabel, ProviderConfig> = {};
  for (const [label, raw] of Object.entries(providerValues)) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(label)) throw new Error(`SMITHY_PROVIDERS.${label} must be a safe provider label`);
    if (!raw) continue;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`SMITHY_PROVIDERS.${label} must be an object`);
    const value = raw as Record<string, unknown>;
    for (const field of ["cmd", "webhookSecret", "apiToken"] as const) if (typeof value[field] !== "string" || !value[field]) throw new Error(`SMITHY_PROVIDERS.${label}.${field} is required`);
    if (value.healthCmd !== undefined && (typeof value.healthCmd !== "string" || !value.healthCmd.trim())) throw new Error(`SMITHY_PROVIDERS.${label}.healthCmd must be a non-empty command when provided`);
    if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim() || value.model.length > 120)) throw new Error(`SMITHY_PROVIDERS.${label}.model must be a non-empty model label when provided`);
    if (value.models !== undefined && (typeof value.models !== "object" || value.models === null || Array.isArray(value.models) || Object.entries(value.models).some(([model, cmd]) => !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/.test(model) || typeof cmd !== "string" || !cmd.trim()))) throw new Error(`SMITHY_PROVIDERS.${label}.models must map model labels to non-empty commands when provided`);
    if (value.repo !== undefined && (typeof value.repo !== "string" || !value.repo)) throw new Error(`SMITHY_PROVIDERS.${label}.repo must be a non-empty path when provided`);
    const inactivityMs = value.inactivityMs;
    if (inactivityMs !== undefined && (typeof inactivityMs !== "number" || !Number.isInteger(inactivityMs) || inactivityMs < 0 || inactivityMs > 2_147_483_647)) {
      throw new Error(`SMITHY_PROVIDERS.${label}.inactivityMs must be an integer between 0 and 2147483647`);
    }
    if (value.env !== undefined && (!value.env || typeof value.env !== "object" || Array.isArray(value.env) ||
      Object.entries(value.env).some(([name, entry]) => !/^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/.test(name) ||
        typeof entry !== "string" || !entry.trim() || /[\0\r\n]/.test(entry)))) {
      throw new Error(`SMITHY_PROVIDERS.${label}.env must map Git author or committer names and emails to non-empty single-line strings`);
    }
    providers[label] = { ...(inactivityMs !== undefined ? { inactivityMs } : {}), ...(value.env ? { env: value.env as Record<string, string> } : {}), cmd: value.cmd as string, model: value.model as string | undefined, ...(value.models ? { models: value.models as Record<string, string> } : {}), healthCmd: value.healthCmd as string | undefined, repo: value.repo as string | undefined, webhookSecret: value.webhookSecret as string, apiToken: value.apiToken as string };
  }
  const host = env.SMITHY_HOST ?? "127.0.0.1";
  if (!(["127.0.0.1", "::1", "localhost"] as string[]).includes(host)) throw new Error("Smithy must bind to loopback; non-loopback SMITHY_HOST is not allowed");
  const cancelSecret = env.SMITHY_CANCEL_SECRET;
  if (cancelSecret !== undefined && cancelSecret.length < 32) throw new Error("SMITHY_CANCEL_SECRET must contain at least 32 characters");
  return { host, port: Number(env.SMITHY_PORT ?? 4500), apiUrl: (env.TASKFORGE_API_URL ?? "http://127.0.0.1:4000").replace(/\/$/, ""), dbPath: env.SMITHY_DB_PATH ?? "./data/smithy.sqlite", preflight: ["1", "true", "yes", "on"].includes((env.SMITHY_PREFLIGHT ?? "").toLowerCase()), cancelSecret, setup: parseSetup(env.SMITHY_WORKTREE_SETUP), sandbox: parseSandboxPolicy(env.SMITHY_SANDBOX_POLICY, env.HOME, env), providers };
}
