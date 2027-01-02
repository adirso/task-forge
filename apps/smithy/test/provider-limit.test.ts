import assert from "node:assert/strict";
import { test } from "node:test";
import { detectProviderLimit, parseReset } from "../src/provider-limit.js";

const now = Date.parse("2026-12-26T12:00:00.000Z");
const line = (value: object) => JSON.stringify(value);
const detect = (input: { code?: number | null; stdout?: string; stderr?: string }) => detectProviderLimit({ code: 1, stdout: "", stderr: "", ...input }, now);

test("limits are recognised in every provider's error format", () => {
  const cases: Array<[Parameters<typeof detect>[0], string | null]> = [
    [{ stdout: line({ type: "result", is_error: true, result: "Claude AI usage limit reached|1798297200" }) }, new Date(1798297200_000).toISOString()],
    [{ stdout: line({ type: "result", is_error: true, result: "You've hit your limit · resets 3pm (UTC)" }) }, "2026-12-26T15:00:00.000Z"],
    [{ code: 0, stdout: line({ type: "result", is_error: true, api_error_status: 429, result: "Request rejected" }) }, null],
    [{ stdout: `${line({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798297200 } })}\n${line({ type: "result", is_error: true, result: "You've hit your session limit" })}` }, new Date(1798297200_000).toISOString()],
    [{ stdout: line({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again in 3 hours 12 minutes." } }) }, "2026-12-26T15:12:00.000Z"],
    [{ stdout: line({ type: "error", message: "exceeded retry limit, last status: 429 Too Many Requests" }) }, null],
    [{ stderr: "Error: Rate limit exceeded. Please try again in 90s." }, "2026-12-26T12:01:30.000Z"],
    [{ stdout: "API Error: 529 overloaded_error" }, null],
  ];
  for (const [input, resetsAt] of cases) {
    const limit = detect(input);
    assert.ok(limit, JSON.stringify(input));
    assert.equal(limit.resetsAt, resetsAt, JSON.stringify(input));
    assert.doesNotMatch(limit.reason, /\|\d{10}/);
  }
});

test("work about rate limits and ordinary failures are not mistaken for a limit", () => {
  assert.equal(detect({ code: 0, stdout: line({ type: "result", result: "Added rate limit handling for 429 errors" }) }), null);
  assert.equal(detect({ code: 0, stdout: line({ type: "error", message: "rate limit, reconnecting" }) }), null, "a recovered error");
  assert.equal(detect({ stdout: `${line({ type: "item.completed", item: { type: "agent_message", text: "The usage limit reached test fails" } })}\n${line({ type: "turn.failed", error: { message: "stream disconnected" } })}` }), null);
  assert.equal(detect({ stderr: "authentication required" }), null);
  assert.equal(detect({ stderr: "src/limits.ts:429:1 error" }), null);
});

test("reset times follow the named zone, roll over to the next day, and may name a date", () => {
  assert.equal(parseReset("resets 3:45pm (America/New_York)", now), "2026-12-26T20:45:00.000Z");
  assert.equal(parseReset("resets at 9am (UTC)", now), "2026-12-27T09:00:00.000Z");
  assert.equal(parseReset("resets Dec 29 at 10am (UTC)", now), "2026-12-29T10:00:00.000Z");
  assert.equal(parseReset("resets Jan 2, 12am (UTC)", now), "2027-01-02T00:00:00.000Z");
  assert.equal(parseReset("try again in 1 day and 2 hours", now), "2026-12-27T14:00:00.000Z");
  assert.equal(parseReset("resets 3pm (Nowhere/Land)", now), null);
  assert.equal(parseReset("try again later", now), null);
});
