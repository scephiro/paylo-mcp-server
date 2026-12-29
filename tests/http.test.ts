import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server.js";

// Over real HTTP, not the in-memory pair in server.test.ts: these are faults
// only the transports can have. Nothing here calls the Paylo backend.

async function listen(opts?: { sessionIdleMs?: number }) {
  const server = createApp(opts).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const newClient = () => new Client({ name: "paylo-http-tests", version: "0.0.0" });
const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

describe("over HTTP", () => {
  let http: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    http = await listen();
  });
  after(() => {
    http.server.closeAllConnections();
    http.server.close();
  });

  test("two SSE clients can be connected at once", async () => {
    const [a, b] = [newClient(), newClient()];
    await a.connect(new SSEClientTransport(new URL(`${http.base}/sse`)));
    await b.connect(new SSEClientTransport(new URL(`${http.base}/sse`)));
    const [first, second] = await Promise.all([a.listTools(), b.listTools()]);
    assert.equal(first.tools.length, second.tools.length);
    await Promise.all([a.close(), b.close()]);
  });

  test("serves the listing screenshots, and nothing else, under /screenshots", async () => {
    for (const name of ["product-search", "product-details", "basket", "bookable-services"]) {
      const res = await fetch(`${http.base}/screenshots/paylo-${name}.png`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/png");
      const file = readFileSync(new URL(`../docs/screenshots/paylo-${name}.png`, import.meta.url));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), file);
    }
    for (const missing of ["", "none.png", "..%2f..%2fpackage.json"]) {
      assert.notEqual((await fetch(`${http.base}/screenshots/${missing}`)).status, 200);
    }
  });

  test("handshake, health and server card report the package version", async () => {
    const client = newClient();
    await client.connect(new StreamableHTTPClientTransport(new URL(`${http.base}/mcp`)));
    const health = await (await fetch(`${http.base}/health`)).json();
    const card = await (await fetch(`${http.base}/.well-known/mcp/server-card.json`)).json();
    assert.equal(client.getServerVersion()?.version, packageVersion);
    assert.equal(health.version, packageVersion);
    assert.equal(card.version, packageVersion);
    await client.close();
  });

  test("the server card lists every tool an assistant sees, and not the view's own", async () => {
    const client = newClient();
    await client.connect(new StreamableHTTPClientTransport(new URL(`${http.base}/`)));
    const live = (await client.listTools()).tools.map((t) => t.name).filter((n) => !n.startsWith("basket_"));
    const card = await (await fetch(`${http.base}/.well-known/mcp/server-card.json`)).json();
    assert.deepEqual(card.tools.map((t: any) => t.name), live);
    for (const tool of card.tools) assert.ok(tool.title && tool.description && tool.inputSchema, tool.name);
    assert.equal(card.prompts.length, 4);
    await client.close();
  });
});

test("a session left idle is dropped, and the client is told to start again", async () => {
  const { server, base } = await listen({ sessionIdleMs: 100 });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    const client = newClient();
    await client.connect(transport);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": transport.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    assert.equal(res.status, 404);
    await client.close();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
