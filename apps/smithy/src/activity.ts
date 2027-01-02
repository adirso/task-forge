import path from "node:path";
import { providerExecutable, renderCommand } from "./command.js";
import { createLogFormatter } from "./provider-output.js";

export function inactivityLimit(cmd: string, configured?: number) {
  if (configured !== undefined) return configured;
  let executable: string;
  try {
    executable = providerExecutable(cmd);
  } catch {
    // An unrecognized wrapper can still run, but its streaming behavior is unknown.
    return 0;
  }
  if (path.basename(executable) !== "codex") return 0;
  const { args } = renderCommand(cmd, "");
  return args.includes("exec") && args.includes("--json") ? 600_000 : 0;
}

/** One monitor per attempt. Only completed actions participate in repetition detection. */
export function monitorActivity(limit: number, controller: AbortController, output: (text: string) => void, warn: (text: string) => void) {
  const running = new Set<string>();
  let warning: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let failure: string | undefined;
  let previous: string | null = null;
  let consecutive = 0;

  function clear() {
    clearTimeout(warning);
    clearTimeout(deadline);
  }

  function stop(reason: string) {
    if (controller.signal.aborted) return;
    failure = reason;
    clear();
    controller.abort();
  }

  function reset() {
    if (!limit || controller.signal.aborted) return;
    clear();
    if (running.size) return;
    warning = setTimeout(() => warn(`Warning: no provider activity. Smithy will stop this attempt after ${limit} ms of inactivity.`), limit * 0.8);
    deadline = setTimeout(() => stop(`Provider inactivity limit reached: no meaningful output for ${limit} ms`), limit);
  }

  const formatter = createLogFormatter((text) => {
    if (!text.trim() || failure) return;
    reset();
    output(text);
  }, (key) => {
    if (controller.signal.aborted) return;
    consecutive = key && previous === key ? consecutive + 1 : 1;
    previous = key;
    if (consecutive === 4) warn("Warning: identical command results or failures four times in succession. Smithy will stop at six.");
    if (consecutive === 6) stop("Provider repetition limit reached: six identical command results or failures in succession");
  }, (id, completed) => {
    if (completed) running.delete(id);
    else running.add(id);
  });
  reset();
  return {
    write: formatter.write,
    finish() {
      formatter.end();
      clear();
      return failure;
    },
  };
}
