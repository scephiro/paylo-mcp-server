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
} from "../src/server.js";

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
    assert.equal(tools.length, 13);
    for (const tool of tools) {
      assert.ok(tool.annotations?.title, `${tool.name} missing title`);
      // get_cart_link is the one tool that can write: at a store with saved
      // carts on, it saves a cart. Everything else only reads.
      assert.equal(tool.annotations?.readOnlyHint, tool.name !== "get_cart_link", `${tool.name} has the wrong readOnlyHint`);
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
    assert.equal(fetchCalls.length, 1);
    const url = new URL(fetchCalls[0]);
    assert.equal(url.pathname, "/api/gpt/catalog/ada-store/products");
    assert.equal(url.searchParams.get("search"), "wig");
    assert.equal(url.searchParams.get("q"), null);
    assert.equal(url.searchParams.get("state"), null, "location filters don't apply inside one store");
    assert.equal(url.searchParams.get("sortBy"), "created");
    assert.equal(url.searchParams.get("sortOrder"), "desc");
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
