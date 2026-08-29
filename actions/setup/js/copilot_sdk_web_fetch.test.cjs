import { describe, expect, it, vi } from "vitest";
import { createRequire } from "module";
import * as http from "http";
import * as net from "net";

const require = createRequire(import.meta.url);
const { MAX_RESPONSE_BYTES, parseWebFetchURL, executeCopilotSDKWebFetch, createCopilotSDKWebFetchTool } = require("./copilot_sdk_web_fetch.cjs");

describe("parseWebFetchURL", () => {
  it.each(["https://example.com/path", "http://127.0.0.1:8080/", "http://intranet:8080/status", "https://service.corp.internal/api"])("accepts AWF-governed destination %s", value => {
    expect(parseWebFetchURL(value).toString()).toBe(value);
  });

  it.each([
    ["relative URL", "/relative", "absolute"],
    ["unsupported protocol", "file:///etc/passwd", "http or https"],
    ["embedded credentials", "https://user:secret@example.com", "must not contain credentials"],
  ])("rejects %s", (_name, value, message) => {
    expect(() => parseWebFetchURL(value)).toThrow(message);
  });
});

describe("executeCopilotSDKWebFetch", () => {
  it("uses the configured AWF proxy even when NO_PROXY matches the destination", async () => {
    const target = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("proxied");
    });
    await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = target.address().port;

    let proxyConnections = 0;
    const proxy = http.createServer();
    proxy.on("connect", (request, clientSocket, head) => {
      proxyConnections++;
      const [host, port] = request.url.split(":");
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = proxy.address().port;

    try {
      const result = JSON.parse(
        await executeCopilotSDKWebFetch(
          { url: `http://127.0.0.1:${targetPort}/` },
          {
            env: {
              HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
              NO_PROXY: "127.0.0.1",
            },
          }
        )
      );
      expect(result.content).toBe("proxied");
      expect(proxyConnections).toBe(1);
    } finally {
      await new Promise(resolve => proxy.close(resolve));
      await new Promise(resolve => target.close(resolve));
    }
  });

  it("performs a credential-free bounded GET and paginates simplified HTML", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("<html><script>secret()</script><body><h1>Hello</h1><p>world &amp; team</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    );

    const result = JSON.parse(
      await executeCopilotSDKWebFetch(
        {
          url: "https://example.com/",
          start_index: 2,
          max_length: 8,
        },
        { fetchImpl }
      )
    );

    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://example.com/"),
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
      })
    );
    expect(fetchImpl.mock.calls[0][1]).not.toHaveProperty("headers");
    expect(result).toMatchObject({
      url: "https://example.com/",
      status: 200,
      start_index: 2,
      content: "llo\n\nwor",
      truncated: true,
    });
  });

  it("sends enterprise-private redirect destinations to the fetch boundary for AWF policy", async () => {
    const destinations = [];
    const fetchImpl = vi.fn(async url => {
      destinations.push(url.toString());
      if (destinations.length === 1) {
        return new Response("", { status: 302, headers: { location: "http://enterprise-api:8080/data" } });
      }
      return new Response("private response", { status: 200, headers: { "content-type": "text/plain" } });
    });

    const result = JSON.parse(await executeCopilotSDKWebFetch({ url: "https://gateway.example/redirect" }, { fetchImpl }));

    expect(destinations).toEqual(["https://gateway.example/redirect", "http://enterprise-api:8080/data"]);
    expect(result.url).toBe("http://enterprise-api:8080/data");
    expect(result.content).toBe("private response");
  });

  it("validates every redirect before attempting it", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 302, headers: { location: "file:///etc/passwd" } }));
    await expect(executeCopilotSDKWebFetch({ url: "https://example.com/" }, { fetchImpl })).rejects.toThrow("http or https");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails when redirects exceed the configured bound", async () => {
    const fetchImpl = vi.fn(async url => new Response("", { status: 302, headers: { location: new URL("/next", url).toString() } }));
    await expect(executeCopilotSDKWebFetch({ url: "https://example.com/" }, { fetchImpl, maxRedirects: 1 })).rejects.toThrow("exceeded 1 redirects");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("rejects response bodies above the fixed byte limit", async () => {
    const oversized = new Uint8Array(MAX_RESPONSE_BYTES + 1);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(oversized, { status: 200 }));
    await expect(executeCopilotSDKWebFetch({ url: "https://example.com/" }, { fetchImpl })).rejects.toThrow(`exceeds ${MAX_RESPONSE_BYTES} bytes`);
  });

  it.each([
    [{ url: "https://example.com", max_length: 0 }, "max_length"],
    [{ url: "https://example.com", start_index: -1 }, "start_index"],
    [{ url: "https://user:secret@example.com" }, "credentials"],
  ])("rejects invalid request bounds %#", async (input, message) => {
    await expect(executeCopilotSDKWebFetch(input, { fetchImpl: vi.fn() })).rejects.toThrow(message);
  });
});

describe("createCopilotSDKWebFetchTool", () => {
  it("uses the pinned SDK explicit built-in replacement contract", async () => {
    const defineTool = vi.fn((name, config) => ({ name, ...config }));
    const fetchImpl = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const tool = createCopilotSDKWebFetchTool(defineTool, { fetchImpl });

    expect(defineTool).toHaveBeenCalledWith(
      "web_fetch",
      expect.objectContaining({
        overridesBuiltInTool: true,
        defer: "never",
      })
    );
    expect(tool.skipPermission).toBeUndefined();
    expect(JSON.parse(await tool.handler({ url: "https://example.com" })).content).toBe("ok");
  });

  it("surfaces SDK replacement-contract collisions instead of falling back", () => {
    const collision = new Error("web_fetch conflicts with a built-in tool");
    const defineTool = vi.fn(() => {
      throw collision;
    });
    expect(() => createCopilotSDKWebFetchTool(defineTool)).toThrow(collision);
  });
});
