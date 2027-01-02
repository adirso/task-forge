/** Counters a provider reported. A missing key means "not reported", which is different from zero. */
export type ProviderUsage = { inputTokens?: number; outputTokens?: number; costMicros?: number; toolCalls?: number };

type Json = Record<string, unknown>;
const USAGE_KEYS = ["inputTokens", "outputTokens", "costMicros", "toolCalls"] as const;
// Newer Codex versions also emit a "tool_call" item around these; counting it would count the same action twice.
const CODEX_ACTIONS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);

export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const definedOnly = (usage: ProviderUsage): ProviderUsage => Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));

/** Input including cache tokens, for providers that report them separately. */
function inputWithCache(input: unknown, ...cached: unknown[]) {
  const base = count(input);
  return base === undefined ? undefined : cached.reduce<number>((sum, value) => sum + (count(value) ?? 0), base);
}

export function parseEvents(line: string): Json[] {
  const text = line.trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return [];
  try {
    const value: unknown = JSON.parse(text);
    return (Array.isArray(value) ? value : [value]).filter(isObject);
  } catch { return []; }
}

function envelopeUsage(output: string): ProviderUsage {
  const total: ProviderUsage = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^TASKFORGE_USAGE\s*[:=]\s*(\{.*\})\s*$/);
    if (!match) continue;
    try {
      const value = JSON.parse(match[1]!) as Json;
      for (const key of USAGE_KEYS) {
        const amount = value[key] === null || value[key] === undefined || value[key] === "" ? undefined : count(Number(value[key]));
        if (amount !== undefined) total[key] = (total[key] ?? 0) + amount;
      }
    } catch { /* Malformed optional provider metrics are ignored, never logged. */ }
  }
  return total;
}

function claudeUsage(event: Json): ProviderUsage {
  // `usage` leaves out subagents, so prefer the per-model totals.
  const models = isObject(event.modelUsage) ? Object.values(event.modelUsage).filter(isObject) : [];
  const usage: ProviderUsage = {};
  for (const model of models) {
    const input = inputWithCache(model.inputTokens, model.cacheReadInputTokens, model.cacheCreationInputTokens);
    const output = count(model.outputTokens);
    if (input !== undefined) usage.inputTokens = (usage.inputTokens ?? 0) + input;
    if (output !== undefined) usage.outputTokens = (usage.outputTokens ?? 0) + output;
  }
  if (!models.length && isObject(event.usage)) {
    usage.inputTokens = inputWithCache(event.usage.input_tokens, event.usage.cache_read_input_tokens, event.usage.cache_creation_input_tokens);
    usage.outputTokens = count(event.usage.output_tokens);
  }
  const priced = models.every((model) => model.costBasis !== "unknown");
  if (priced && typeof event.total_cost_usd === "number") usage.costMicros = count(Math.round(event.total_cost_usd * 1_000_000));
  return usage;
}

function nativeUsage(output: string): ProviderUsage {
  let usage: ProviderUsage = {};
  let codex = false;
  let actions = 0;
  for (const line of output.split(/\r?\n/)) for (const event of parseEvents(line)) {
    // Every provider reports running totals, so the last report replaces earlier ones.
    if (event.type === "result" && ("modelUsage" in event || "total_cost_usd" in event)) usage = claudeUsage(event);
    else if (event.type === "result" && isObject(event.usage)) usage = { inputTokens: inputWithCache(event.usage.inputTokens, event.usage.cacheReadTokens, event.usage.cacheWriteTokens), outputTokens: count(event.usage.outputTokens) };
    else if (event.type === "turn.completed" && isObject(event.usage)) {
      codex = true;
      // Codex already includes cached tokens in input and reasoning tokens in output.
      usage = { inputTokens: count(event.usage.input_tokens), outputTokens: count(event.usage.output_tokens) };
    } else if (event.type === "item.completed" && isObject(event.item) && CODEX_ACTIONS.has(String(event.item.type))) actions += 1;
  }
  return definedOnly(codex ? { ...usage, toolCalls: actions } : usage);
}

/** Explicit TASKFORGE_USAGE lines win over the provider's own report, so one run is never counted twice. */
export function parseProviderUsage(stdout: string, stderr = ""): ProviderUsage {
  const reported = envelopeUsage(`${stdout}\n${stderr}`);
  return Object.keys(reported).length ? reported : nativeUsage(stdout);
}

/** Readable text for a provider event, "" for events with nothing to show, or null when the format is not known. */
function eventText(event: Json): string | null {
  if (["heartbeat", "ping", "keepalive", "usage", "token_count"].includes(String(event.type))) return "";
  if (event.type === "result" && "usage" in event && !("result" in event)) return "";
  if (event.type === "result" && "result" in event) return typeof event.result === "string" ? event.result : `Provider finished: ${String(event.subtype ?? "no result")}`;
  if (event.type === "turn.failed" && isObject(event.error)) return String(event.error.message ?? "Provider turn failed");
  if (event.type === "error" && typeof event.message === "string") return event.message;
  if (event.type === "item.completed" && isObject(event.item)) {
    if (typeof event.item.text === "string" && event.item.type === "agent_message") return event.item.text;
    if (event.item.type === "command_execution") return `Ran ${String(event.item.command ?? "command")} (exit ${String(event.item.exit_code ?? "unknown")})`;
    if (CODEX_ACTIONS.has(String(event.item.type))) return `Completed ${event.item.type}`;
    return "";
  }
  return typeof event.type === "string" && /^(?:thread|turn|item)\./.test(event.type) ? "" : null;
}

/** Turn provider JSON events back into readable log entries; any other output passes through unchanged. */
export function createLogFormatter(
  log: (text: string) => void,
  action?: (key: string | null) => void,
  commandState?: (id: string, completed: boolean) => void,
) {
  let pending = "";
  const emit = (text: string) => {
    let plain = "";
    const flushPlain = () => { if (plain) log(plain); plain = ""; };
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (/^\s*TASKFORGE_USAGE\s*[:=]/.test(line)) continue;
      const events = parseEvents(line);
      const texts = events.map(eventText);
      if (!events.length || texts.every((value) => value === null)) { plain += line; continue; }
      flushPlain();
      events.forEach((event, index) => {
        const value = texts[index];
        if (isObject(event.item) && ["item.started", "item.updated", "item.completed"].includes(String(event.type))) {
          const item = event.item;
          if (item.type === "command_execution") {
            commandState?.(String(item.id ?? item.command ?? ""), event.type === "item.completed");
          }
          // Record progress without persisting reasoning, todo contents or partial output.
          if (!value && typeof item.type === "string" && !["usage", "ping", "heartbeat", "token_count"].includes(item.type)) {
            log(item.type === "command_execution" ? "Command in progress" : "Provider item activity");
          }
        }
        if (value) log(value);
        if (event.type === "item.completed" && isObject(event.item) && CODEX_ACTIONS.has(String(event.item.type))) {
          const item = event.item;
          const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0);
          action?.(item.type === "command_execution" && typeof item.command === "string" && item.command.trim()
            ? JSON.stringify([item.command.trim(), item.exit_code, item.status, failed ? null : item.aggregated_output]) : null);
        } else if (value && (event.type === "error" || event.type === "turn.failed")) {
          action?.(value);
        }
      });
    }
    flushPlain();
  };
  return {
    write(chunk: string) {
      const text = pending + chunk;
      const tail = text.slice(text.lastIndexOf("\n") + 1);
      // Only an unfinished JSON line has to wait for the rest of its text.
      pending = /^\s*[{[]/.test(tail) ? tail : "";
      emit(text.slice(0, text.length - pending.length));
    },
    end() { emit(pending); pending = ""; },
  };
}
