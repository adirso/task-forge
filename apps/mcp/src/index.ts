import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { TaskForgeClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

// stdout carries the protocol, so messages for people go to stderr.
try {
  const api = new TaskForgeClient(loadConfig());
  serveStdio(() => createServer(api));
} catch (error) {
  console.error(`TaskForge MCP server could not start: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
}
