// @ts-check

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const sdk = require("@github/copilot-sdk");
const { runWithCopilotSDK } = require("../copilot_sdk_session.cjs");

const RESULT_PREFIX = "GH_AW_COPILOT_SDK_AWF_RESULT=";

/**
 * @param {http.Server} server
 * @returns {Promise<number>}
 */
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not expose a TCP port");
  return address.port;
}

/**
 * @returns {Promise<number>}
 */
async function reservePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

/**
 * @param {number} port
 * @param {import("child_process").ChildProcess} child
 * @param {() => string} stderr
 * @param {() => Error | null} spawnError
 */
async function waitForPort(port, child, stderr, spawnError) {
  for (let attempt = 0; attempt < 600; attempt++) {
    const startError = spawnError();
    if (startError) {
      throw new Error(`Copilot sidecar failed to start: ${startError.message}`, { cause: startError });
    }
    if (child.exitCode !== null) {
      throw new Error(`Copilot sidecar exited before becoming ready (exit ${child.exitCode}): ${stderr()}`);
    }
    const ready = await new Promise(resolve => {
      const socket = net.connect({ host: "127.0.0.1", port }, () => {
        socket.end();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ready) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Copilot sidecar did not become ready: ${stderr()}`);
}

/**
 * @param {http.Server} server
 */
async function closeServer(server) {
  if (!server.listening) return;
  await new Promise(resolve => server.close(resolve));
}

function requiredURL(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function copilotPackageName() {
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : "";
  if (process.platform !== "linux" || !arch) {
    throw new Error(`real AWF probe requires Linux x64 or arm64, got ${process.platform}/${process.arch}`);
  }
  return `@github/copilot-linux-${arch}`;
}

async function main() {
  process.env.HOME = "/tmp/gh-aw-copilot-sdk-home";
  try {
    fs.mkdirSync(process.env.HOME, { recursive: true });
  } catch (error) {
    throw new Error(`failed to create Copilot SDK test home: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const destinations = [requiredURL("GH_AW_AWF_ALLOWED_URL"), requiredURL("GH_AW_AWF_DENIED_URL"), requiredURL("GH_AW_AWF_PRIVATE_URL")];
  /** @type {any[]} */
  const modelRequests = [];
  const modelServer = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => {
      body += chunk;
    });
    request.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (error) {
        response.writeHead(400, { "content-type": "text/plain" });
        response.end(`invalid model request JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      modelRequests.push(parsed);
      const destination = destinations[modelRequests.length - 1];
      const toolCall = destination
        ? {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call-web-fetch-${modelRequests.length}`,
                  type: "function",
                  function: {
                    name: "web_fetch",
                    arguments: JSON.stringify({ url: destination, max_length: 256 }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          }
        : {
            index: 0,
            message: { role: "assistant", content: "AWF probe complete" },
            finish_reason: "stop",
          };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: `chatcmpl-${modelRequests.length}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-4o-mini",
          choices: [toolCall],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
    });
  });
  const modelPort = await listen(modelServer);
  const sidecarPort = await reservePort();
  const connectionToken = crypto.randomBytes(32).toString("hex");
  const packageDir = path.join(process.cwd(), "actions", "setup", "js", "node_modules", ...copilotPackageName().split("/"));
  const copilotBinary = path.join(packageDir, "copilot");
  const child = spawn(copilotBinary, ["--headless", "--no-auto-update", "--port", String(sidecarPort), "--disable-builtin-mcps", "--no-ask-user", "--allow-tool", "web_fetch"], {
    env: { ...process.env, COPILOT_CONNECTION_TOKEN: connectionToken },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let sidecarStderr = "";
  /** @type {Error | null} */
  let sidecarStartError = null;
  child.on("error", error => {
    sidecarStartError = error;
  });
  child.stderr.on("data", chunk => {
    sidecarStderr = (sidecarStderr + chunk.toString()).slice(-8_192);
  });

  try {
    await waitForPort(
      sidecarPort,
      child,
      () => sidecarStderr,
      () => sidecarStartError
    );
    const toolConfig = {
      version: 1,
      capabilities: {
        bash: false,
        edit: false,
        webFetch: true,
        webSearch: false,
        mcp: false,
        cliProxy: false,
      },
      permissions: { allowedTools: ["read", "web_fetch"] },
      explicitlyDisabledTools: ["bash", "cli-proxy", "edit"],
    };
    const result = await runWithCopilotSDK({
      sdkUri: `http://127.0.0.1:${sidecarPort}`,
      prompt: "Execute the deterministic AWF web-fetch probe.",
      logger: () => {},
      model: "local/gpt-4o-mini",
      connectionToken,
      providers: [{ name: "local", type: "openai", wireApi: "completions", baseUrl: `http://127.0.0.1:${modelPort}` }],
      models: [{ id: "gpt-4o-mini", provider: "local", wireModel: "gpt-4o-mini", modelId: "gpt-4o-mini" }],
      permissionConfig: toolConfig.permissions,
      toolConfig,
      webFetchOptions: { timeoutMs: 5_000 },
      sdkModule: sdk,
      sessionStateBaseDir: "/tmp/gh-aw-copilot-sdk-awf-session",
    });
    const toolNames = modelRequests[0]?.tools?.map(tool => tool.function?.name ?? tool.name) ?? [];
    const toolResults =
      modelRequests
        .at(-1)
        ?.messages?.filter(message => message.role === "tool")
        .map(message => message.content) ?? [];
    process.stdout.write(
      `${RESULT_PREFIX}${JSON.stringify({
        exitCode: result.exitCode,
        modelRequestCount: modelRequests.length,
        toolNames,
        toolResults,
      })}\n`
    );
  } finally {
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("close", resolve)), new Promise(resolve => setTimeout(resolve, 2_000))]);
    await closeServer(modelServer);
  }
}

main().catch(error => {
  process.stderr.write(`[copilot-sdk-awf-probe] ${error instanceof Error && error.stack ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});

module.exports = { RESULT_PREFIX, listen, reservePort, waitForPort, copilotPackageName };
