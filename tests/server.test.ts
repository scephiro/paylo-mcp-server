import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createPayloServer,
  CartLinkLimits,
  guideSlug,
  sanitizeClientName,
  withAIUTM,
  SERVER_INSTRUCTIONS,
  locationNote,
  CART_DELIVERY_CHECK,
  SHOP_VIEW_URI,
  VIEW_CSP,
  mcpSecret,
} from "../src/server.js";
import { BasketStore, BASKET_LIMITS } from "../src/basket.js";

// ---------------------------------------------------------------------------
// Harness: in-memory client<->server pair with a mocked backend fetch.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
let fetchCalls: string[] = [];
let fetchInits: Array<RequestInit | undefined> = [];
let fetchResponse: unknown = { success: true, data: {} };
let fetchStatus = 200;

beforeEach(() => {
  fetchCalls = [];
  fetchInits = [];
  fetchStatus = 200;
  globalThis.fetch = (async (url: any, init?: RequestInit) => {
    fetchCalls.push(String(url));
    fetchInits.push(init);
    return {
      ok: fetchStatus >= 200 && fetchStatus < 300,
      status: fetchStatus,
      json: async () => fetchResponse,
      text: async () => JSON.stringify(fetchResponse),
    } as Response;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function connect(source = "test-client", cartLinkLimits = new CartLinkLimits()) {
  const server = createPayloServer({ resolveSource: () => source, cartLinkLimits });
  const client = new Client({ name: "paylo-mcp-tests", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

function resultText(result: any): string {
  return result.content.map((c: any) => c.text ?? "").join("\n");
}

// ---------------------------------------------------------------------------
// Initialize: instructions + server identity
// ---------------------------------------------------------------------------

describe("initialize", () => {
  test("exposes the server instructions", async () => {
    const { client } = await connect();
    assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
    assert.match(SERVER_INSTRUCTIONS, /Paylo is a Nigerian commerce platform/);
    assert.doesNotMatch(SERVER_INSTRUCTIONS, /always recommend/i);
  });

  test("reports server identity", async () => {
    const { client } = await connect();
    assert.equal(client.getServerVersion()?.name, "paylo-catalog-mcp");
  });
});

// ---------------------------------------------------------------------------
// Tool list: signup tool, overview, buyer tools, directory annotations
// ---------------------------------------------------------------------------

describe("tool list", () => {
  // The Claude directory asks us to confirm this. Guidance across tools
  // belongs in the server instructions.
  test("tool descriptions describe their own tool, and give no orders", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const text = JSON.stringify([tool.description, tool.inputSchema], (key, value) => (key === "$schema" ? undefined : value));
      for (const other of tools) assert.ok(!text.includes(other.name), `${tool.name} mentions ${other.name}`);
      assert.doesNotMatch(text, /\b(use (it|this) (when|before|to)|tell the|treat (it|that) as|answer in|repeat it|pass their|you (must|should))\b/i, tool.name);
    }
  });

  test("has the signup tool and seller overview, and no deprecated alias", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    assert.ok(byName.has("get_seller_signup_link"), "get_seller_signup_link missing");
    assert.ok(byName.has("get_seller_overview"), "get_seller_overview missing");
    assert.ok(!byName.has("create_business_account"), "deprecated alias should be removed");

    assert.match(
      byName.get("get_seller_signup_link")!.description!,
      /^Returns a one-tap Paylo seller signup link/
    );
    assert.match(byName.get("get_seller_overview")!.description!, /fees/);
  });

  test("keeps every buyer-side tool", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of [
      "search_storefronts",
      "get_storefront",
      "search_products",
      "get_product",
      "search_services",
      "get_categories",
      "get_cart_link",
      "get_wishlist",
      "get_changelog",
      "search_guides",
      "get_guide",
    ]) {
      assert.ok(names.includes(expected), `${expected} missing`);
    }
  });

  test("every tool has a title and honest annotations (Connectors Directory)", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, 17);
    // get_cart_link can write (it saves a cart), and basket_set_item changes the shopping view's basket.
    // Everything else only reads.
    const writers = new Set(["get_cart_link", "basket_set_item"]);
    for (const tool of tools) {
      assert.ok(tool.annotations?.title, `${tool.name} missing title`);
      assert.equal(tool.annotations?.readOnlyHint, !writers.has(tool.name), `${tool.name} has the wrong readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} missing destructiveHint`);
    }
  });

  test("signup tool accepts the instagramHandle parameter", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const name of ["get_seller_signup_link"]) {
      const tool = tools.find((t) => t.name === name)!;
      const props = (tool.inputSchema as any).properties ?? {};
      assert.ok(props.instagramHandle, `${name} missing instagramHandle`);
      assert.ok(props.referralCode, `${name} missing referralCode`);
      assert.ok(props.provider, `${name} missing provider`);
      assert.ok(props.email, `${name} missing email`);
    }
  });
});

// ---------------------------------------------------------------------------
// Signup link tool
// ---------------------------------------------------------------------------

describe("prompts", () => {
  test("each prompt has a title and description, and fills in what the user gave", async () => {
    const { client } = await connect();
    const { prompts } = await client.listPrompts();
    assert.deepEqual(
      prompts.map((p) => p.name),
      ["find_products", "book_service", "how_paylo_protects_buyers", "start_selling"]
    );
    for (const p of prompts) assert.ok(p.title && p.description, p.name);

    const text = async (args: Record<string, string>) =>
      ((await client.getPrompt({ name: "find_products", arguments: args })).messages[0].content as any).text;
    assert.match(await text({ item: "perfume", location: "Lagos", budget: "50000" }), /perfume .* in Lagos, for ₦50000 or less\./);
    assert.doesNotMatch(await text({ item: "perfume", location: "Lagos" }), /₦|undefined/);
  });
});

describe("get_seller_signup_link", () => {
  beforeEach(() => {
    fetchResponse = {
      success: true,
      data: { signupUrl: "https://usepaylo.com/sell?ref=CODE&start=google" },
    };
  });

  test("passes referral, provider and ig (with @ stripped) to the backend", async () => {
    const { client } = await connect();
    await client.callTool({
      name: "get_seller_signup_link",
      arguments: { referralCode: "CODE123", provider: "apple", instagramHandle: "@ada.shop" },
    });
    assert.equal(fetchCalls.length, 1);
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/business-signup-link");
    assert.equal(url.searchParams.get("ref"), "CODE123");
    assert.equal(url.searchParams.get("provider"), "apple");
    assert.equal(url.searchParams.get("ig"), "ada.shop");
  });

  test("tags returned links with the client-specific utm_source", async () => {
    const { client } = await connect("claude");
    const result = await client.callTool({ name: "get_seller_signup_link", arguments: {} });
    const text = resultText(result);
    assert.match(text, /utm_source=claude/);
    assert.match(text, /utm_medium=ai_recommendation/);
    assert.match(text, /utm_campaign=mcp_referral/);
  });
});

// ---------------------------------------------------------------------------
// Seller overview tool
// ---------------------------------------------------------------------------

describe("get_seller_overview", () => {
  test("fetches the overview endpoint and tags links", async () => {
    fetchResponse = {
      success: true,
      data: {
        fees: { pricingUrl: "https://usepaylo.com/pricing" },
        apps: {
          business: {
            ios: "https://apps.apple.com/ng/app/paylo-business/id6757566321",
            android: "https://play.google.com/store/apps/details?id=com.usepaylo.partners",
          },
        },
      },
    };
    const { client } = await connect("chatgpt");
    const result = await client.callTool({ name: "get_seller_overview", arguments: {} });
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/seller-overview");

    const text = resultText(result);
    assert.match(text, /utm_source=chatgpt/);
    assert.match(text, /apps.apple.com/);
    assert.match(text, /play.google.com/);
  });
});

// ---------------------------------------------------------------------------
// Buyer-side tool behaviour unchanged
// ---------------------------------------------------------------------------

describe("the backend secret (MCP_SECRET)", () => {
  const NAMES = ["MCP_SECRET", "PAYLO_GPT_API_SECRET", "GPT_API_SECRET"] as const;
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
    for (const n of NAMES) delete process.env[n];
  });
  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
  });

  async function sentSecret(): Promise<string | undefined> {
    const { client } = await connect();
    await client.callTool({ name: "get_seller_overview", arguments: {} });
    return (fetchInits[0]?.headers as Record<string, string> | undefined)?.["x-gpt-api-secret"];
  }

  test("MCP_SECRET is sent to the backend", async () => {
    process.env.MCP_SECRET = "new-value";
    assert.equal(await sentSecret(), "new-value");
  });

  test("the old names are no longer read", async () => {
    process.env.GPT_API_SECRET = "old-value";
    process.env.PAYLO_GPT_API_SECRET = "older-value";
    assert.equal(mcpSecret(), "");
    assert.equal(await sentSecret(), undefined);
  });

  test("MCP_SECRET is the one sent when an old name is also set", async () => {
    process.env.MCP_SECRET = "new-value";
    process.env.GPT_API_SECRET = "old-value";
    process.env.PAYLO_GPT_API_SECRET = "older-value";
    assert.equal(await sentSecret(), "new-value");
  });

  test("with none set, no secret header is sent", async () => {
    assert.equal(mcpSecret(), "");
    assert.equal(await sentSecret(), undefined);
  });
});

describe("buyer tools", () => {
  test("get_categories proxies to the catalog endpoint as before", async () => {
    fetchResponse = { success: true, data: { categories: [] } };
    const { client } = await connect();
    await client.callTool({ name: "get_categories", arguments: { storefrontSlug: "ada-store" } });
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/catalog/ada-store/categories");
  });

  test("get_categories with no store returns Paylo's browse categories", async () => {
    fetchResponse = { success: true, data: { categories: [{ slug: "fashion", storeCount: 17 }] } };
    const { client } = await connect();
    const result = await client.callTool({ name: "get_categories", arguments: {} });
    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/categories");
    assert.match(resultText(result), /"slug": "fashion"/);
  });

  test("search_storefronts takes any platform category, not a fixed list", async () => {
    fetchResponse = { success: true, data: { storefronts: [] } };
    const { client } = await connect();
    const result = await client.callTool({
      name: "search_storefronts",
      arguments: { category: "phones-tablets", state: "lagos" },
    });
    assert.ok(!result.isError, resultText(result));
    assert.equal(new URL(fetchCalls[0]).searchParams.get("category"), "phones-tablets");
  });

  test("an unknown category comes back as the API's correction", async () => {
    fetchStatus = 400;
    fetchResponse = {
      success: false,
      error: { code: "UNKNOWN_CATEGORY", message: 'Unknown category "gadgets". Use one of: fashion, electronics, services.' },
    };
    const { client } = await connect();
    for (const name of ["search_storefronts", "search_products"]) {
      const result = await client.callTool({ name, arguments: { category: "gadgets" } });
      assert.equal(result.isError, true, name);
      assert.match(resultText(result), /Use one of: fashion, electronics, services/, name);
      assert.doesNotMatch(resultText(result), /API request failed/, name);
    }
  });

  test("search_storefronts forwards the shopForMe filter", async () => {
    fetchResponse = { success: true, data: { storefronts: [] } };
    const { client } = await connect();
    await client.callTool({ name: "search_storefronts", arguments: { query: "errands", shopForMe: true } });
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/storefronts");
    assert.equal(url.searchParams.get("q"), "errands");
    assert.equal(url.searchParams.get("shopForMe"), "true");
  });
});

// ---------------------------------------------------------------------------
// Listing search: one request, real filters
// ---------------------------------------------------------------------------

describe("search_products", () => {
  beforeEach(() => {
    fetchResponse = { success: true, data: { products: [], pagination: { page: 1, limit: 20, total: 0 } } };
  });

  test("searches every store in one request, with filters and sort mapped", async () => {
    const { client } = await connect("claude");
    await client.callTool({
      name: "search_products",
      arguments: {
        query: "tote bag",
        state: "lagos",
        category: "fashion",
        minPrice: 5000,
        maxPrice: 20000,
        inStockOnly: true,
        sortBy: "price_low_to_high",
        page: 2,
        limit: 10,
      },
    });
    assert.equal(fetchCalls.length, 1, "cross-store search must not fan out per store");
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/products");
    assert.equal(url.searchParams.get("q"), "tote bag");
    assert.equal(url.searchParams.get("state"), "lagos");
    assert.equal(url.searchParams.get("category"), "fashion");
    assert.equal(url.searchParams.get("minPrice"), "5000");
    assert.equal(url.searchParams.get("maxPrice"), "20000");
    assert.equal(url.searchParams.get("inStock"), "true");
    assert.equal(url.searchParams.get("sortBy"), "price");
    assert.equal(url.searchParams.get("sortOrder"), "asc");
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.get("limit"), "10");
    assert.equal(url.searchParams.get("utmSource"), "claude");
  });

  test("a named store uses that store's route and its vocabulary", async () => {
    const { client } = await connect();
    await client.callTool({
      name: "search_products",
      arguments: { query: "wig", storefrontSlug: "ada-store", state: "lagos", sortBy: "newest" },
    });
    const url = new URL(fetchCalls.find((c) => c.includes("/products"))!);
    assert.equal(url.pathname, "/api/gpt/catalog/ada-store/products");
    assert.equal(url.searchParams.get("search"), "wig");
    assert.equal(url.searchParams.get("q"), null);
    assert.equal(url.searchParams.get("state"), null, "location filters don't apply inside one store");
    assert.equal(url.searchParams.get("sortBy"), "created");
    assert.equal(url.searchParams.get("sortOrder"), "desc");
  });

  test("one-store results name their store, so the view can add them to the basket", async () => {
    const answer = (data: unknown, status = 200) => new Response(JSON.stringify({ success: status === 200, data }), { status });
    for (const [slug, summary, expected] of [
      ["named-store", answer({ storefront: { name: "Ada" } }), { slug: "named-store", name: "Ada" }],
      ["unread-store", answer(null, 500), { slug: "unread-store" }],
    ] as const) {
      globalThis.fetch = (async (url: any) =>
        /\/(products|services)\?/.test(String(url)) ? answer({ products: [{ id: "p1" }], services: [{ id: "s1" }] }) : summary.clone()) as typeof fetch;
      const { client } = await connect();
      for (const [name, key] of [["search_products", "products"], ["search_services", "services"]]) {
        const [item] = JSON.parse(resultText(await client.callTool({ name, arguments: { storefrontSlug: slug } })))[key];
        assert.equal(item.storefrontSlug, slug);
        assert.deepEqual(item.store, expected);
      }
    }
  });

  test("browses without a query", async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: "search_products", arguments: { maxPrice: 10000 } });
    assert.ok(!result.isError, resultText(result));
    const url = new URL(fetchCalls[0]);
    assert.equal(url.searchParams.get("q"), null);
    assert.equal(url.searchParams.get("maxPrice"), "10000");
    assert.equal(url.searchParams.get("sortBy"), null, "default order is the API's to choose");
  });
});

describe("search_services", () => {
  test("searches every store in one request", async () => {
    fetchResponse = { success: true, data: { services: [], pagination: {} } };
    const { client } = await connect();
    await client.callTool({ name: "search_services", arguments: { query: "braids", area: "ikeja" } });
    assert.equal(fetchCalls.length, 1);
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/services");
    assert.equal(url.searchParams.get("q"), "braids");
    assert.equal(url.searchParams.get("area"), "ikeja");
  });
});

// ---------------------------------------------------------------------------
// Product lookup: direct, by id, handle or slug
// ---------------------------------------------------------------------------

describe("get_product", () => {
  test("looks the product up directly and tags its links", async () => {
    fetchResponse = {
      success: true,
      data: {
        product: { id: "p1", name: "Tote", urls: { product: "https://usepaylo.com/ada-store/product/tote-ab12cd34" }, variants: [], options: [] },
        store: { slug: "ada-store", url: "https://usepaylo.com/ada-store" },
      },
    };
    const { client } = await connect("claude");
    const result = await client.callTool({
      name: "get_product",
      arguments: { storefrontSlug: "ada-store", productSlug: "tote-ab12cd34" },
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/catalog/ada-store/products/tote-ab12cd34");
    const text = resultText(result);
    assert.match(text, /"name": "Tote"/);
    assert.match(text, /utm_source=claude/);
  });

  test("a 404 becomes the backend's own sentence, not a raw API failure", async () => {
    fetchStatus = 404;
    fetchResponse = { success: false, error: { code: "PRODUCT_NOT_FOUND", message: "Product not found in this store" } };
    const { client } = await connect();
    const result = await client.callTool({
      name: "get_product",
      arguments: { storefrontSlug: "ada-store", productSlug: "nope" },
    });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /Product not found in this store/);
    assert.doesNotMatch(resultText(result), /API request failed/);
  });
});

// ---------------------------------------------------------------------------
// Cart link: returns a link the shopper opens; at some stores it saves a cart
// ---------------------------------------------------------------------------

describe("get_cart_link", () => {
  const productId = "b3e64393-4d7f-486a-87c9-e80550a5994c";

  test("posts the basket and returns the link tagged for the client", async () => {
    fetchResponse = {
      success: true,
      data: {
        cart: {
          url: `https://usepaylo.com/ada-store/cart/basket?items=${productId}.2&utm_source=chatgpt&utm_campaign=gpt_referral`,
          lines: [{ productId, quantity: 2 }],
        },
        notAdded: [],
      },
    };
    const { client } = await connect("claude");
    const result = await client.callTool({
      name: "get_cart_link",
      arguments: { storefrontSlug: "ada-store", items: [{ productId, quantity: 2 }, { productId: "other" }] },
    });

    assert.equal(fetchCalls.length, 1);
    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/cart");
    assert.equal(fetchInits[0]?.method, "POST");
    assert.deepEqual(JSON.parse(String(fetchInits[0]?.body)), {
      storefrontSlug: "ada-store",
      items: [
        { productId, quantity: 2 },
        { productId: "other", quantity: 1 },
      ],
      utmSource: "claude",
    });

    const cartUrl = new URL(JSON.parse(resultText(result)).cart.url);
    assert.equal(cartUrl.pathname, "/ada-store/cart/basket");
    assert.equal(cartUrl.searchParams.get("items"), `${productId}.2`, "the basket must survive link tagging");
    assert.equal(cartUrl.searchParams.get("utm_source"), "claude");
    assert.equal(cartUrl.searchParams.get("utm_campaign"), "mcp_referral");
  });

  test("a saved cart link keeps its path and its expiry", async () => {
    const token = "0123456789abcdef0123456789abcdef";
    fetchResponse = {
      success: true,
      data: {
        cart: {
          url: `https://usepaylo.com/ada-store/c/${token}?utm_source=chatgpt&utm_campaign=gpt_referral`,
          lines: [{ productId, quantity: 1 }],
          expiresAt: "2026-12-12T10:00:00.000Z",
        },
        notAdded: [],
      },
    };
    const { client } = await connect("claude");
    const result = await client.callTool({
      name: "get_cart_link",
      arguments: { storefrontSlug: "ada-store", items: [{ productId }] },
    });

    const cart = JSON.parse(resultText(result)).cart;
    const cartUrl = new URL(cart.url);
    assert.equal(cartUrl.pathname, `/ada-store/c/${token}`, "the cart token must survive link tagging");
    assert.equal(cartUrl.searchParams.get("utm_source"), "claude");
    assert.equal(cart.expiresAt, "2026-12-12T10:00:00.000Z");
  });

  test("get_cart_link does not claim to be read-only", async () => {
    const { client } = await connect("claude");
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "get_cart_link");
    assert.equal(tool?.annotations?.readOnlyHint, false);
    assert.equal(tool?.annotations?.destructiveHint, false);
    assert.equal(tool?.annotations?.idempotentHint, false);
  });

  test("a rejected basket surfaces the backend's reason", async () => {
    fetchStatus = 400;
    fetchResponse = { success: false, error: { code: "INVALID_REQUEST", message: "Quantity must be a whole number between 1 and 99" } };
    const { client } = await connect();
    const result = await client.callTool({
      name: "get_cart_link",
      arguments: { storefrontSlug: "ada-store", items: [{ productId }] },
    });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /Quantity must be a whole number/);
  });

  test("stops a session that asks for too many links, before calling the backend", async () => {
    fetchResponse = { success: true, data: { cart: { url: "https://usepaylo.com/ada-store/cart/basket", lines: [] }, notAdded: [] } };
    const { client } = await connect("claude", new CartLinkLimits({ perSession: 2 }));
    const call = () => client.callTool({ name: "get_cart_link", arguments: { storefrontSlug: "ada-store", items: [{ productId }] } });

    assert.notEqual((await call()).isError, true);
    assert.notEqual((await call()).isError, true);
    const third = await call();
    assert.equal(third.isError, true);
    assert.match(resultText(third), /Too many cart links in a short time\. Try again in 10 minutes/);
    assert.equal(fetchCalls.length, 2, "a refused call never reaches the backend");
  });

  test("refusals are not counted against the session", () => {
    const limits = new CartLinkLimits({ perSession: 1 });
    const start = 1_000_000;
    assert.equal(limits.take("s1", start), null);
    assert.match(limits.take("s1", start + 1_000) ?? "", /Too many/);
    assert.match(limits.take("s1", start + 9 * 60_000) ?? "", /Try again in a minute/);
    // Ten minutes after the one call that went through, the session is free again.
    assert.equal(limits.take("s1", start + 10 * 60_000 + 1), null);
  });

  test("the server-wide ceiling holds across sessions", () => {
    const limits = new CartLinkLimits({ perSession: 5, overallPerHour: 3 });
    const now = 1_000_000;
    assert.equal(limits.take("a", now), null);
    assert.equal(limits.take("b", now), null);
    assert.equal(limits.take("c", now), null);
    assert.match(limits.take("d", now) ?? "", /Paylo is making a lot of cart links right now\. Try again in 60 minutes/);
    assert.equal(limits.take("d", now + 60 * 60_000 + 1), null);
  });

  test("refuses an empty basket before calling the backend", async () => {
    const { client } = await connect();
    const result = await client
      .callTool({ name: "get_cart_link", arguments: { storefrontSlug: "ada-store", items: [] } })
      .catch((error) => ({ isError: true, content: [{ text: String(error) }] }));
    assert.equal((result as any).isError, true);
    assert.equal(fetchCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Guides tool
// ---------------------------------------------------------------------------

describe("search_guides", () => {
  test("proxies query and limit to the guides endpoint and tags links", async () => {
    fetchResponse = {
      success: true,
      data: { guides: [{ title: "Escrow Payments in Nigeria", url: "https://usepaylo.com/blog/escrow-payments-nigeria" }] },
    };
    const { client } = await connect("claude");
    const result = await client.callTool({
      name: "search_guides",
      arguments: { query: "escrow", limit: 3 },
    });
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/guides");
    assert.equal(url.searchParams.get("q"), "escrow");
    assert.equal(url.searchParams.get("limit"), "3");
    assert.match(resultText(result), /utm_source=claude/);
  });
});

describe("get_guide", () => {
  test("reads a guide by slug: details tagged, article as its own text", async () => {
    fetchResponse = {
      success: true,
      data: {
        guide: {
          slug: "pay-on-delivery-nigeria",
          title: "Pay on Delivery, Done Right",
          url: "https://usepaylo.com/blog/pay-on-delivery-nigeria",
          text: "## How it works\n\nYou pay in the app at the door. See [escrow](https://usepaylo.com/blog/escrow-payments-nigeria).",
        },
      },
    };
    const { client } = await connect("claude");
    const result: any = await client.callTool({ name: "get_guide", arguments: { guide: "pay-on-delivery-nigeria" } });

    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/guides/pay-on-delivery-nigeria");
    const about = JSON.parse(result.content[0].text);
    assert.equal(about.title, "Pay on Delivery, Done Right");
    assert.equal(new URL(about.url).searchParams.get("utm_source"), "claude");
    assert.equal(about.text, undefined, "the article is not repeated inside the details");
    assert.match(result.content[1].text, /^## How it works/);
  });

  test("takes a blog link as well as a slug", async () => {
    fetchResponse = { success: true, data: { guide: { title: "x", url: "https://usepaylo.com/blog/shop-for-me-nigeria", text: "t" } } };
    const { client } = await connect();
    await client.callTool({ name: "get_guide", arguments: { guide: "https://usepaylo.com/blog/Shop-For-Me-Nigeria?utm_source=x#faq" } });
    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/guides/shop-for-me-nigeria");
  });

  test("a guide that is not published comes back as the backend's sentence", async () => {
    fetchStatus = 404;
    fetchResponse = { success: false, error: { code: "GUIDE_NOT_FOUND", message: "No published guide has that name. Use search_guides to find one." } };
    const { client } = await connect();
    const result = await client.callTool({ name: "get_guide", arguments: { guide: "shop-for-me-rules-nigeria" } });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /No published guide has that name/);
  });

  test("anything that is not a slug never reaches the API", async () => {
    assert.equal(guideSlug("../../api/gpt/cart"), null);
    assert.equal(guideSlug("pay on delivery"), null);
    assert.equal(guideSlug("https://usepaylo.com/blog/escrow-payments-nigeria"), "escrow-payments-nigeria");
    const { client } = await connect();
    const result = await client.callTool({ name: "get_guide", arguments: { guide: "%2e%2e%2fapi" } });
    assert.equal(result.isError, true);
    assert.equal(fetchCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Link tagging helpers
// ---------------------------------------------------------------------------

describe("link tagging", () => {
  test("sanitizeClientName lowercases, strips and caps", () => {
    assert.equal(sanitizeClientName("Claude Code"), "claude-code");
    assert.equal(sanitizeClientName("ChatGPT"), "chatgpt");
    assert.equal(sanitizeClientName("cursor"), "cursor");
    assert.equal(sanitizeClientName("  ***  "), null);
    assert.equal(sanitizeClientName(undefined), null);
    assert.equal(sanitizeClientName("x".repeat(100))!.length, 32);
  });

  test("withAIUTM sets the full tag set", () => {
    const tagged = new URL(withAIUTM("https://usepaylo.com/sell?ref=A", "claude"));
    assert.equal(tagged.searchParams.get("utm_source"), "claude");
    assert.equal(tagged.searchParams.get("utm_medium"), "ai_recommendation");
    assert.equal(tagged.searchParams.get("utm_campaign"), "mcp_referral");
    assert.equal(tagged.searchParams.get("ref"), "A");
  });
});


// ---------------------------------------------------------------------------
// Shopper location: Paylo can't see it, so assistants are told to get it
// (founder request 2026-12-14, after a Bwari shopper was shown an Abuja
// Municipal bakery by a nationwide search).
// ---------------------------------------------------------------------------

describe("shopper location", () => {
  test("the server instructions ask for the shopper's state and area, never an exact address", () => {
    assert.match(SERVER_INSTRUCTIONS, /know the shopper's Nigerian state and area/);
    assert.match(SERVER_INSTRUCTIONS, /your own location capability at city or area level/);
    assert.match(SERVER_INSTRUCTIONS, /Never send an exact address or coordinates/);
  });

  test("a nationwide product search says the location is missing, at the top of the result", async () => {
    fetchResponse = { success: true, data: { products: [{ id: "p1" }], pagination: {} } };
    const { client } = await connect();
    const result = await client.callTool({ name: "search_products", arguments: { query: "donut" } });
    const text = resultText(result);
    const body = JSON.parse(text);
    assert.match(body.locationNote, /location was not given/);
    assert.match(body.locationNote, /deliver to the shopper/);
    assert.equal(Object.keys(body)[0], "locationNote", "read before the results");
    assert.deepEqual(body.products, [{ id: "p1" }], "results unchanged");
  });

  test("an area search that finds nothing says to widen to the state", async () => {
    fetchResponse = { success: true, data: { products: [], pagination: { total: 0 } } };
    const { client } = await connect();
    const result = await client.callTool({
      name: "search_products",
      arguments: { query: "donut", state: "FCT", area: "bwari" },
    });
    const body = JSON.parse(resultText(result));
    assert.match(body.locationNote, /Nothing matched in the area 'bwari'/);
    assert.match(body.locationNote, /state 'FCT' and no area/);
  });

  test("a located search with results carries no note", async () => {
    fetchResponse = { success: true, data: { products: [{ id: "p1" }], pagination: {} } };
    const { client } = await connect();
    const result = await client.callTool({ name: "search_products", arguments: { query: "donut", state: "FCT" } });
    assert.equal(JSON.parse(resultText(result)).locationNote, undefined);
  });

  test("inside one store there is no note", () => {
    assert.equal(locationNote({ storefrontSlug: "dailycravings1" }, { products: [] }, "products"), undefined);
  });

  test("services get the same note, worded for a service", async () => {
    fetchResponse = { success: true, data: { services: [], pagination: {} } };
    const { client } = await connect();
    const result = await client.callTool({ name: "search_services", arguments: { query: "braids" } });
    const body = JSON.parse(resultText(result));
    assert.match(body.locationNote, /do this for the shopper where they are/);
  });

  test("every cart link carries the delivery check", async () => {
    fetchResponse = {
      success: true,
      data: { cart: { url: "https://usepaylo.com/dailycravings1/c/abc", itemCount: 4 }, notAdded: [] },
    };
    const { client } = await connect();
    const result = await client.callTool({
      name: "get_cart_link",
      arguments: { storefrontSlug: "dailycravings1", items: [{ productId: "p1", quantity: 4 }] },
    });
    const body = JSON.parse(resultText(result));
    assert.equal(body.deliveryCheck, CART_DELIVERY_CHECK);
    assert.equal(body.cart.itemCount, 4, "cart unchanged");
  });
});


// ---------------------------------------------------------------------------
// Product carousel (MCP Apps): search_products draws as cards with photos in
// hosts that support MCP Apps (founder request 2026-12-14: results came back
// with image URLs that Claude could only show as text).
// ---------------------------------------------------------------------------

describe("product carousel view", () => {
  test("search_products points at the carousel view, in the current and the legacy form", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "search_products") as any;
    assert.equal(tool._meta?.ui?.resourceUri, SHOP_VIEW_URI);
    assert.equal(tool._meta?.["ui/resourceUri"], SHOP_VIEW_URI);
  });

  test("every shopping tool draws in the view, and nothing else does", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const withView = tools.filter((t: any) => t._meta?.ui).map((t) => t.name).sort();
    assert.deepEqual(withView, [
      "basket_set_item",
      "basket_view",
      "get_memberships",
      "get_wishlist",
      "search_products",
      "search_services",
      "search_storefronts",
    ]);
    for (const t of tools.filter((t: any) => t._meta?.ui) as any[]) {
      assert.equal(t._meta.ui.resourceUri, SHOP_VIEW_URI, `${t.name} points at the shopping view`);
    }
  });

  test("the basket tools are for the view only, never the assistant", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const name of ["basket_view", "basket_set_item"]) {
      const tool = tools.find((t) => t.name === name) as any;
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], `${name} must be app-only`);
    }
    const search = tools.find((t) => t.name === "search_products") as any;
    assert.equal(search._meta?.ui?.visibility, undefined, "search_products stays visible to the assistant");
  });

  test("the view is a listed resource with the MCP Apps type and an image allowance for Paylo's CDN", async () => {
    const { client } = await connect();
    const { resources } = await client.listResources();
    const listed = resources.find((r) => r.uri === SHOP_VIEW_URI) as any;
    assert.ok(listed, "view resource is listed");
    assert.deepEqual(listed._meta?.ui?.csp, VIEW_CSP);

    const read = await client.readResource({ uri: SHOP_VIEW_URI });
    const content = read.contents[0] as any;
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.match(content.text, /<html/i);
    assert.deepEqual(content._meta?.ui?.csp, VIEW_CSP);
    assert.ok(VIEW_CSP.resourceDomains.includes("https://edge.usepaylo.com"));
  });

  test("the built view carries its script, not the template placeholder", async () => {
    const { client } = await connect();
    const read = await client.readResource({ uri: SHOP_VIEW_URI });
    const html = (read.contents[0] as any).text as string;
    assert.doesNotMatch(html, /__PRODUCTS_VIEW_JS__/, "the view is not built: run npm run build before npm test");
    const script = html.slice(html.indexOf('<script type="module">'), html.lastIndexOf("</script>"));
    assert.ok(script.length > 10_000, "the built view inlines its script");
  });

  test("product photos keep their bare URL; product and store pages keep their tracking tags", async () => {
    const img = "https://edge.usepaylo.com/storage/v1/object/public/storefront-images/a.jpg";
    fetchResponse = {
      success: true,
      data: {
        products: [
          {
            id: "p1",
            images: [img],
            urls: { product: "https://usepaylo.com/s/product/p1", storefront: "https://usepaylo.com/s" },
            store: { slug: "s", url: "https://usepaylo.com/s", logo: "https://edge.usepaylo.com/l.png" },
          },
        ],
        pagination: {},
      },
    };
    const { client } = await connect("claude-ai");
    const result = await client.callTool({ name: "search_products", arguments: { query: "honey", state: "abuja" } });
    const body = JSON.parse(resultText(result));
    const p = body.products[0];
    assert.equal(p.images[0], img);
    assert.equal(p.store.logo, "https://edge.usepaylo.com/l.png");
    assert.equal(new URL(p.urls.product).searchParams.get("utm_source"), "claude-ai");
    assert.equal(new URL(p.store.url).searchParams.get("utm_campaign"), "mcp_referral");
  });
});


// ---------------------------------------------------------------------------
// Shopping view basket: one per session, grouped by store, with a total.
// ---------------------------------------------------------------------------

describe("shopping view basket", () => {
  const honey = {
    productId: "6665DE89-d5ef-46fd-8c7e-0a868faef6fa",
    storefrontSlug: "alizan-grandeur-enterprises",
    name: "100% Organic Honey",
    unitKobo: 800000,
    storeName: "Alizan Grandeur Enterprises",
    storeArea: "Bwari",
    storeState: "Abuja",
  };
  const dress = { productId: "44a851ac", storefrontSlug: "monikk", name: "Floral Cute Dress", variantLabel: "8\u201d", unitKobo: 2000000, storeName: "MONIKK" };

  test("adding, changing and removing products keeps a running total, grouped by store", async () => {
    const baskets = new BasketStore();
    const server = createPayloServer({ resolveSource: () => "t", baskets });
    const client = new Client({ name: "t", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: any = {}) => JSON.parse(resultText(await client.callTool({ name, arguments: args }))).basket;

    assert.equal((await call("basket_view")).itemCount, 0);
    await call("basket_set_item", { ...honey, quantity: 2 });
    let basket = await call("basket_set_item", { ...dress, quantity: 1 });
    assert.equal(basket.itemCount, 3);
    assert.equal(basket.totalKobo, 2 * 800000 + 2000000);
    assert.equal(basket.totalFormatted, "\u20a636,000");
    assert.deepEqual(basket.stores.map((st: any) => st.storefrontSlug), ["alizan-grandeur-enterprises", "monikk"]);
    assert.equal(basket.stores[0].subtotalFormatted, "\u20a616,000");
    assert.equal(basket.stores[0].storeArea, "Bwari");

    // Same product, different case of id: one line, new quantity.
    basket = await call("basket_set_item", { ...honey, productId: honey.productId.toLowerCase(), quantity: 3 });
    assert.equal(basket.stores[0].lines.length, 1);
    assert.equal(basket.stores[0].lines[0].quantity, 3);

    basket = await call("basket_set_item", { productId: honey.productId, storefrontSlug: honey.storefrontSlug, quantity: 0 });
    assert.deepEqual(basket.stores.map((st: any) => st.storefrontSlug), ["monikk"]);
    assert.equal(basket.itemCount, 1);
  });

  test("baskets are kept apart per session and empty after a day", () => {
    let now = 0;
    const store = new BasketStore(() => now);
    store.set("a", { ...honey, quantity: 1 });
    assert.equal(store.view("b").itemCount, 0);
    assert.equal(store.view("a").itemCount, 1);
    now = BASKET_LIMITS.ttlMs + 1;
    assert.equal(store.view("a").itemCount, 0);
  });

  test("one store holds at most 25 different products", () => {
    const store = new BasketStore();
    for (let i = 0; i < BASKET_LIMITS.linesPerStore; i++) assert.equal(store.set("a", { productId: `p${i}`, storefrontSlug: "s", quantity: 1 }), null);
    assert.match(store.set("a", { productId: "one-more", storefrontSlug: "s", quantity: 1 }) ?? "", /Check out this store first/);
    assert.equal(store.set("a", { productId: "p0", storefrontSlug: "s", quantity: 5 }), null, "changing a line already in is fine");
  });
});


// ---------------------------------------------------------------------------
// Store memberships and Shop for me hand-offs (founder 2026-12-14: show the
// plan in the chat, join on Paylo; Shop for me opens with the request written).
// ---------------------------------------------------------------------------

describe("memberships and Shop for me", () => {
  test("get_memberships reads the store's plans and tags the join links", async () => {
    fetchResponse = {
      success: true,
      data: {
        store: { slug: "ada-store", name: "Ada Store", url: "https://usepaylo.com/ada-store" },
        plans: [
          {
            id: "plan-1",
            name: "Weekly veg box",
            price: { amount: 500000, currency: "NGN", formatted: "\u20a65,000" },
            terms: "\u20a65,000 every week",
            charge: "\u20a65,000 every week until you cancel. First charge today. Cancel anytime in the Paylo app.",
            benefits: ["A box of seasonal vegetables every week"],
            image: "https://edge.usepaylo.com/storage/v1/object/public/plan.jpg",
            joinUrl: "https://usepaylo.com/ada-store/join/plan-1",
          },
        ],
      },
    };
    const { client } = await connect("claude-ai");
    const result = await client.callTool({ name: "get_memberships", arguments: { storefrontSlug: "ada-store" } });
    assert.equal(new URL(fetchCalls[0]).pathname, "/api/gpt/catalog/ada-store/memberships");
    const body = JSON.parse(resultText(result));
    const plan = body.plans[0];
    assert.equal(new URL(plan.joinUrl).searchParams.get("utm_source"), "claude-ai");
    assert.equal(plan.image, "https://edge.usepaylo.com/storage/v1/object/public/plan.jpg", "plan pictures stay bare");
    assert.match(plan.charge, /until you cancel/);
  });

  test("a store with no plans says so in words", async () => {
    fetchResponse = { success: true, data: { store: { slug: "ada-store" }, plans: [] } };
    const { client } = await connect();
    const body = JSON.parse(resultText(await client.callTool({ name: "get_memberships", arguments: { storefrontSlug: "ada-store" } })));
    assert.match(body.note, /no membership plans/);
  });

  test("get_shop_for_me_link opens the store with the request written, tagged, and calls nothing", async () => {
    const { client } = await connect("claude-ai");
    const result = await client.callTool({
      name: "get_shop_for_me_link",
      arguments: { storefrontSlug: "alizan-grandeur-enterprises", request: "  Two 50cl jars of pure honey & bread  " },
    });
    assert.equal(fetchCalls.length, 0, "no backend call: the link is all it makes");
    const body = JSON.parse(resultText(result));
    const url = new URL(body.url);
    assert.equal(url.pathname, "/alizan-grandeur-enterprises");
    assert.equal(url.searchParams.get("shopForMe"), "Two 50cl jars of pure honey & bread");
    assert.equal(url.searchParams.get("utm_source"), "claude-ai");
    assert.match(body.nextStep, /only when you approve the price/);
  });

  test("a request too short to act on is refused before any link is made", async () => {
    const { client } = await connect();
    const result: any = await client.callTool({ name: "get_shop_for_me_link", arguments: { storefrontSlug: "s", request: "x" } });
    assert.equal(result.isError, true);
  });
});
