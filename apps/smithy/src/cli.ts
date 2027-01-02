import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import path from "node:path";
import { defaultEnvFile, readProviders, readSandboxBrowser, writeProviders, writeSandboxBrowser, type SmithyProviderValues } from "./env-file.js";
import { HEADLESS_PROVIDER_COMMANDS, upgradeHeadlessCommand } from "./config.js";

const labels = ["claude", "codex", "cursor", "other"] as const;
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function masked(value: string | undefined): string {
  return value ? `${value.slice(0, 3)}***` : "(not set)";
}

async function promptRequired(rl: ReturnType<typeof createInterface>, label: string, current?: string): Promise<string> {
  const answer = (await rl.question(`${label}${current ? ` [${current}]` : ""}: `)).trim();
  if (answer) return answer;
  if (current) return current;
  throw new Error(`${label} is required`);
}

async function configure(file: string): Promise<void> {
  const providers = await readProviders(file);
  const rl = createInterface({ input, output });
  try {
    console.log(`Smithy provider configuration: ${path.resolve(file)}`);
    while (true) {
      console.log("\nProviders:");
      const names = Object.keys(providers);
      if (!names.length) console.log("  (none)");
      for (const name of names) { const provider = providers[name]; if (provider) console.log(`  ${name} (apiToken ${masked(provider.apiToken)}, webhookSecret ${masked(provider.webhookSecret)})`); }
      const browser = await readSandboxBrowser(file);
      console.log(`Headless browser in the sandbox: ${browser ? "on" : "off"}`);
      const action = (await rl.question("\nChoose [a]dd/[e]dit, [r]emove, [b]rowser on/off, [q]uit: ")).trim().toLowerCase();
      if (action === "q" || action === "quit") break;
      if (action === "b" || action === "browser") {
        if (!browser) {
          console.log("This lets agents run headless Chromium for screenshots. On macOS it also opens Chromium's own Mach service, the IOKit power-management client and the Playwright browsers folder (read-only) to every agent command; write and network limits stay. It is not supported by the Linux sandbox.");
          if (!/^y(es)?$/i.test((await rl.question("Turn it on? [y/N]: ")).trim())) continue;
        }
        await writeSandboxBrowser(file, !browser);
        console.log(`Headless browser turned ${browser ? "off" : "on"}. Restart Smithy to apply it.`);
        continue;
      }
      if (action === "r" || action === "remove") {
        const name = (await rl.question("Provider label to remove: ")).trim();
        if (providers[name]) { delete providers[name]; await writeProviders(file, providers); console.log("Provider removed."); }
        else console.log("Provider not found.");
        continue;
      }
      if (action !== "a" && action !== "add" && action !== "e" && action !== "edit") continue;
      const selected = (await rl.question("Provider [claude/codex/cursor/other]: ")).trim().toLowerCase();
      const name = selected === "other" ? await promptRequired(rl, "Custom provider label") : selected;
      if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(name)) throw new Error("Provider label must start with a letter and contain only letters, numbers, '_' or '-'.");
      const current = providers[name];
      const cmd = current ? upgradeHeadlessCommand(name, current.cmd) : HEADLESS_PROVIDER_COMMANDS[name];
      if (current && cmd !== current.cmd) console.log("The command will be updated so Smithy can read token usage from the provider.");
      if (!cmd) {
        // Custom providers deliberately require an explicit operator-owned command.
        throw new Error("Command template (use {prompt}) is required for custom providers");
      }
      const repoAnswer = (await rl.question(`Fallback repository path${current?.repo ? ` [${current.repo}]` : " (optional)"}: `)).trim();
      const healthAnswer = (await rl.question(`Health check command${current?.healthCmd ? ` [${current.healthCmd}]` : " (optional; defaults to <command> --version)"}: `)).trim();
      const secret = await promptRequired(rl, "Webhook secret (blank keeps existing)", current?.webhookSecret);
      const token = await promptRequired(rl, "TaskForge API token (blank keeps existing)", current?.apiToken);
      const next: SmithyProviderValues = { ...(current?.inactivityMs !== undefined ? { inactivityMs: current.inactivityMs } : {}), ...(current?.model ? { model: current.model } : {}), ...(current?.models ? { models: current.models } : {}), cmd, webhookSecret: secret, apiToken: token };
      if (current?.env) next.env = current.env;
      if (healthAnswer || current?.healthCmd) next.healthCmd = healthAnswer || current?.healthCmd;
      if (repoAnswer || current?.repo) next.repo = repoAnswer || current?.repo;
      providers[name] = next;
      await writeProviders(file, providers);
      console.log(`Saved ${name} to ${path.resolve(file)}. Secrets were not printed.`);
    }
  } finally { rl.close(); }
}

const requestedFile = option(process.argv.slice(2), "--file") ?? option(process.argv.slice(2), "--config");
// npm workspace scripts run from apps/smithy; INIT_CWD preserves the directory
// from which the operator invoked npm, so repository-root paths still work.
const file = requestedFile && !path.isAbsolute(requestedFile) && process.env.INIT_CWD
  ? path.resolve(process.env.INIT_CWD, requestedFile)
  : requestedFile ?? defaultEnvFile();
configure(file).catch((error) => { console.error(error instanceof Error ? error.message : "Unable to configure Smithy"); process.exitCode = 1; });
