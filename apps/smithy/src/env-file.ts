import { access, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface SmithyProviderValues {
  cmd: string;
  inactivityMs?: number;
  model?: string;
  models?: Record<string, string>;
  env?: Record<string, string>;
  healthCmd?: string;
  webhookSecret: string;
  apiToken: string;
  repo?: string;
}

async function readSetting<T>(file: string, key: string): Promise<Record<string, T>> {
  try { await access(file); } catch { return {}; }
  const source = await readFile(file, "utf8");
  const match = source.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m"));
  if (!match) return {};
  const raw = (match[1] ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("must be an object");
    return value as Record<string, T>;
  } catch (error) {
    throw new Error(`${key} in ${file} is not valid JSON: ${error instanceof Error ? error.message : "invalid value"}`);
  }
}

/** Update only one JSON setting, preserving all other .env lines and comments. */
async function writeSetting(file: string, key: string, value: object): Promise<void> {
  let source = "";
  try { source = await readFile(file, "utf8"); } catch { /* create below */ }
  // Keep the value on one line and quote it so spaces in command templates survive dotenv parsing.
  const line = `${key}='${JSON.stringify(value).replaceAll("'", "\\'")}'`;
  const existing = new RegExp(`^\\s*${key}\\s*=.*$`, "m");
  if (existing.test(source)) source = source.replace(existing, () => line);
  else source = `${source.replace(/\s*$/, "")}${source ? "\n" : ""}${line}\n`;
  await writeFile(file, source, { encoding: "utf8", mode: 0o600 });
}

/** Read only the JSON provider setting, without logging or exposing credentials. */
export const readProviders = (file: string) => readSetting<SmithyProviderValues>(file, "SMITHY_PROVIDERS");

export const writeProviders = (file: string, providers: Record<string, SmithyProviderValues>) => writeSetting(file, "SMITHY_PROVIDERS", providers);

export const readSandboxBrowser = async (file: string) => (await readSetting<unknown>(file, "SMITHY_SANDBOX_POLICY")).browser === true;

/** Turn the sandbox's browser setting on or off, keeping the rest of the policy. */
export async function writeSandboxBrowser(file: string, browser: boolean): Promise<void> {
  await writeSetting(file, "SMITHY_SANDBOX_POLICY", { ...await readSetting<unknown>(file, "SMITHY_SANDBOX_POLICY"), browser });
}

export function defaultEnvFile(cwd = process.cwd()): string {
  return path.join(cwd, ".env");
}

/** Load a small dotenv subset without replacing values explicitly exported by the operator. */
export function loadEnvFile(file: string, target: NodeJS.ProcessEnv = process.env): boolean {
  if (!existsSync(file)) return false;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    const key = match?.[1];
    if (!key || target[key] !== undefined) continue;
    let value = match[2] ?? "";
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1);
    target[key] = value;
  }
  return true;
}
