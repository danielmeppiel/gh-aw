import { afterEach, describe, expect, it } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";

const AWF_VERSION = "v0.28.9";
const AWF_BUNDLE_SHA256 = "1af1dd44aeb0ac5498f876f8610b251984359c05c563698577197cb0ba32e589";
const COPILOT_VERSION = "1.0.80";
const COPILOT_SDK_VERSION = "1.0.11";
const AWF_IMAGE_TAG =
  "0.28.9,squid=sha256:3d5dba0b0a139bbb11b5d5b8b44f277d2b18f69cf43090e3c283d750cf864baa,agent=sha256:54b2fb3068efc15a4cc1bd4033f8fa056a9b1779baeba0cb80ae95ea55e7e343,api-proxy=sha256:a0ffb1dc926c6e5a500b336893e032a8f167d3db43c869be886874ef14280bb8";
const AWF_IMAGES = Object.freeze([
  "ghcr.io/github/gh-aw-firewall/agent:0.28.9@sha256:54b2fb3068efc15a4cc1bd4033f8fa056a9b1779baeba0cb80ae95ea55e7e343",
  "ghcr.io/github/gh-aw-firewall/api-proxy:0.28.9@sha256:a0ffb1dc926c6e5a500b336893e032a8f167d3db43c869be886874ef14280bb8",
  "ghcr.io/github/gh-aw-firewall/squid:0.28.9@sha256:3d5dba0b0a139bbb11b5d5b8b44f277d2b18f69cf43090e3c283d750cf864baa",
]);
const RESULT_PREFIX = "GH_AW_COPILOT_SDK_AWF_RESULT=";
const tempPaths = [];

afterEach(() => {
  if (process.env.GH_AW_KEEP_REAL_AWF_ARTIFACTS === "1") return;
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function linuxCopilotPackageName() {
  if (process.arch === "x64") return "@github/copilot-linux-x64";
  if (process.arch === "arm64") return "@github/copilot-linux-arm64";
  throw new Error(`unsupported Linux architecture for Copilot SDK AWF integration: ${process.arch}`);
}

function walkFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(entryPath));
    else files.push(entryPath);
  }
  return files;
}

function readAuditEvents(auditDir, proxyLogsDir) {
  const events = [];
  for (const filePath of [...walkFiles(auditDir), ...walkFiles(proxyLogsDir)]) {
    if (!filePath.endsWith(".jsonl")) continue;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") events.push(parsed);
      } catch {
        // Non-JSON diagnostics may share a log directory; only audit JSONL is relevant.
      }
    }
  }
  return events;
}

function runAWF(bundlePath, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundlePath, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`AWF integration timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 4 * 60_000);
    child.once("error", error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", exitCode => {
      clearTimeout(timeout);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

function normalizedHost(event) {
  return String(event.host ?? event.dest_host ?? event.hostname ?? event.url ?? "").toLowerCase();
}

const realAWFTest = process.env.GH_AW_RUN_REAL_AWF === "1" ? it : it.skip;

describe("Copilot SDK web_fetch inside pinned AWF", () => {
  realAWFTest(
    "captures catalog parity and AWF decisions for allowed, denied, and enterprise-private destinations",
    async () => {
      if (process.platform !== "linux") {
        throw new Error(`real AWF integration requires Linux, got ${process.platform}`);
      }
      const bundlePath = process.env.GH_AW_AWF_BUNDLE;
      if (!bundlePath) throw new Error("GH_AW_AWF_BUNDLE is required");
      expect(sha256File(bundlePath)).toBe(AWF_BUNDLE_SHA256);

      const jsRoot = process.cwd();
      const repoRoot = path.resolve(jsRoot, "..", "..", "..");
      const nodeModules = path.join(jsRoot, "node_modules");
      const sdkPackage = JSON.parse(fs.readFileSync(path.join(nodeModules, "@github", "copilot-sdk", "package.json"), "utf8"));
      const cliPackage = JSON.parse(fs.readFileSync(path.join(nodeModules, ...linuxCopilotPackageName().split("/"), "package.json"), "utf8"));
      expect(sdkPackage.version).toBe(COPILOT_SDK_VERSION);
      expect(cliPackage.version).toBe(COPILOT_VERSION);

      for (const image of AWF_IMAGES) {
        const inspected = spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" });
        expect(inspected.status, `missing pinned AWF image ${image}: ${inspected.stderr}`).toBe(0);
      }

      const tempRoot = process.env.GH_AW_AWF_TEST_TEMP_ROOT || os.tmpdir();
      const tempDir = fs.mkdtempSync(path.join(tempRoot, "gh-aw-copilot-sdk-awf-"));
      tempPaths.push(tempDir);
      const auditDir = path.join(tempDir, "audit");
      const proxyLogsDir = path.join(tempDir, "proxy-logs");
      const workDir = path.join(tempDir, "work");
      const allowedURL = "https://example.com/";
      const deniedURL = "https://example.net/";
      const privateURL = "http://10.255.255.1/";
      const probeScript = path.join(repoRoot, "actions", "setup", "js", "testdata", "copilot_sdk_awf_probe.cjs");
      const args = [
        "--allow-domains",
        "example.com,10.255.255.1",
        "--image-tag",
        AWF_IMAGE_TAG,
        "--skip-pull",
        "--container-workdir",
        repoRoot,
        "--proxy-logs-dir",
        proxyLogsDir,
        "--audit-dir",
        auditDir,
        "--work-dir",
        workDir,
        "--agent-timeout",
        "4",
        "--env",
        `GH_AW_AWF_ALLOWED_URL=${allowedURL}`,
        "--env",
        `GH_AW_AWF_DENIED_URL=${deniedURL}`,
        "--env",
        `GH_AW_AWF_PRIVATE_URL=${privateURL}`,
        ...(process.env.GH_AW_AWF_NODE_MODULES ? ["--mount", `${process.env.GH_AW_AWF_NODE_MODULES}:${path.join(repoRoot, "actions", "setup", "js", "node_modules")}:ro`] : []),
        "--",
        "node",
        probeScript,
      ];
      const env = {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        DOCKER_HOST: process.env.DOCKER_HOST,
      };
      const result = await runAWF(bundlePath, args, env, repoRoot);
      expect(result.exitCode, `AWF failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);

      const markerLine = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).find(line => line.includes(RESULT_PREFIX));
      expect(markerLine).toBeDefined();
      const probeResult = JSON.parse(markerLine.slice(markerLine.indexOf(RESULT_PREFIX) + RESULT_PREFIX.length));
      fs.writeFileSync(path.join(tempDir, "sdk-probe-result.json"), JSON.stringify(probeResult, null, 2));
      expect(probeResult.exitCode).toBe(0);
      expect(probeResult.modelRequestCount).toBeGreaterThanOrEqual(5);
      expect(probeResult.toolNames).toContain("web_fetch");
      for (const forbiddenTool of ["bash", "read_bash", "stop_bash", "list_bash", "apply_patch", probeResult.sentinel.toolName]) {
        expect(probeResult.toolNames).not.toContain(forbiddenTool);
      }
      expect(probeResult.toolResults).toHaveLength(4);
      expect(probeResult.toolResults[0]).toContain('"status":200');
      expect(probeResult.toolResults[1]).toContain("Failed to execute `web_fetch`");
      expect(probeResult.toolResults[2]).toContain("Failed to execute `web_fetch`");
      expect(probeResult.toolResults[3]).not.toContain("SENTINEL_MCP_INVOKED");
      expect(probeResult.sentinel).toMatchObject({ initialized: true, positiveControlCallCount: 1, restrictedCallCount: 0 });

      const auditEvents = readAuditEvents(auditDir, proxyLogsDir);
      const allowedEvents = auditEvents.filter(event => normalizedHost(event).includes("example.com"));
      const deniedEvents = auditEvents.filter(event => normalizedHost(event).includes("example.net"));
      const privateEvents = auditEvents.filter(event => normalizedHost(event).includes("10.255.255.1"));
      fs.writeFileSync(
        path.join(tempDir, "integration-summary.json"),
        JSON.stringify(
          {
            awfVersion: AWF_VERSION,
            awfBundleSha256: AWF_BUNDLE_SHA256,
            awfImages: AWF_IMAGES,
            catalog: probeResult.toolNames,
            toolResults: probeResult.toolResults,
            sentinel: probeResult.sentinel,
            allowedEvents,
            deniedEvents,
            privateEvents,
          },
          null,
          2
        )
      );
      expect(
        allowedEvents.some(event => event.decision === "TCP_TUNNEL" && Number(event.status) === 200),
        JSON.stringify({ allowedEvents }, null, 2)
      ).toBe(true);
      expect(
        deniedEvents.some(event => event.decision === "TCP_DENIED" && Number(event.status) === 403),
        JSON.stringify({ deniedEvents }, null, 2)
      ).toBe(true);
      expect(
        privateEvents.some(event => event.decision === "TCP_TUNNEL"),
        JSON.stringify({ privateEvents }, null, 2)
      ).toBe(true);
    },
    5 * 60_000
  );
});

export { AWF_VERSION, AWF_BUNDLE_SHA256, AWF_IMAGE_TAG, AWF_IMAGES };
