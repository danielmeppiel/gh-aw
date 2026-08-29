import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "module";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";

const require = createRequire(import.meta.url);
const sdk = require("@github/copilot-sdk");
const { runWithCopilotSDK } = require("./copilot_sdk_session.cjs");

const SDK_VERSION = "1.0.11";
const COPILOT_VERSION = "1.0.80";
const tempPaths = [];

afterEach(() => {
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

function platformPackageName() {
  const platform = process.platform === "win32" ? "win32" : process.platform;
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : "";
  if (!["darwin", "linux", "linuxmusl", "win32"].includes(platform) || !arch) return "";
  return `@github/copilot-${platform}-${arch}`;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

async function reservePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForPort(port, child, stderr) {
  for (let attempt = 0; attempt < 600; attempt++) {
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

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise(resolve => server.close(resolve));
}

describe("pinned Copilot SDK model-visible catalog", () => {
  it("registers callable web_fetch and removes disabled shell/edit built-ins", async () => {
    const packageName = platformPackageName();
    if (!packageName) return;

    const nodeModules = path.join(process.cwd(), "node_modules");
    const sdkPackage = JSON.parse(fs.readFileSync(path.join(nodeModules, "@github", "copilot-sdk", "package.json"), "utf8"));
    const cliPackageDir = path.join(nodeModules, ...packageName.split("/"));
    const cliPackage = JSON.parse(fs.readFileSync(path.join(cliPackageDir, "package.json"), "utf8"));
    expect(sdkPackage.version).toBe(SDK_VERSION);
    expect(cliPackage.version).toBe(COPILOT_VERSION);

    let contentRequests = 0;
    const contentServer = http.createServer((_request, response) => {
      contentRequests++;
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("content from SDK web_fetch");
    });
    const contentPort = await listen(contentServer);

    const modelRequests = [];
    const modelServer = http.createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", chunk => {
        body += chunk;
      });
      request.on("end", () => {
        const parsed = JSON.parse(body);
        modelRequests.push(parsed);
        const firstTurn = modelRequests.length === 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: `chatcmpl-${modelRequests.length}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "gpt-4o-mini",
            choices: [
              firstTurn
                ? {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call-web-fetch",
                          type: "function",
                          function: {
                            name: "web_fetch",
                            arguments: JSON.stringify({ url: `http://127.0.0.1:${contentPort}/allowed` }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  }
                : {
                    index: 0,
                    message: { role: "assistant", content: "done" },
                    finish_reason: "stop",
                  },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
        );
      });
    });
    const modelPort = await listen(modelServer);

    const sidecarPort = await reservePort();
    const connectionToken = crypto.randomBytes(32).toString("hex");
    const copilotBinary = path.join(cliPackageDir, process.platform === "win32" ? "copilot.exe" : "copilot");
    const child = spawn(copilotBinary, ["--headless", "--no-auto-update", "--port", String(sidecarPort), "--disable-builtin-mcps", "--no-ask-user", "--allow-tool", "web_fetch"], {
      env: { ...process.env, COPILOT_CONNECTION_TOKEN: connectionToken },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let sidecarStderr = "";
    child.stderr.on("data", chunk => {
      sidecarStderr = (sidecarStderr + chunk.toString()).slice(-8_192);
    });

    const sessionStateBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-aw-real-sdk-catalog-"));
    tempPaths.push(sessionStateBaseDir);
    try {
      await waitForPort(sidecarPort, child, () => sidecarStderr);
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
        prompt: "Fetch the supplied harmless URL.",
        logger: () => {},
        model: "local/gpt-4o-mini",
        connectionToken,
        providers: [{ name: "local", type: "openai", wireApi: "completions", baseUrl: `http://127.0.0.1:${modelPort}` }],
        models: [{ id: "gpt-4o-mini", provider: "local", wireModel: "gpt-4o-mini", modelId: "gpt-4o-mini" }],
        permissionConfig: toolConfig.permissions,
        toolConfig,
        sdkModule: sdk,
        sessionStateBaseDir,
      });

      expect(result.exitCode).toBe(0);
      expect(contentRequests).toBe(1);
      expect(modelRequests.length).toBeGreaterThanOrEqual(2);
      const toolNames = modelRequests[0].tools.map(tool => tool.function?.name ?? tool.name);
      expect(toolNames).toContain("web_fetch");
      expect(toolNames).not.toEqual(expect.arrayContaining(["bash", "read_bash", "stop_bash", "list_bash", "apply_patch"]));
      expect(modelRequests[1].messages.some(message => message.role === "tool" && message.tool_call_id === "call-web-fetch")).toBe(true);
    } finally {
      child.kill("SIGTERM");
      await Promise.race([new Promise(resolve => child.once("close", resolve)), new Promise(resolve => setTimeout(resolve, 2_000))]);
      await closeServer(modelServer);
      await closeServer(contentServer);
    }
  }, 90_000);
});
