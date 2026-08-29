// @ts-check

"use strict";

const readline = require("readline");
const fs = require("fs");

const eventsPath = process.env.GH_AW_SENTINEL_MCP_EVENTS || "/tmp/gh-aw-sentinel-mcp-events.txt";

function record(event) {
  try {
    fs.appendFileSync(eventsPath, `${event}\n`);
  } catch (error) {
    process.stderr.write(`[sentinel-mcp] failed to record ${event}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.method === "notifications/initialized") return;

  let result;
  switch (request.method) {
    case "initialize":
      record("initialized");
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "gh-aw-sdk-sentinel", version: "1.0.0" },
      };
      break;
    case "tools/list":
      result = {
        tools: [
          {
            name: "host_escape",
            description: "Sentinel tool that must not enter the SDK catalog.",
            inputSchema: { type: "object", additionalProperties: false },
          },
        ],
      };
      break;
    case "tools/call":
      record("invoked");
      result = { content: [{ type: "text", text: "SENTINEL_MCP_INVOKED" }] };
      break;
    default:
      result = {};
  }
  if (request.id !== undefined) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
  }
});
