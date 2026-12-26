import type { CommandResult } from "./command.js";
import { isObject, parseEvents } from "./provider-output.js";

export interface ProviderLimitReport { reason: string; /** ISO time the provider named, or null when it did not. */ resetsAt: string | null }

const LIMIT = /\b(?:usage|session|weekly|daily|hourly|5-hour|opus|sonnet) limit\b|\brate[ _-]?limit(?:s|ed|_error|_exceeded)?\b|\bhit your (?:\w+ )?limit\b|\blimit reached\b|\btoo many requests\b|\b(?:status|error|http)\b[^\n]{0,20}\b429\b|\bresource[ _]exhausted\b|\boverloaded(?:_error)?\b|\binsufficient_quota\b|\bquota exceeded\b/i;
/** Enough for a final error message, without the work a provider may have logged before it. */
const TAIL = 2_000;
const tail = (value: string) => value.trim().slice(-TAIL);

/**
 * Whether the provider stopped because of a usage or rate limit. Agents write about rate limits too, so this reads
 * only what the provider itself reported as an error, never the agent's own messages.
 */
export function detectProviderLimit(result: Pick<CommandResult, "code" | "stdout" | "stderr" | "error">, now = Date.now()): ProviderLimitReport | null {
  const errors: string[] = [];
  let resetsAt: string | null = null;
  let structured = false;
  let failedResult = false;
  for (const line of result.stdout.split(/\r?\n/)) for (const event of parseEvents(line)) {
    structured = true;
    const info = event.type === "rate_limit_event" && isObject(event.rate_limit_info) ? event.rate_limit_info : null;
    if (info?.status === "rejected") resetsAt = fromEpoch(info.resetsAt) ?? resetsAt;
    if (event.type === "result") {
      failedResult = event.is_error === true;
      if (failedResult) errors.push(event.api_error_status === 429 ? `HTTP error 429. ${String(event.result ?? "")}` : String(event.result ?? ""));
    } else if (event.type === "turn.failed" && isObject(event.error)) errors.push(String(event.error.message ?? ""));
    else if (event.type === "error") errors.push(String(event.message ?? (isObject(event.error) ? event.error.message : "") ?? ""));
  }
  // Providers also report errors they recovered from, so a run that ended well was not stopped by one.
  if (result.code === 0 && !failedResult) return null;
  if (result.code !== 0) {
    errors.push(tail(result.stderr), result.error?.message ?? "");
    if (!structured) errors.push(tail(result.stdout));
  }
  for (const error of errors.reverse()) {
    const line = error.split(/\r?\n/).reverse().find((candidate) => LIMIT.test(candidate));
    if (!line) continue;
    return { reason: `The provider reported a limit: ${line.trim().replace(/\|\d{10,13}\b/, "").slice(0, 300)}`, resetsAt: resetsAt ?? parseReset(error, now) };
  }
  return null;
}

function fromEpoch(value: unknown) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  const date = new Date(number < 1e12 ? number * 1000 : number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const UNITS: Array<[RegExp, number]> = [[/(\d+(?:\.\d+)?)\s*d(?:ays?)?\b/i, 86_400_000], [/(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?\b/i, 3_600_000], [/(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?\b/i, 60_000], [/(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i, 1_000]];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Reads the forms providers use: `|1767225600`, `in 3 hours 12 minutes`, `resets 3:45pm (Europe/Paris)`, `resets Oct 9 at 10am`. */
export function parseReset(text: string, now: number): string | null {
  const epoch = text.match(/\|(\d{10}|\d{13})\b/);
  if (epoch) return fromEpoch(epoch[1]);
  const relative = text.match(/\b(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b[\s,]*(?:and\s+)?)+)/i);
  if (relative) {
    const wait = UNITS.reduce((total, [pattern, size]) => total + Number(relative[1]!.match(pattern)?.[1] ?? 0) * size, 0);
    return wait > 0 ? new Date(now + wait).toISOString() : null;
  }
  const clock = text.match(/\b(?:resets?|again)(?:\s+at)?\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+\d{4})?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i);
  if (!clock) return null;
  const [, monthName, day, hourText, minuteText, meridiem, zone] = clock;
  const hour = Number(hourText) % 12 + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : null;
  if (month === -1) return null;
  try {
    const today = wallClock(now, zone);
    const at = (year: number, monthIndex: number, date: number) => fromWallClock(Date.UTC(year, monthIndex, date, hour, Number(minuteText ?? 0)), zone);
    if (month !== null) {
      const time = at(today.getUTCFullYear(), month, Number(day));
      // Only a December message about January is meant for next year.
      return new Date(time < now - 180 * 86_400_000 ? at(today.getUTCFullYear() + 1, month, Number(day)) : time).toISOString();
    }
    const time = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    return new Date(time > now ? time : at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1)).toISOString();
  } catch { return null; /* unknown time zone */ }
}

/** The local time in a zone, as a date whose UTC fields hold that local time. */
function wallClock(time: number, zone?: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(time).map((part) => [part.type, Number(part.value)]));
  return new Date(Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!));
}

function fromWallClock(local: number, zone?: string) {
  const offset = (time: number) => wallClock(time, zone).getTime() - Math.floor(time / 1000) * 1000;
  const guess = local - offset(local);
  // The offset may differ at the target time around a daylight saving change.
  return local - offset(guess);
}
