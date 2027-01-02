import { validRule, type ProxyEndpoint } from "./proxy.js";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";

export type SandboxMode = "required" | "disabled";
export type SandboxBackend = "auto" | "sandbox-exec" | "bwrap";

export interface SandboxPolicy {
  mode: SandboxMode;
  readOnly?: boolean;
  privateHome?: string;
  backend: SandboxBackend;
  readPaths: string[];
  writePaths: string[];
  networkAllow: string[];
  environmentAllow: string[];
  /** Let providers run headless Chromium, e.g. through Playwright, for screenshots. */
  browser: boolean;
  cpuSeconds: number;
  memoryMb: number;
  runtimeMs: number;
  maxProcesses: number;
  maxOutputBytes: number;
}

export const DEFAULT_SANDBOX_POLICY: Readonly<SandboxPolicy> = Object.freeze({
  mode: "required",
  backend: "auto",
  readPaths: [],
  writePaths: [],
  // Network access is denied until an operator explicitly grants the provider
  // endpoints required by their delivery workflow.
  networkAllow: [],
  environmentAllow: [],
  browser: false,
  cpuSeconds: 30 * 60,
  memoryMb: 4_096,
  runtimeMs: 30 * 60_000,
  maxProcesses: 64,
  // Codex JSON events carry the full output of every command it runs.
  maxOutputBytes: 20 * 1024 * 1024,
});

export const DISABLED_SANDBOX_POLICY: Readonly<SandboxPolicy> = Object.freeze({
  ...DEFAULT_SANDBOX_POLICY,
  mode: "disabled",
});

export class SandboxPolicyError extends Error {
  constructor(readonly category: "configuration" | "backend" | "filesystem" | "network", message: string) {
    super(message);
    this.name = "SandboxPolicyError";
  }
}

const integer = (value: unknown, fallback: number, name: string, minimum: number, maximum: number) => {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw new SandboxPolicyError("configuration", `${name} must be an integer between ${minimum} and ${maximum}`);
  return number;
};

function strings(value: unknown, fallback: readonly string[], name: string) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new SandboxPolicyError("configuration", `${name} must be an array of non-empty strings`);
  return [...new Set(value.map((item) => item.trim()))];
}

function policyPath(value: string, home: string | undefined, name: string) {
  const expanded = value === "~" ? home : value.startsWith("~/") && home ? path.join(home, value.slice(2)) : value;
  if (!expanded || !path.isAbsolute(expanded)) throw new SandboxPolicyError("configuration", `${name} entries must be absolute paths (or start with ~/ when HOME is set)`);
  const normalized = path.resolve(expanded);
  if (normalized === path.parse(normalized).root) throw new SandboxPolicyError("configuration", `${name} cannot allow an entire filesystem root`);
  return normalized;
}

/** Where Playwright keeps its browsers, or null when they live in the project's node_modules ("0"). */
export function playwrightBrowsersPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = env.HOME): string | null {
  const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (configured === "0") return null;
  return policyPath(configured || (platform === "darwin" ? "~/Library/Caches/ms-playwright" : "~/.cache/ms-playwright"), home, "PLAYWRIGHT_BROWSERS_PATH");
}

export function parseSandboxPolicy(raw: string | undefined, home = process.env.HOME, env: NodeJS.ProcessEnv = process.env): SandboxPolicy {
  let value: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("must be an object");
      value = parsed as Record<string, unknown>;
    } catch (error) {
      throw new SandboxPolicyError("configuration", `SMITHY_SANDBOX_POLICY must be valid JSON: ${error instanceof Error ? error.message : "invalid value"}`);
    }
  }
  const mode = value.mode ?? DEFAULT_SANDBOX_POLICY.mode;
  if (mode !== "required" && mode !== "disabled") throw new SandboxPolicyError("configuration", "sandbox mode must be required or disabled");
  const backend = value.backend ?? DEFAULT_SANDBOX_POLICY.backend;
  if (backend !== "auto" && backend !== "sandbox-exec" && backend !== "bwrap") throw new SandboxPolicyError("configuration", "sandbox backend must be auto, sandbox-exec, or bwrap");
  const readPaths = strings(value.readPaths, DEFAULT_SANDBOX_POLICY.readPaths, "readPaths").map((entry) => policyPath(entry, home, "readPaths"));
  const writePaths = strings(value.writePaths, DEFAULT_SANDBOX_POLICY.writePaths, "writePaths").map((entry) => policyPath(entry, home, "writePaths"));
  const networkAllow = strings(value.networkAllow, DEFAULT_SANDBOX_POLICY.networkAllow, "networkAllow");
  if (networkAllow.includes("*") && networkAllow.length !== 1) throw new SandboxPolicyError("configuration", "networkAllow wildcard must be the only entry");
  if (networkAllow.some(entry => entry !== "*" && !validRule(entry))) throw new SandboxPolicyError("configuration", "networkAllow requires exact DNS host:port entries or known presets");
  const environmentAllow = strings(value.environmentAllow, DEFAULT_SANDBOX_POLICY.environmentAllow, "environmentAllow");
  if (environmentAllow.some((entry) => !/^[A-Z_][A-Z0-9_]*$/.test(entry))) throw new SandboxPolicyError("configuration", "environmentAllow entries must be uppercase environment variable names");
  if (environmentAllow.some((entry) => /^SMITHY_|^TASKFORGE_|WEBHOOK/i.test(entry))) throw new SandboxPolicyError("configuration", "Smithy, TaskForge, and webhook variables cannot be inherited by provider processes");
  const browser = value.browser ?? DEFAULT_SANDBOX_POLICY.browser;
  if (typeof browser !== "boolean") throw new SandboxPolicyError("configuration", "browser must be true or false");
  if (browser) {
    const browsersPath = playwrightBrowsersPath(env, process.platform, home);
    if (browsersPath && !readPaths.includes(browsersPath)) readPaths.push(browsersPath);
    if (!environmentAllow.includes("PLAYWRIGHT_BROWSERS_PATH")) environmentAllow.push("PLAYWRIGHT_BROWSERS_PATH");
  }
  return {
    mode,
    backend,
    readPaths,
    writePaths,
    networkAllow,
    environmentAllow,
    browser,
    cpuSeconds: integer(value.cpuSeconds, DEFAULT_SANDBOX_POLICY.cpuSeconds, "cpuSeconds", 1, 86_400),
    memoryMb: integer(value.memoryMb, DEFAULT_SANDBOX_POLICY.memoryMb, "memoryMb", 64, 131_072),
    runtimeMs: integer(value.runtimeMs, DEFAULT_SANDBOX_POLICY.runtimeMs, "runtimeMs", 1_000, 86_400_000),
    maxProcesses: integer(value.maxProcesses, DEFAULT_SANDBOX_POLICY.maxProcesses, "maxProcesses", 1, 4_096),
    maxOutputBytes: integer(value.maxOutputBytes, DEFAULT_SANDBOX_POLICY.maxOutputBytes, "maxOutputBytes", 1_024, 100 * 1024 * 1024),
  };
}

export interface SandboxInvocation {
  executable: string;
  args: string[];
  backend: Exclude<SandboxBackend, "auto"> | "disabled";
}

type InvocationOptions = {
  proxy?: ProxyEndpoint;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  extraReadPaths?: string[];
  extraWritePaths?: string[];
  denyWritePaths?: string[];
  resolveExecutable?: (executable: string) => Promise<string | null>;
  pathExists?: (candidate: string) => Promise<boolean>;
};

async function executableOnPath(executable: string, cwd: string, env: NodeJS.ProcessEnv) {
  const candidates = executable.includes(path.sep)
    ? [path.resolve(cwd, executable)]
    : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, executable));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return await realpath(candidate); } catch { /* keep searching */ }
  }
  return null;
}

const exists = async (candidate: string) => { try { await access(candidate); return true; } catch { return false; } };
const quote = (value: string) => JSON.stringify(value);
const uniquePaths = (values: string[]) => [...new Set(values.map((value) => path.resolve(value)))].sort((left, right) => left.length - right.length);

/** The macOS sandbox matches real paths, but /tmp and /var are symlinks; keep both spellings. */
const realPath = (value: string): string => {
  try { return realpathSync(value); }
  catch { const parent = path.dirname(value); return parent === value ? value : path.join(realPath(parent), path.basename(value)); }
};
const withRealPaths = (values: string[]) => uniquePaths(values.flatMap((value) => [value, realPath(path.resolve(value))]));

// Chromium names this service after its bundle ID and the browser's process ID.
const CHROMIUM_RENDEZVOUS = String.raw`(global-name-regex #"^org\.chromium\.Chromium\.MachPortRendezvousServer\.[0-9]+$")`;

/**
 * Extra macOS rules for headless Chromium, added only when `browser` is on.
 * None of them grants file or network access. This is the smallest set found
 * on macOS 15.8.1 (arm64); without any one of them, taking a screenshot fails.
 */
export const MAC_BROWSER_RULES: readonly string[] = [
  // The browser process publishes this service to hand Mach ports to its helper processes.
  `(allow mach-register ${CHROMIUM_RENDEZVOUS})`,
  // The helper processes look the service up when they start.
  `(allow mach-lookup ${CHROMIUM_RENDEZVOUS})`,
  // IOKit's power-management client, the only IOKit client Chromium needs here.
  '(allow iokit-open (iokit-user-client-class "RootDomainUserClient"))',
];

function macProfile(proxy: ProxyEndpoint | undefined, cwd: string, executable: string, policy: SandboxPolicy, extraReadPaths: string[], extraWritePaths: string[], denyWritePaths: string[]) {
  const writePaths = policy.readOnly ? (policy.privateHome ? [policy.privateHome] : []) : withRealPaths([cwd, process.env.TMPDIR ?? "/private/tmp", ...policy.writePaths, ...extraWritePaths]);
  // A recursive /Library grant would also expose the machine Keychain.
  const libraries = policy.readOnly ? ["/Library/Frameworks", "/Library/Apple/System/Library", "/Library/Developer/CommandLineTools"] : ["/Library"];
  const readPaths = withRealPaths([cwd, "/System", "/usr", "/bin", "/sbin", ...libraries, "/private/etc", "/private/var/db/timezone", path.dirname(executable), ...writePaths, ...policy.readPaths, ...extraReadPaths]);
  const deniedWrites = withRealPaths(denyWritePaths);
  const network = policy.networkAllow.length === 0
    ? []
    : policy.networkAllow[0] === "*"
      ? ["(allow network-outbound)"]
      : [ `(allow network-outbound (remote tcp "localhost:${proxy!.port}"))` ];
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    // Providers need preferences, trust, identity, logging, and DNS services;
    // avoid the unrestricted mach-lookup capability.
    ...["com.apple.cfprefsd.agent", "com.apple.SecurityServer", "com.apple.trustd.agent", "com.apple.system.logger", "com.apple.system.opendirectoryd.libinfo", ...(policy.networkAllow[0] === "*" ? ["com.apple.dnssd.service"] : [])]
      .map((service) => `(allow mach-lookup (global-name ${quote(service)}))`),
    "(allow file-read-metadata)",
    // macOS aborts every process that cannot read the root directory entry; this exposes only its listing.
    "(allow file-read* (literal \"/\"))",
    `(allow file-read* ${["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/autofs_nowait", "/dev/dtracehelper"].map((device) => `(literal ${quote(device)})`).join(" ")})`,
    `(allow file-write* ${["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"].map((device) => `(literal ${quote(device)})`).join(" ")})`,
    `(allow file-read* ${readPaths.map((entry) => `(subpath ${quote(entry)})`).join(" ")})`,
    ...(writePaths.length ? [`(allow file-write* ${writePaths.map((entry) => `(subpath ${quote(entry)})`).join(" ")})`] : []),
    ...deniedWrites.map((entry) => `(deny file-write* (literal ${quote(entry)}) (subpath ${quote(entry)}))`),
    ...(policy.readOnly ? withRealPaths([path.join(cwd, ".git"), ...extraReadPaths]).map(entry => `(deny file-read* (subpath ${quote(entry)}))`) : []),
    // Darwin resolver IPC and system certificate evaluation, without user Keychain access.
    ...(policy.readOnly && network.length ? [
      '(allow mach-lookup (global-name "com.apple.trustd"))',
    ] : []),
    ...network,
    ...(policy.browser ? MAC_BROWSER_RULES : []),
  ].join(" ");
}

export async function buildSandboxInvocation(executable: string, args: string[], cwd: string, policy: SandboxPolicy, options: InvocationOptions = {}): Promise<SandboxInvocation> {
  if (policy.mode === "disabled") return { executable, args, backend: "disabled" };
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolve = options.resolveExecutable ?? ((name: string) => executableOnPath(name, cwd, env));
  const pathExists = options.pathExists ?? exists;
  const providerExecutable = await resolve(executable);
  if (!providerExecutable) throw new SandboxPolicyError("backend", "Provider executable was not found before sandbox startup");
  const backend = policy.backend === "auto" ? (platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "bwrap" : null) : policy.backend;
  if (!backend || (backend === "sandbox-exec" && platform !== "darwin") || (backend === "bwrap" && platform !== "linux")) throw new SandboxPolicyError("backend", "No supported sandbox backend is available for this host");
  if (policy.browser && backend === "bwrap") throw new SandboxPolicyError("configuration", "browser is supported only by the macOS sandbox-exec backend; set browser to false on this host");
  const sandboxExecutable = await resolve(backend);
  if (!sandboxExecutable) throw new SandboxPolicyError("backend", `${backend} is required by the Smithy sandbox policy but is not installed`);
  const extraReadPaths = options.extraReadPaths ?? [];
  const extraWritePaths = options.extraWritePaths ?? [];
  const denyWritePaths = options.denyWritePaths ?? [];

  const filtered = policy.networkAllow.length > 0 && policy.networkAllow[0] !== "*";
  const proxy = options.proxy;
  if (filtered && (!proxy || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535)) {
    throw new SandboxPolicyError("network", "A running proxy is required for hostname filtering");
  }
  if (backend === "sandbox-exec") {
    const profile = macProfile(options.proxy, cwd, providerExecutable, policy, extraReadPaths, extraWritePaths, denyWritePaths);
    // Darwin cannot reliably lower RLIMIT_AS for processes using its shared
    // region. CPU is enforced here; aggregate memory/process limits are
    // enforced by executeCommand's process-group watchdog.
    const limitScript = "ulimit -t \"$1\" || exit 125; shift; exec \"$@\"";
    return {
      executable: "/bin/sh",
      args: ["-c", limitScript, "smithy-limits", String(policy.cpuSeconds), sandboxExecutable, "-p", profile, providerExecutable, ...args],
      backend,
    };
  }

  const prlimit = await resolve("prlimit");
  if (!prlimit) throw new SandboxPolicyError("backend", "prlimit is required by the Linux Smithy sandbox policy but is not installed");
  const systemPaths = (await Promise.all(["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"].map(async (candidate) => await pathExists(candidate) ? candidate : null))).filter((candidate): candidate is string => Boolean(candidate));
  const readPaths = uniquePaths([...(policy.readOnly ? [cwd] : []), ...systemPaths, path.dirname(providerExecutable), ...policy.readPaths, ...(policy.readOnly ? [] : extraReadPaths)]);
  const writePaths = policy.readOnly ? (policy.privateHome ? [policy.privateHome] : []) : uniquePaths([cwd, ...policy.writePaths, ...extraWritePaths]);
  const bwrapArgs = ["--die-with-parent", "--new-session", "--unshare-all", ...(policy.networkAllow[0] === "*" ? ["--share-net"] : []), "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"];
  const destinationDirectories = uniquePaths([...readPaths, ...writePaths].flatMap((entry) => {
    const values: string[] = [];
    for (let current = path.dirname(entry); current !== path.parse(current).root; current = path.dirname(current)) values.push(current);
    return values;
  }));
  for (const entry of destinationDirectories) bwrapArgs.push("--dir", entry);
  for (const entry of readPaths) bwrapArgs.push("--ro-bind", entry, entry);
  for (const entry of writePaths) bwrapArgs.push("--bind", entry, entry);
  if (policy.readOnly) {
    const git = path.join(cwd, ".git");
    if (await pathExists(path.join(git, "config"))) bwrapArgs.push("--tmpfs", git, "--remount-ro", git);
  } else {
    for (const entry of denyWritePaths) if (await pathExists(entry)) bwrapArgs.push("--ro-bind", entry, entry);
  }
  bwrapArgs.push("--chdir", cwd);
  if (filtered) {
    const relay = await resolve("socat");
    if (!relay || !proxy?.socket) throw new SandboxPolicyError("network", "Hostname filtering requires socat and a private proxy socket");
    // Only the relay is visible in the isolated network namespace.
    bwrapArgs.push("--ro-bind", proxy.socket, "/smithy.sock", "/bin/sh", "-c",
      '"$1" TCP4-LISTEN:3128,bind=127.0.0.1,fork UNIX-CONNECT:/smithy.sock & relay=$!; shift; ' +
      'until grep -q "0100007F:0C38 .* 0A " /proc/net/tcp; do kill -0 "$relay" || exit 125; sleep 0.01; done; exec "$@"',
      "smithy-network", relay);
  }
  bwrapArgs.push(providerExecutable, ...args);
  return {
    executable: prlimit,
    args: [`--cpu=${policy.cpuSeconds}:${policy.cpuSeconds}`, `--as=${policy.memoryMb * 1024 * 1024}:${policy.memoryMb * 1024 * 1024}`, `--nproc=${policy.maxProcesses}:${policy.maxProcesses}`, "--", sandboxExecutable, ...bwrapArgs],
    backend,
  };
}
