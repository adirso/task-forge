import assert from "node:assert/strict";
import { test } from "node:test";
import { HEADLESS_PROVIDER_COMMANDS, upgradeHeadlessCommand } from "../src/config.js";
import { createLogFormatter, parseProviderUsage } from "../src/provider-output.js";

// Shapes captured from Claude Code 2.1.358 and codex-cli 0.179.0. Cursor's comes from
// reading cursor-agent 2026.04.17, which subtracts cache tokens from inputTokens.
const claude = { type: "result", subtype: "success", is_error: false, result: "Done", num_turns: 3, total_cost_usd: 0.00816624, usage: { input_tokens: 2, output_tokens: 4 }, modelUsage: {
  "claude-haiku-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 9624, cacheCreationInputTokens: 40339, costUSD: 0.00816624, costBasis: "list" },
  "claude-opus-5-6": { inputTokens: 10, outputTokens: 6, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, costBasis: "list" },
} };
const cursor = { type: "result", subtype: "success", is_error: false, result: "Done", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 5 } };
const codex = [
  { type: "thread.started", thread_id: "thread" },
  { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Running tests" } },
  { type: "item.started", item: { id: "item_1", type: "tool_call", tool: "exec" } },
  { type: "item.started", item: { id: "item_2", type: "command_execution", command: "npm test", exit_code: null } },
  { type: "item.completed", item: { id: "item_2", type: "command_execution", command: "npm test", aggregated_output: '{"type":"turn.completed","usage":{"input_tokens":999,"output_tokens":999}}', exit_code: 0 } },
  { type: "item.completed", item: { id: "item_1", type: "tool_call", tool: "exec" } },
  { type: "turn.completed", usage: { input_tokens: 31946, cached_input_tokens: 27665, cache_write_input_tokens: 0, output_tokens: 125, reasoning_output_tokens: 75 } },
];
const lines = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

test("Claude usage covers every model and cached input, with the reported cost", () => {
  const expected = { inputTokens: 49975, outputTokens: 10, costMicros: 8166 };
  assert.deepEqual(parseProviderUsage(lines(claude)), expected);
  assert.deepEqual(parseProviderUsage(JSON.stringify([{ type: "system" }, claude])), expected, "verbose mode prints one array");
});

test("Claude cost is unavailable when the CLI has no price for a model", () => {
  const unpriced = { ...claude, modelUsage: { custom: { inputTokens: 5, outputTokens: 1, costBasis: "unknown" } } };
  assert.deepEqual(parseProviderUsage(lines(unpriced)), { inputTokens: 5, outputTokens: 1 });
});

test("Codex usage does not add cached or reasoning tokens twice and reports no cost", () => {
  assert.deepEqual(parseProviderUsage(lines(...codex)), { inputTokens: 31946, outputTokens: 125, toolCalls: 1 });
});

test("Cursor usage adds the cache tokens it reports separately and reports no cost", () => {
  assert.deepEqual(parseProviderUsage(lines(cursor)), { inputTokens: 405, outputTokens: 20 });
});

test("repeated cumulative results are not added together", () => {
  assert.deepEqual(parseProviderUsage(lines(cursor, cursor)), { inputTokens: 405, outputTokens: 20 });
  assert.deepEqual(parseProviderUsage(lines(...codex, codex.at(-1))), { inputTokens: 31946, outputTokens: 125, toolCalls: 1 });
});

test("TASKFORGE_USAGE replaces native usage instead of adding to it", () => {
  assert.deepEqual(parseProviderUsage(`${lines(claude)}\nTASKFORGE_USAGE: {"inputTokens":7,"outputTokens":1}`), { inputTokens: 7, outputTokens: 1 });
});

test("missing or malformed usage stays unavailable instead of becoming zero", () => {
  for (const output of ["", "plain text", "{not json", '{"type":"result","result":"ok"}', '{"type":"result","usage":{"inputTokens":-1,"outputTokens":"x"}}', '{"type":"turn.completed","usage":null}', "null", "[1,null]", 'TASKFORGE_USAGE: {"inputTokens":null}'])
    assert.deepEqual(parseProviderUsage(output), {}, output);
});

test("default commands ask each provider for machine-readable usage", () => {
  assert.match(HEADLESS_PROVIDER_COMMANDS.claude!, /--output-format json/);
  assert.match(HEADLESS_PROVIDER_COMMANDS.codex!, /--json/);
  assert.match(HEADLESS_PROVIDER_COMMANDS.cursor!, /--output-format json/);
});

test("the configurator upgrades only commands that match an earlier default", () => {
  assert.equal(upgradeHeadlessCommand("codex", "codex exec --approve-for-me {prompt}"), HEADLESS_PROVIDER_COMMANDS.codex);
  assert.equal(upgradeHeadlessCommand("codex", "codex exec --model fast {prompt}"), "codex exec --model fast {prompt}");
  assert.equal(upgradeHeadlessCommand("custom", "my-agent {prompt}"), "my-agent {prompt}");
});

function format(chunks: string[]) {
  const logged: string[] = [];
  const formatter = createLogFormatter((text) => logged.push(text));
  for (const chunk of chunks) formatter.write(chunk);
  formatter.end();
  return logged;
}

test("agent logs show readable text for JSON output, even when a line arrives in pieces", () => {
  const text = `${lines(claude)}\n`;
  assert.deepEqual(format([text.slice(0, 40), text.slice(40)]), ["Done"]);
  assert.deepEqual(format([lines(claude)]), ["Done"]);
  assert.deepEqual(format([`${lines(...codex)}\n`]), ["Running tests", "Provider item activity", "Command in progress", "Ran npm test (exit 0)", "Provider item activity"]);
  assert.deepEqual(format([lines({ type: "turn.failed", error: { message: "Usage limit reached" } })]), ["Usage limit reached"]);
});

test("agent logs keep plain output and unknown JSON as they were", () => {
  assert.deepEqual(format(["first\nsecond\n", "partial"]), ["first\nsecond\n", "partial"]);
  assert.deepEqual(format(['{"custom":true}\n']), ['{"custom":true}\n']);
});

test("usage and keepalive events produce no activity markers", () => {
  assert.deepEqual(format([lines({ type: "usage" }, { type: "result", usage: {} }, { type: "turn.completed", usage: {} }, { type: "ping" })]), []);
});
