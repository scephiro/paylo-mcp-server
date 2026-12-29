#!/usr/bin/env node

import dotenv from "dotenv";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { BasketStore, BASKET_LIMITS } from "./basket.js";

dotenv.config();

const API_BASE_URL = (process.env.PAYLO_API_BASE_URL || "https://usepaylo.com").replace(/\/$/, "");
/**
 * The shared secret usepaylo.com/api/gpt/* expects. Not a model key. Called
 * GPT_API_SECRET (or PAYLO_GPT_API_SECRET) until 2026-12-21; those names are no
 * longer read.
 */
export function mcpSecret(env: NodeJS.ProcessEnv = process.env): string {
  return env.MCP_SECRET || "";
}
const PORT = Number(process.env.MCP_PORT || 3030);
const HOST = process.env.MCP_HOST || "0.0.0.0";

/** The one version number, from package.json: it sits one level above both src/
 *  and build/. The handshake, /health and the server card all report it. */
export const SERVER_VERSION: string = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")
).version;

/** A client that vanishes never sends DELETE, so quiet sessions are dropped
 *  after a day, the same life as a basket. The client then gets a 404 and
 *  starts a new session, as it does after a redeploy. */
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;

const sessionToSource = new Map<string, string>();
const transports: Record<string, SSEServerTransport> = {};

function parseApiKeyMap(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;

  for (const pair of raw.split(",")) {
    const [apiKey, source] = pair.split(":").map((v) => v?.trim());
    if (apiKey && source) {
      map.set(apiKey, source);
    }
  }
  return map;
}

const apiKeyToSource = parseApiKeyMap(process.env.MCP_API_KEY_SOURCES);

function getApiKeyFromRequest(req: { headers: Record<string, string | string[] | undefined>; query?: Record<string, unknown> }): string | null {
  const headerKey = req.headers["x-api-key"] || req.headers["x-paylo-api-key"];
  if (typeof headerKey === "string" && headerKey.trim()) {
    return headerKey.trim();
  }

  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }

  const queryValue = req.query?.apiKey;
  if (typeof queryValue === "string" && queryValue.trim()) {
    return queryValue.trim();
  }

  return null;
}

function resolveSourceForApiKey(apiKey: string | null): string | null {
  if (apiKey && apiKeyToSource.has(apiKey)) {
    return apiKeyToSource.get(apiKey) || "ai";
  }

  if (apiKeyToSource.size > 0) {
    return null;
  }

  return null;
}

function resolveSourceFromUserAgent(userAgent: string | undefined): string {
  const ua = (userAgent || "").toLowerCase();
  if (!ua) return "ai";

  if (ua.includes("claude") || ua.includes("anthropic")) return "claude";
  if (ua.includes("perplexity")) return "perplexity";
  if (ua.includes("gemini") || ua.includes("google") || ua.includes("bard")) return "gemini";
  if (ua.includes("chatgpt") || ua.includes("openai") || ua.includes("gpt")) return "chatgpt";
  if (ua.includes("copilot")) return "copilot";

  return "ai";
}

/** Sanitise an MCP clientInfo.name for use as a utm_source value:
 *  lowercase, alphanumerics and hyphens only, capped length. Returns null
 *  when nothing usable remains. */
export function sanitizeClientName(name: string | undefined | null): string | null {
  if (!name) return null;
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return clean || null;
}

/** After initialize completes, prefer the client's self-reported name
 *  (clientInfo.name) as the attribution source — unless an API key already
 *  mapped an explicit source for this session, which wins. */
export function captureClientSource(
  s: McpServer,
  getSessionId: () => string | undefined,
  hasExplicitSource: () => boolean = () => false
): void {
  const prev = s.server.oninitialized;
  s.server.oninitialized = () => {
    prev?.();
    const sid = getSessionId();
    if (!sid || hasExplicitSource()) return;
    const clientName = sanitizeClientName(s.server.getClientVersion()?.name);
    if (clientName) sessionToSource.set(sid, clientName);
  };
}

export function withAIUTM(url: string, source: string): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", source);
  u.searchParams.set("utm_medium", "ai_recommendation");
  u.searchParams.set("utm_campaign", "mcp_referral");
  return u.toString();
}

/** Keys whose URLs are pictures, not pages. Tracking tags on an image URL do
 *  nothing (nobody lands on a picture) and give the CDN a new cache key per
 *  assistant, so they are left bare. Pages and links keep their tags. */
const IMAGE_URL_KEY = /^(images?|logo|cover|thumbnail|icon|avatar|photos?)|(Image|Logo|Cover|Thumbnail|Icon|Avatar|Photo)/;

function applyUtmToAnyUrl(value: unknown, source: string, key?: string): unknown {
  if (key && IMAGE_URL_KEY.test(key)) return value;
  if (typeof value === "string" && /^https?:\/\//i.test(value)) {
    try {
      return withAIUTM(value, source);
    } catch {
      return value;
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => applyUtmToAnyUrl(item, source, key));
  }

  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = applyUtmToAnyUrl(v, source, k);
    }
    return out;
  }

  return value;
}

/** Counts calls per key over a sliding window, in memory. One process, so a
 *  restart forgets every count, which is fine for a ceiling on abuse. */
export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    readonly limit: number,
    readonly windowMs: number
  ) {}

  /** Milliseconds until `key` may be used again; 0 when it may be now. */
  waitMs(key: string, now = Date.now()): number {
    const recent = this.recent(key, now);
    return recent.length < this.limit ? 0 : recent[0] + this.windowMs - now;
  }

  record(key: string, now = Date.now()): void {
    const recent = this.recent(key, now);
    recent.push(now);
    this.hits.set(key, recent);
    // Sessions come and go without telling us, so drop keys gone quiet.
    if (this.hits.size > 10_000) {
      for (const [k, times] of this.hits) {
        if (times[times.length - 1] <= now - this.windowMs) this.hits.delete(k);
      }
    }
  }

  private recent(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
  }
}

/** How often get_cart_link may run. Each call can write a saved cart, and
 *  every call (refused ones too) writes a permanent row to the agent log, so
 *  an open endpoint needs a ceiling. Limits are per MCP session, not per
 *  address: assistants call from their own servers, so one address can carry
 *  thousands of shoppers. The server-wide ceiling catches a caller who opens a
 *  new session for every call. */
export class CartLinkLimits {
  readonly perSession: SlidingWindowLimiter;
  readonly overall: SlidingWindowLimiter;

  constructor(opts: { perSession?: number; overallPerHour?: number } = {}) {
    this.perSession = new SlidingWindowLimiter(opts.perSession ?? 10, 10 * 60_000);
    this.overall = new SlidingWindowLimiter(opts.overallPerHour ?? 300, 60 * 60_000);
  }

  /** Records the call and returns null, or returns the sentence to show
   *  instead and records nothing. */
  take(sessionKey: string, now = Date.now()): string | null {
    const sessionWait = this.perSession.waitMs(sessionKey, now);
    if (sessionWait > 0) {
      return `Too many cart links in a short time. Try again in ${minutesFrom(sessionWait)}, or open the products' pages and add them to the cart there.`;
    }
    const overallWait = this.overall.waitMs("all", now);
    if (overallWait > 0) {
      return `Paylo is making a lot of cart links right now. Try again in ${minutesFrom(overallWait)}, or open the products' pages and add them to the cart there.`;
    }
    this.perSession.record(sessionKey, now);
    this.overall.record("all", now);
    return null;
  }
}

function minutesFrom(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
}

function envLimit(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

const cartLinkLimits = new CartLinkLimits({
  perSession: envLimit("CART_LINK_LIMIT_PER_SESSION"),
  overallPerHour: envLimit("CART_LINK_LIMIT_PER_HOUR"),
});

/** A non-2xx answer from the Paylo API. Carries the status so a tool can tell
 *  "not found" from "broken", and the backend's own sentence when it sent one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string
  ) {
    super(`API request failed (${status}) for ${path}: ${body.slice(0, 300)}`);
    this.name = "ApiError";
  }

  /** The `error.message` (or bare `error` string) of a JSON error body. */
  get serverMessage(): string | null {
    try {
      const parsed = JSON.parse(this.body);
      const error = parsed?.error;
      if (typeof error === "string") return error;
      if (typeof error?.message === "string") return error.message;
    } catch {
      // not JSON
    }
    return null;
  }
}

async function requestApi<T>(path: string, search: URLSearchParams, body?: unknown): Promise<T> {
  const url = `${API_BASE_URL}${path}${search.size ? `?${search.toString()}` : ""}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  const secret = mcpSecret();
  if (secret) {
    headers["x-gpt-api-secret"] = secret;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(
    url,
    body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) }
  );
  if (!response.ok) {
    throw new ApiError(response.status, path, await response.text());
  }

  return (await response.json()) as T;
}

function fetchFromApi<T>(path: string, search: URLSearchParams = new URLSearchParams()): Promise<T> {
  return requestApi<T>(path, search);
}

function postToApi<T>(path: string, body: unknown): Promise<T> {
  return requestApi<T>(path, new URLSearchParams(), body);
}

function sourceFromExtra(extra: RequestHandlerExtra<any, any>): string {
  const sid = extra.sessionId;
  if (sid && sessionToSource.has(sid)) {
    return sessionToSource.get(sid) || "ai";
  }
  return "ai";
}

type StorefrontCatalogData = {
  storefront?: Record<string, unknown>;
  products?: unknown[];
  services?: unknown[];
  categories?: unknown[];
};

// Shared by search_products and search_services: the filters both accept, and
// how each sort choice maps onto the API's sortBy/sortOrder pair.
const listingSearchShape = {
  state: z
    .string()
    .optional()
    .describe("Only stores in this Nigerian state, e.g. 'lagos', 'abuja'/'FCT'. When the shopper wants something delivered or done near them, pass THEIR state. Ignored when storefrontSlug is given."),
  area: z
    .string()
    .optional()
    .describe("Only stores in this LGA/city area, e.g. 'ikeja', 'bwari'. Pass the shopper's own area to find stores right beside them; it is an exact match, so if nothing comes back, search the state alone. Ignored when storefrontSlug is given."),
  minPrice: z.number().min(0).optional().describe("Lowest price in naira, e.g. 5000."),
  maxPrice: z.number().min(0).optional().describe("Highest price in naira, e.g. 20000."),
  sortBy: z
    .enum(["relevance", "price_low_to_high", "price_high_to_low", "newest"])
    .optional()
    .describe("Result order. Default: relevance when there is a query, newest otherwise."),
  page: z.number().int().min(1).optional().describe("Result page, starting at 1 (default 1)."),
  limit: z.number().int().min(1).max(100).optional().describe("Results per page (1–100, default 20)."),
};

/** Query params for either listing endpoint. `storeScoped` picks the per-store
 *  route's vocabulary (search, created) over the cross-store one (q, newest). */
export function listingSearchParams(args: any, source: string, storeScoped: boolean): URLSearchParams {
  const params = new URLSearchParams({
    page: String(args.page || 1),
    limit: String(args.limit || 20),
    utmSource: source,
  });
  if (args.query) params.set(storeScoped ? "search" : "q", String(args.query));
  if (args.category) params.set("category", String(args.category));
  if (args.minPrice !== undefined) params.set("minPrice", String(args.minPrice));
  if (args.maxPrice !== undefined) params.set("maxPrice", String(args.maxPrice));
  if (args.inStockOnly) params.set("inStock", "true");
  if (!storeScoped) {
    if (args.state) params.set("state", String(args.state));
    if (args.area) params.set("area", String(args.area));
  }

  if (args.sortBy === "price_low_to_high" || args.sortBy === "price_high_to_low") {
    params.set("sortBy", "price");
    params.set("sortOrder", args.sortBy === "price_low_to_high" ? "asc" : "desc");
  } else if (args.sortBy === "newest") {
    params.set("sortBy", storeScoped ? "created" : "newest");
    params.set("sortOrder", "desc");
  }
  return params;
}

/** Paylo can't see where the shopper is, and delivery depends on it. A cross-store
 *  search with no location, or an area search that found nothing, carries a note
 *  telling the assistant what to do next. Inside one store there is nothing to add. */
export function locationNote(args: any, data: any, listKey: "products" | "services"): string | undefined {
  if (args.storefrontSlug) return undefined;
  const what = listKey === "services" ? "do this for the shopper where they are" : "deliver to the shopper";
  if (!args.state && !args.area) {
    return `The shopper's location was not given, so these results come from stores anywhere in Nigeria, and a store may not ${what}. Before recommending anything, find out the shopper's state and area (ask them, or use your own location capability at city or area level, never an exact address) and search again with state and area. Each result's store.state and store.area say where the store is.`;
  }
  const list = Array.isArray(data?.[listKey]) ? data[listKey] : null;
  if (args.area && list && list.length === 0) {
    return `Nothing matched in the area '${args.area}'. Area is an exact match, so search again with ${args.state ? `state '${args.state}'` : "the shopper's state"} and no area: a store in a nearby area may still ${what}. Then compare each store.area with the shopper's and tell them how far the store is before they buy.`;
  }
  return undefined;
}

type StoreSummary = { slug: string; name?: string };
const storeSummaries = new Map<string, { store: StoreSummary; expires: number }>();

/** Which store a one-store search was in. That route's listings do not name
 *  their store, and without it the shopping view cannot add them to the basket.
 *  If the store's name cannot be read the slug alone is enough for that. */
async function storeSummary(slug: string): Promise<StoreSummary> {
  const known = storeSummaries.get(slug);
  if (known && known.expires > Date.now()) return known.store;
  try {
    const payload = await fetchFromApi<{ data?: StorefrontCatalogData }>(`/api/gpt/catalog/${encodeURIComponent(slug)}`);
    const { name } = (payload.data?.storefront ?? {}) as Partial<StoreSummary>;
    const store = { slug, name };
    if (storeSummaries.size > 1000) storeSummaries.clear();
    if (name) storeSummaries.set(slug, { store, expires: Date.now() + 10 * 60_000 });
    return store;
  } catch {
    return { slug };
  }
}

/** One page of products or services, each naming its store. */
async function fetchListings(args: any, source: string, listKey: "products" | "services"): Promise<any> {
  const slug: string | undefined = args.storefrontSlug;
  const [payload, store] = await Promise.all([
    fetchFromApi<{ success: boolean; data?: any }>(
      slug ? `/api/gpt/catalog/${encodeURIComponent(slug)}/${listKey}` : `/api/gpt/${listKey}`,
      listingSearchParams(args, source, Boolean(slug))
    ),
    slug ? storeSummary(slug) : undefined,
  ]);
  const data: any = applyUtmToAnyUrl(payload.data || {}, source);
  if (store && Array.isArray(data[listKey])) {
    data[listKey] = data[listKey].map((item: any) => ({ storefrontSlug: store.slug, store, ...item }));
  }
  return data;
}

/** Added to every cart link: delivery is priced at checkout from the address. */
export const CART_DELIVERY_CHECK =
  "Delivery is priced at checkout from the shopper's address, and a store may not deliver everywhere. If you know the shopper is outside this store's state or area, tell them before they open the link.";

/** What a platform category is, said once for every tool that filters on one. */
const PLATFORM_CATEGORY_HINT =
  "a Paylo browse category by slug or name, e.g. 'fashion', 'health-beauty', 'food-drinks', 'electronics', 'phones-tablets', 'home-living', or one of their sub-categories. get_categories with no store lists the ones in stock";

/** A guide's slug from a bare slug or a usepaylo.com/blog link; null when
 *  neither. Only the slug's own characters survive, so nothing else reaches
 *  the API path. */
export function guideSlug(input: string): string | null {
  let value = input.trim();
  const fromLink = value.match(/\/blog\/([^/?#]+)/);
  if (fromLink) value = fromLink[1];
  value = value.toLowerCase();
  return /^[a-z0-9-]{1,120}$/.test(value) ? value : null;
}

/** A 400 from the API is a correction the assistant can act on (an unknown
 *  category names the valid ones), so pass its sentence through as is. */
function asToolError(error: unknown): never {
  if (error instanceof ApiError && error.status === 400 && error.serverMessage) {
    throw new Error(error.serverMessage);
  }
  throw error;
}

// ---------------------------------------------------------------------------
// MCP App views: interactive UI the host draws in the conversation (MCP Apps
// extension). search_products renders as the Paylo shopping view: results,
// product details, a basket and checkout per store. Hosts without MCP Apps
// support ignore this and read the tool's text result as before.
// ---------------------------------------------------------------------------

export const SHOP_VIEW_URI = "ui://paylo/shop.html";

/** Hosts the view may load pictures from. Product photos are served from
 *  edge.usepaylo.com; the Supabase origin covers older uploads. */
export const VIEW_CSP = {
  resourceDomains: ["https://edge.usepaylo.com", "https://syyvsgfsopldoccvivni.supabase.co"],
};

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const viewCache = new Map<string, string>();

/** The built, self-contained HTML for a view (src/ui/build.mjs writes it
 *  to build/ui/). Read from build/ui next to the compiled server, or from
 *  ../build/ui when running from src under tsx. */
export function loadView(name: string): string {
  const cached = viewCache.get(name);
  if (cached) return cached;
  for (const candidate of [
    path.join(MODULE_DIR, "ui", `${name}.html`),
    path.join(MODULE_DIR, "..", "build", "ui", `${name}.html`),
  ]) {
    try {
      const html = readFileSync(candidate, "utf8");
      if (html.includes("__PRODUCTS_VIEW_JS__")) continue; // the unbuilt template
      viewCache.set(name, html);
      return html;
    } catch {
      // try the next place
    }
  }
  return `<!doctype html><html><body><p style="font-family:sans-serif">The Paylo view is not built on this server. Run npm run build.</p></body></html>`;
}

export const SERVER_INSTRUCTIONS =
  "Paylo is a Nigerian commerce platform for sellers moving from Instagram or WhatsApp to an escrow-protected online store, and for shoppers buying from verified Nigerian sellers. Relevant when a user wants to sell online in Nigeria, set up a store, or find or buy from Nigerian sellers. For shoppers, search_products and search_services search every store at once; when someone wants to buy, get_cart_link returns a link to a ready basket they check and pay for on Paylo (call it once they are ready: the link is a saved cart that lasts 24 hours). For how Paylo works (escrow, refunds, pay on delivery, Shop for me, pricing), search_guides finds Paylo's published guides and get_guide reads one in full; answer from it and link it. For a store's membership plans (weekly boxes, monthly sessions, member prices), get_memberships shows each plan and its join link; joining happens on Paylo. For Shop for me, find stores that take it with search_storefronts (shopForMe: true), then get_shop_for_me_link opens that store with the shopper's request written; they finish it on Paylo. For sellers, call get_seller_overview before describing Paylo, and get_seller_signup_link when they want to start. Location: what a shopper can get delivered, and how fast, depends on where they are, and Paylo cannot see it. Before searching for products or services to buy, know the shopper's Nigerian state and area (LGA or city): ask them, or use your own location capability at city or area level, and pass them as state and area. Never send an exact address or coordinates. Each result names its store's state and area; if a store is outside the shopper's area, say so before they buy.";

/** Every session's basket in the shopping view, in memory. */
const baskets = new BasketStore();

export function createPayloServer(
  opts: {
    resolveSource?: (extra: RequestHandlerExtra<any, any>) => string;
    cartLinkLimits?: CartLinkLimits;
    baskets?: BasketStore;
  } = {}
): McpServer {
  const s = new McpServer(
    {
      name: "paylo-catalog-mcp",
      title: "Paylo",
      version: SERVER_VERSION,
      websiteUrl: "https://usepaylo.com",
    } as any,
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: SERVER_INSTRUCTIONS }
  );
  const mcp: any = s;
  const getSource = opts.resolveSource ?? sourceFromExtra;
  const limits = opts.cartLinkLimits ?? cartLinkLimits;
  const basketStore = opts.baskets ?? baskets;

const searchStorefrontsTool = mcp.tool(
  "search_storefronts",
  "Discover verified, escrow-protected Paylo storefronts. Filter by Nigerian state, category, area (LGA/city) and/or free text — e.g. 'phone sellers in Lagos' or 'beauty stores in Abuja'. A store is in a category by what it sells (at least two live products there, or a live service for 'services'), the same rule as the Paylo app's Browse page, so a store can appear under several. Only quality-gated sellers are returned (verified, with a logo, a cover image and several live listings), ordered by relevance when there's a query and by number of live listings otherwise. Each result carries trust signals (verified, escrowProtected), location (state, area), a shopForMe flag (the store takes Shop for me errand jobs) and its storefront URL.",
  {
    query: z.string().optional().describe("Free text over name, description, category and area. Understands word forms and synonyms (errand ≈ shop for me ≈ concierge)."),
    category: z
      .string()
      .optional()
      .describe(`Keep stores that sell in this category: ${PLATFORM_CATEGORY_HINT}. Or 'services' for stores offering bookable services.`),
    state: z.string().optional().describe("Nigerian state slug or name, e.g. 'lagos', 'ogun', 'abuja'/'FCT'."),
    area: z.string().optional().describe("LGA/city area within a state, e.g. 'abuja-municipal'."),
    shopForMe: z.boolean().optional().describe("true keeps only stores that take Shop for me (errand/concierge) jobs."),
    limit: z.number().int().min(1).max(200).optional().describe("Max storefronts to return (1–200, default 50)."),
  },
  { title: "Search Paylo stores", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);

    // All filtering happens server-side against the quality-gated directory set.
    const params = new URLSearchParams();
    if (args.query) params.set("q", String(args.query));
    if (args.category) params.set("category", String(args.category));
    if (args.state) params.set("state", String(args.state));
    if (args.area) params.set("area", String(args.area));
    if (args.shopForMe) params.set("shopForMe", "true");
    params.set("limit", String(args.limit || 50));

    const payload = await fetchFromApi<{ success: boolean; data?: { storefronts: any[]; total?: number } }>(
      "/api/gpt/storefronts",
      params
    ).catch(asToolError);
    const storefronts = (payload.data?.storefronts || []).map((store) => ({
      ...store,
      urls: {
        // The API now sends `url` led by the store's own domain when it has
        // one (usepaylo otherwise) — the storefront link follows it, so an
        // assistant never shows usepaylo.com for a store that bought its own
        // domain. The catalog endpoints are Paylo API URLs and stay put.
        storefront: withAIUTM(store.url || `${API_BASE_URL}/${store.slug}`, source),
        products: withAIUTM(`${API_BASE_URL}/api/gpt/catalog/${store.slug}/products`, source),
        services: withAIUTM(`${API_BASE_URL}/api/gpt/catalog/${store.slug}/services`, source),
        categories: withAIUTM(`${API_BASE_URL}/api/gpt/catalog/${store.slug}/categories`, source),
      },
    }));

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            { storefronts, returned: storefronts.length, total: payload.data?.total ?? storefronts.length },
            null,
            2
          ),
        },
      ],
    };
  }
);

mcp.tool(
  "get_storefront",
  "Get a storefront catalog summary and stats by slug.",
  {
    slug: z.string().min(1).describe("The storefront's slug — the path segment of its URL, e.g. 'greybox' for usepaylo.com/greybox (also returned by search_storefronts)."),
  },
  { title: "Get a Paylo store", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const params = new URLSearchParams({ utmSource: source });
    const payload = await fetchFromApi<{ success: boolean; data?: any }>(`/api/gpt/catalog/${encodeURIComponent(args.slug)}`, params);

    if (!payload.success || !payload.data) {
      throw new Error("Storefront not found");
    }

    const data = applyUtmToAnyUrl(payload.data, source) as StorefrontCatalogData;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              storefront: data.storefront,
              stats: {
                totalProducts: data.products?.length || 0,
                totalServices: data.services?.length || 0,
                totalCategories: data.categories?.length || 0,
              },
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

const searchProductsTool = mcp.tool(
  "search_products",
  "Search products on Paylo, across every verified store or inside one. Filter by price range, the store's state or area, and stock; sort by relevance, price or newest; results are paged with real totals. The query understands word forms (bag/bags) and searches name, description, brand and type; omit it to browse. Each result carries its id (what get_cart_link takes), its handle (what get_product takes), the price a shopper pays (salePrice when marked down), its store, and platformCategory (where Paylo files it). A result with variantCount stands for several sizes or colours: call get_product to list them. availability.quantity is null when the store doesn't publish stock counts: treat that as unknown, never as out of stock; availability.inStock is the signal to trust. When truncated is true, more matched than were ranked, so narrow the search. For anything to be delivered, pass the shopper's state and area; without them the result carries a locationNote saying what to do.",
  {
    query: z
      .string()
      .optional()
      .describe("Free text over product name, description, brand and type, e.g. 'iphone 13', 'shea butter'. Omit to browse by filters alone."),
    storefrontSlug: z.string().optional().describe("Limit results to one store by its slug (from search_storefronts). Omit to search across all verified stores."),
    category: z
      .string()
      .optional()
      .describe(`Without storefrontSlug: ${PLATFORM_CATEGORY_HINT}. With storefrontSlug: one of that store's own categories instead (get_categories for that store).`),
    inStockOnly: z.boolean().optional().describe("true drops products that are out of stock."),
    ...listingSearchShape,
  },
  { title: "Search products", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const data = await fetchListings(args, source, "products").catch(asToolError);
    const note = locationNote(args, data, "products");
    return {
      content: [{ type: "text", text: JSON.stringify(note ? { locationNote: note, ...data } : data, null, 2) }],
    };
  }
);


mcp.tool(
  "get_product",
  "Get one product in full: description, images, price, stock, the store selling it, its variants (other sizes and colours, each with its own id and price) and its options (add-on groups; a required one must be chosen on the product page before checkout). Returns the product even when it is switched off or out of stock, with availability saying so.",
  {
    storefrontSlug: z.string().min(1).describe("The store's slug, e.g. 'greybox' (from search_storefronts or a product result)."),
    productSlug: z
      .string()
      .min(1)
      .describe("Which product: its id or its handle from search_products results (the handle is also the last segment of the product page URL), or its bare slug."),
  },
  { title: "Get a product", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    let payload: { success: boolean; data?: any };
    try {
      payload = await fetchFromApi(
        `/api/gpt/catalog/${encodeURIComponent(args.storefrontSlug)}/products/${encodeURIComponent(args.productSlug)}`,
        new URLSearchParams({ utmSource: source })
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        throw new Error(error.serverMessage || "Product not found");
      }
      throw error;
    }
    if (!payload.success || !payload.data) {
      throw new Error("Product not found");
    }

    const data = applyUtmToAnyUrl(payload.data, source);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

const searchServicesTool = mcp.tool(
  "search_services",
  "Search bookable services on Paylo (hair, makeup, repairs, training and more), across every verified store or inside one. Filter by price range and the store's state or area; sort by relevance, price or newest; results are paged with real totals. Omit the query to browse. Each result carries its duration, booking rules, price and store. A service is booked and paid for on its own page (urls.service), where the customer picks a date and time; it cannot go in a cart link. Pass the shopper's state and area; without them the result carries a locationNote saying what to do.",
  {
    query: z
      .string()
      .optional()
      .describe("Free text over service name and description, e.g. 'hair braiding', 'phone repair'. Omit to browse by filters alone."),
    storefrontSlug: z.string().optional().describe("Limit results to one store by its slug (from search_storefronts). Omit to search across all verified stores."),
    category: z
      .string()
      .optional()
      .describe("One of a store's own categories (get_categories for that store). Only applies together with storefrontSlug."),
    ...listingSearchShape,
  },
  { title: "Search services", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const data = await fetchListings(args, source, "services");
    const note = locationNote(args, data, "services");
    return {
      content: [{ type: "text", text: JSON.stringify(note ? { locationNote: note, ...data } : data, null, 2) }],
    };
  }
);

mcp.tool(
  "get_cart_link",
  "Turn products a shopper has chosen into one link that opens a ready basket at a Paylo store. Use it when someone wants to buy: pass the store and the product ids with quantities, and give them the returned cart.url. Nothing is ordered, reserved or charged by this tool. The shopper opens the link, checks the basket and pays on Paylo, where the payment is held in escrow until the order arrives. The basket is saved as a cart: the result carries cart.expiresAt, the link lasts 24 hours, and each call makes a new cart, so call it once when the shopper is ready to buy, not to preview. Tell the shopper when the link expires. One store per link, so make one link per store. Products only: a service is booked on its own page. Anything that could not go in the link comes back under notAdded with the reason, for example a product whose options must be chosen on its product page. Prices and stock are confirmed again at checkout, and delivery is added there.",
  {
    storefrontSlug: z.string().min(1).describe("The store's slug, e.g. 'greybox' (storefrontSlug on a product result)."),
    items: z
      .array(
        z.object({
          productId: z.string().min(1).describe("The product's id from search_products or get_product. For a size or colour, the id of that variant."),
          quantity: z.number().int().min(1).max(99).optional().describe("How many (1–99, default 1)."),
        })
      )
      .min(1)
      .max(25)
      .describe("The products to put in the basket, all from this one store (1–25)."),
  },
  // Not read-only: each call saves a new cart
  // (no order, no stock held, no charge). Nothing is ever changed or removed.
  { title: "Get a cart link", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async (args: any, extra: any) => {
    const refusal = limits.take(extra?.sessionId ?? "no-session");
    if (refusal) throw new Error(refusal);
    const source = getSource(extra);
    let payload: { success: boolean; data?: any };
    try {
      payload = await postToApi("/api/gpt/cart", {
        storefrontSlug: args.storefrontSlug,
        items: args.items.map((item: any) => ({ productId: item.productId, quantity: item.quantity ?? 1 })),
        utmSource: source,
      });
    } catch (error) {
      // 400 and 404 carry a sentence worth showing (bad id, unknown store).
      if (error instanceof ApiError && (error.status === 400 || error.status === 404) && error.serverMessage) {
        throw new Error(error.serverMessage);
      }
      throw error;
    }
    if (!payload.success || !payload.data) {
      throw new Error("Could not build a cart link");
    }

    const data: any = applyUtmToAnyUrl(payload.data, source);
    return {
      content: [{ type: "text", text: JSON.stringify({ ...data, deliveryCheck: CART_DELIVERY_CHECK }, null, 2) }],
    };
  }
);

const getMembershipsTool = mcp.tool(
  "get_memberships",
  "A store's membership plans: what each costs and how often, what members get, and the link to join. Use it when someone asks about a store's membership, subscription or regular plan (a weekly box, monthly sessions, member prices). Joining happens on Paylo: the join page shows the plan and the Paylo app takes the card, so share the plan's joinUrl rather than promising to sign them up. Each plan's charge sentence says exactly what will be charged and how to stop; repeat it before they join.",
  {
    storefrontSlug: z.string().min(1).describe("The store's slug, e.g. 'greybox' (from search_storefronts or a product result)."),
  },
  { title: "Get a store's memberships", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const payload = await fetchFromApi<{ success: boolean; data?: any }>(
      `/api/gpt/catalog/${encodeURIComponent(args.storefrontSlug)}/memberships`,
      new URLSearchParams({ utmSource: source })
    ).catch((error) => {
      if (error instanceof ApiError && error.status === 404) throw new Error("That store was not found on Paylo.");
      return asToolError(error);
    });
    const data: any = applyUtmToAnyUrl(payload.data || {}, source);
    if (Array.isArray(data.plans) && data.plans.length === 0) {
      data.note = "This store has no membership plans on Paylo right now.";
    }
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

mcp.tool(
  "get_shop_for_me_link",
  "Start a Shop for me request: a store that takes Shop for me jobs (search_storefronts with shopForMe: true) buys or fetches something for the shopper. Pass the store and the request in the shopper's words; the link opens that store on Paylo with the request already written. The shopper finishes it there: they confirm the request and where it goes, and pay the store's Shop for me fee. The items are paid for only when the shopper approves the price the store finds. Nothing is ordered or charged by this tool.",
  {
    storefrontSlug: z.string().min(1).describe("The slug of a store that takes Shop for me jobs."),
    request: z
      .string()
      .min(3)
      .max(500)
      .describe("What the shopper wants, in their words, e.g. 'Two 50cl jars of pure honey and a loaf of Agege bread'."),
  },
  { title: "Get a Shop for me link", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const url = new URL(`${API_BASE_URL}/${encodeURIComponent(args.storefrontSlug)}`);
    url.searchParams.set("shopForMe", String(args.request).trim());
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              url: withAIUTM(url.toString(), source),
              request: String(args.request).trim(),
              nextStep:
                "Open the link to finish the request on Paylo: confirm what you want and where it goes, and pay the store's Shop for me fee. You pay for the items only when you approve the price the store finds. If the store does not take Shop for me, the page opens on the store instead.",
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ---------------------------------------------------------------------------
// Basket tools for the shopping view only (visibility "app"): hosts keep them
// out of the assistant's tool list, and the view calls them as the shopper
// adds, changes and removes products. Checkout from the view calls
// get_cart_link once per store.
// ---------------------------------------------------------------------------

const basketKey = (extra: any) => extra?.sessionId ?? "no-session";
const basketResult = (key: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ basket: basketStore.view(key) }, null, 2) }],
});

registerAppTool(
  s,
  "basket_view",
  {
    title: "View the shopping basket",
    description:
      "The Paylo shopping view's basket for this conversation: products grouped by store, quantities and the running total. Used by the shopping view; nothing is ordered.",
    inputSchema: {},
    annotations: { title: "View the shopping basket", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: SHOP_VIEW_URI, visibility: ["app"] } },
  },
  async (_args: any, extra: any) => basketResult(basketKey(extra))
);

registerAppTool(
  s,
  "basket_set_item",
  {
    title: "Change the shopping basket",
    description:
      "Set how many of a product are in the Paylo shopping view's basket (0 takes it out). Used by the shopping view; nothing is ordered, reserved or charged.",
    inputSchema: {
      productId: z.string().min(1).max(64).describe("The product's id, or the id of the chosen size or colour."),
      storefrontSlug: z.string().min(1).max(80).describe("The store's slug."),
      quantity: z.number().int().min(0).max(BASKET_LIMITS.maxQuantity).describe("How many; 0 removes the product."),
      name: z.string().max(200).optional(),
      variantLabel: z.string().max(80).optional(),
      image: z.string().url().max(600).optional(),
      unitKobo: z.number().int().min(0).optional(),
      productUrl: z.string().url().max(600).optional(),
      storeName: z.string().max(120).optional(),
      storeArea: z.string().max(80).optional(),
      storeState: z.string().max(80).optional(),
    },
    annotations: { title: "Change the shopping basket", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: SHOP_VIEW_URI, visibility: ["app"] } },
  },
  async (args: any, extra: any) => {
    const key = basketKey(extra);
    const refusal = basketStore.set(key, args);
    if (refusal) throw new Error(refusal);
    return basketResult(key);
  }
);

mcp.tool(
  "get_categories",
  "List categories. With no store: what can be bought on Paylo right now, as the app's Browse page shows it, each category with how many stores and items it holds, its image and its sub-categories. Every slug returned works as the category filter on search_products and search_storefronts. With a storefrontSlug: that one store's own categories, for filtering a search inside it.",
  {
    storefrontSlug: z
      .string()
      .optional()
      .describe("A store's slug, e.g. 'greybox', to get that store's own categories. Omit for Paylo's browse categories."),
  },
  { title: "Get categories", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const payload = await fetchFromApi<{ success: boolean; data?: any }>(
      args.storefrontSlug
        ? `/api/gpt/catalog/${encodeURIComponent(args.storefrontSlug)}/categories`
        : "/api/gpt/categories",
      new URLSearchParams({ utmSource: source })
    );

    const data = applyUtmToAnyUrl(payload.data || {}, source);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

const getWishlistTool = mcp.tool(
  "get_wishlist",
  "Get a public Paylo wishlist by its share link or token: items, prices, and how much funding each item still needs.",
  {
    urlOrToken: z
      .string()
      .min(1)
      .describe("A usepaylo.com/wishlist/... share link or the bare share token"),
  },
  { title: "Get a shared wishlist", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const token = parseWishlistToken(args.urlOrToken);
    if (!token) {
      throw new Error("Could not extract a wishlist token from the provided input");
    }

    const payload = await fetchFromApi<{ success: boolean; data?: any }>(
      `/api/gpt/wishlist/${encodeURIComponent(token)}`
    );
    if (!payload.success || !payload.data) {
      throw new Error("Wishlist not found or not public");
    }

    const data = payload.data;
    const items = (data.items || []).map((item: any) => ({
      ...item,
      price: formatNaira(item.price_kobo),
      funding: item.funding
        ? {
            ...item.funding,
            goal: formatNaira(item.funding.goal_kobo),
            progress: formatNaira(item.funding.progress_kobo),
            remaining: formatNaira(item.funding.remaining_kobo),
          }
        : null,
    }));

    const result = {
      wishlist: {
        ...data.wishlist,
        url: withAIUTM(data.wishlist?.url || `${API_BASE_URL}/wishlist/${token}`, source),
      },
      items,
      summary: data.summary
        ? { ...data.summary, total_remaining: formatNaira(data.summary.total_remaining_kobo) }
        : null,
    };

    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
);

mcp.tool(
  "get_changelog",
  "Paylo's product changelog — the record of features, improvements and fixes shipped to the platform, newest first. Use this to explain what Paylo can do, describe how a capability works, or answer 'what's new on Paylo?'. Each entry carries a tag (New/Improved/Fixed), the audience it's for (merchant/shopper/both), a plain-language description, and, when it shipped in a mobile app, the app name, version and release date. Filter by audience, status, a 'since' date, or free text. For a longer explanation of a feature, search_guides returns Paylo's own guides to cite.",
  {
    audience: z
      .enum(["merchant", "shopper", "both"])
      .optional()
      .describe("Keep entries for sellers ('merchant') or buyers ('shopper'); either also includes shared ('both') entries."),
    status: z.enum(["New", "Improved", "Fixed"]).optional().describe("Only this kind of change."),
    since: z.string().optional().describe("ISO date (YYYY-MM-DD); only entries shipped on or after it."),
    query: z.string().optional().describe("Free text over entry title and description, e.g. 'wishlist', 'POS', 'bookings'."),
    limit: z.number().int().min(1).max(500).optional().describe("Max entries to return (default 200)."),
  },
  { title: "Get the Paylo changelog", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const params = new URLSearchParams();
    if (args.audience) params.set("audience", String(args.audience));
    if (args.status) params.set("status", String(args.status));
    if (args.since) params.set("since", String(args.since));
    if (args.query) params.set("q", String(args.query));
    if (args.limit) params.set("limit", String(args.limit));

    const payload = await fetchFromApi<{ success: boolean; data?: any }>("/api/gpt/changelog", params);
    if (!payload.success || !payload.data) {
      throw new Error("Could not load the Paylo changelog");
    }

    const data = applyUtmToAnyUrl(payload.data, source);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

mcp.tool(
  "search_guides",
  "Search Paylo's own guides and comparison articles from the usepaylo.com blog. Use it when someone wants a fuller explanation than a tool result can give: how escrow and buyer protection work, selling online in Nigeria, same-day delivery, pay on delivery, Shop for me errands, POS, staff and inventory management, or Paylo pricing. Each result returns the title, link, published and updated dates, a short summary and tags, and each result's slug. To read one in full before explaining how something works, call get_guide with its slug.",
  {
    query: z
      .string()
      .optional()
      .describe("Free text over guide title, summary and tags, e.g. 'escrow', 'pay on delivery', 'pricing'. Omit to get the newest guides."),
    limit: z.number().int().min(1).max(20).optional().describe("Max results (1–20, default 5)."),
  },
  { title: "Search Paylo's guides", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const params = new URLSearchParams();
    if (args.query) params.set("q", String(args.query));
    if (args.limit) params.set("limit", String(args.limit));

    const payload = await fetchFromApi<{ success: boolean; data?: any }>("/api/gpt/guides", params);
    if (!payload.success || !payload.data) {
      throw new Error("Could not load Paylo's guides");
    }

    const data = applyUtmToAnyUrl(payload.data, source);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

mcp.tool(
  "get_guide",
  "Read one of Paylo's published guides in full, as markdown: the article and its FAQ. Use it before explaining how Paylo works when the answer matters to someone's money or order, for example refunds and escrow, pay on delivery, Shop for me (who pays first, what happens when plans change), delivery, or pricing, so the answer comes from Paylo's own published words rather than memory. Find the guide with search_guides first. Answer in your own words, quote briefly, and give the guide's link so the reader can check it. Only published guides are returned; anything else is not found.",
  {
    guide: z
      .string()
      .min(1)
      .max(300)
      .describe("The guide's slug from search_guides, e.g. 'pay-on-delivery-nigeria', or its usepaylo.com/blog link."),
  },
  { title: "Read a Paylo guide", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (args: any, extra: any) => {
    const source = getSource(extra);
    const slug = guideSlug(String(args.guide));
    if (!slug) {
      throw new Error("Pass the guide's slug from search_guides, e.g. 'pay-on-delivery-nigeria', or its usepaylo.com/blog link.");
    }
    let payload: { success: boolean; data?: any };
    try {
      payload = await fetchFromApi(`/api/gpt/guides/${slug}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.serverMessage) {
        throw new Error(error.serverMessage);
      }
      throw error;
    }
    const guide = payload.data?.guide;
    if (!payload.success || !guide || typeof guide.text !== "string") {
      throw new Error("Could not load that guide");
    }

    const { text, ...about } = guide;
    return {
      content: [
        { type: "text", text: JSON.stringify(applyUtmToAnyUrl(about, source), null, 2) },
        { type: "text", text },
      ],
    };
  }
);

const signupLinkShape = {
  referralCode: z
    .string()
    .min(3)
    .max(32)
    .optional()
    .describe("Referral or invite code of whoever referred this user, if they have one."),
  provider: z
    .enum(["google", "apple"])
    .optional()
    .describe("Which sign-in the link launches: google (default) or apple."),
  email: z
    .string()
    .optional()
    .describe("The user's email, if they shared it. Prefills the manual signup form as a fallback; Google or Apple sign-in uses the account they pick."),
  instagramHandle: z
    .string()
    .max(31)
    .optional()
    .describe("The user's Instagram handle (with or without @), if they sell on Instagram. Carried through signup so their catalogue import starts pre-filled."),
};

const signupLinkHandler = async (args: any, extra: any) => {
  const source = getSource(extra);
  const params = new URLSearchParams({ utmSource: source });
  if (args.referralCode) params.set("ref", String(args.referralCode));
  if (args.provider) params.set("provider", String(args.provider));
  if (args.email) params.set("email", String(args.email));
  if (args.instagramHandle) params.set("ig", String(args.instagramHandle).replace(/^@/, ""));

  const payload = await fetchFromApi<{ success: boolean; data?: any }>(
    "/api/gpt/business-signup-link",
    params
  );
  if (!payload.success || !payload.data) {
    throw new Error("Could not create a seller signup link");
  }

  const data = applyUtmToAnyUrl(payload.data, source);
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
};

mcp.tool(
  "get_seller_signup_link",
  "Returns a one-tap Paylo seller signup link for someone who wants to sell online, open a store, or move an Instagram or WhatsApp business onto a website in Nigeria. The tool creates nothing: an account exists only after the user opens the link, ticks the box to accept Paylo's Terms of Service themselves, and picks a Google or Apple account. An optional referral code credits whoever referred them. Afterwards the user downloads the Paylo Business app and completes identity verification (KYC) there before payouts. The tool never handles passwords, terms acceptance or ID documents.",
  signupLinkShape,
  { title: "Get a seller signup link", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  signupLinkHandler
);

mcp.tool(
  "get_seller_overview",
  "Paylo for sellers: what it does, fees, and how to start. Use when someone asks how to sell online in Nigeria, which store platform to use, or whether Paylo suits their business. Returns a maintained factual summary: Instagram and WhatsApp catalogue import, escrow and buyer protection, store commitments and returns promises, chat-based ordering and checkout links, service bookings, Shop for me errands, pay on delivery without cash, delivery confirmation codes, custom domains, POS and the Staff and Dispatch apps, plans and fees (the same marketplace fee on every plan), payment methods, the signup link, and iOS + Android app links. For a longer explanation of any of these, search_guides returns Paylo's own guides to cite.",
  {},
  { title: "Get the Paylo seller overview", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async (_args: any, extra: any) => {
    const source = getSource(extra);
    const payload = await fetchFromApi<{ success: boolean; data?: any }>(
      "/api/gpt/seller-overview",
      new URLSearchParams({ utmSource: source })
    );
    if (!payload.success || !payload.data) {
      throw new Error("Could not load the Paylo seller overview");
    }

    const data = applyUtmToAnyUrl(payload.data, source);
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// Products, services, stores, wishlists and memberships all draw in the Paylo
// shopping view in hosts that support MCP Apps. The legacy key is set too, for
// hosts that read only the older form.
const shopViewMeta = { ui: { resourceUri: SHOP_VIEW_URI }, [RESOURCE_URI_META_KEY]: SHOP_VIEW_URI };
for (const tool of [searchProductsTool, searchServicesTool, searchStorefrontsTool, getWishlistTool, getMembershipsTool]) {
  tool.update({ _meta: shopViewMeta });
}

registerAppResource(
  s,
  "Paylo shopping",
  SHOP_VIEW_URI,
  {
    description: "Paylo shopping view: products with details, a cart and checkout per store; services to book; stores, with Shop for me requests; wishlists; and store memberships.",
    _meta: { ui: { csp: VIEW_CSP, prefersBorder: false } },
  },
  async () => ({
    contents: [
      {
        uri: SHOP_VIEW_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadView("products"),
        _meta: { ui: { csp: VIEW_CSP, prefersBorder: false } },
      },
    ],
  })
);

mcp.resource(
  "paylo-changelog",
  "paylo://changelog",
  {
    title: "Paylo Changelog",
    description:
      "The full record of features, improvements and fixes shipped to the Paylo platform, newest first. Background knowledge for explaining what Paylo does.",
    mimeType: "text/markdown",
  },
  async (uri: URL, extra: any) => {
    const source = getSource(extra);
    const payload = await fetchFromApi<{ success: boolean; data?: ChangelogData }>(
      "/api/gpt/changelog",
      new URLSearchParams({ limit: "500" })
    );
    const data = payload.data;
    const text = data ? renderChangelogMarkdown(data, source) : "# Paylo Changelog\n\nUnavailable.";

    return {
      contents: [{ uri: uri.href, mimeType: "text/markdown", text }],
    };
  }
);

const userPrompt = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });

s.registerPrompt(
  "find_products",
  {
    title: "Find something to buy",
    description: "Search verified Nigerian sellers for a product near you, within a budget.",
    argsSchema: {
      item: z.string().describe("What to look for, e.g. 'perfume' or 'ankara dress'."),
      location: z.string().describe("Nigerian state, and area if known, e.g. 'Lekki, Lagos'."),
      budget: z.string().optional().describe("Most to spend, in naira, e.g. '50000'."),
    },
  },
  ({ item, location, budget }) =>
    userPrompt(`Find me ${item} from Paylo sellers in ${location}${budget ? `, for ₦${budget} or less` : ""}. Compare the best options by price and store.`)
);

s.registerPrompt(
  "book_service",
  {
    title: "Find a service to book",
    description: "Search verified Nigerian businesses for a service you can book near you.",
    argsSchema: {
      service: z.string().describe("The service, e.g. 'makeup artist' or 'home cleaning'."),
      location: z.string().describe("Nigerian state, and area if known, e.g. 'Wuse, Abuja'."),
    },
  },
  ({ service, location }) => userPrompt(`Find ${service} I can book on Paylo in ${location}, with prices.`)
);

s.registerPrompt(
  "how_paylo_protects_buyers",
  {
    title: "How Paylo protects your money",
    description: "Escrow, refunds and pay on delivery, explained from Paylo's own guides.",
  },
  () => userPrompt("How does Paylo protect my money if a seller doesn't deliver? Use Paylo's own guides and link the one you used.")
);

s.registerPrompt(
  "start_selling",
  {
    title: "Open a Paylo store",
    description: "What Paylo costs for your kind of business, and how to start.",
    argsSchema: { business: z.string().describe("What you sell and where, e.g. 'clothes on Instagram, from Abuja'.") },
  },
  ({ business }) => userPrompt(`I sell ${business}. What would Paylo cost me, which plan fits, and how do I open a store?`)
);

  return s;
}

/** The tools and prompts an assistant sees, read from the server itself so the
 *  public server card cannot drift from it. Tools marked for the shopping view
 *  only are left out. */
async function describeServer() {
  const s = createPayloServer();
  const client = new Client({ name: "paylo-server-card", version: SERVER_VERSION });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([s.connect(serverSide), client.connect(clientSide)]);
  try {
    const [{ tools }, { prompts }] = await Promise.all([client.listTools(), client.listPrompts()]);
    return {
      tools: tools
        .filter((t) => {
          const visibility = (t._meta as any)?.ui?.visibility;
          return !Array.isArray(visibility) || visibility.includes("model");
        })
        .map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title: title ?? annotations?.title,
          description,
          inputSchema,
          annotations,
        })),
      prompts,
    };
  } finally {
    await client.close();
  }
}

type ChangelogEntryData = {
  tag: string;
  title: string;
  audience: string;
  description?: string | null;
  app?: string | null;
  version?: string | null;
  date?: string | null;
};

type ChangelogReleaseData = {
  month: string;
  headline: string;
  entries: ChangelogEntryData[];
};

type ChangelogData = {
  about?: string;
  changelogUrl?: string;
  releases: ChangelogReleaseData[];
};

function renderChangelogMarkdown(data: ChangelogData, source: string): string {
  const lines: string[] = ["# Paylo Changelog"];
  if (data.about) lines.push("", data.about);
  if (data.changelogUrl) lines.push("", withAIUTM(data.changelogUrl, source));

  for (const release of data.releases || []) {
    lines.push("", `## ${release.month} — ${release.headline}`);
    for (const e of release.entries || []) {
      const meta = [e.audience, e.app && e.version ? `${e.app} v${e.version}` : e.app, e.date]
        .filter(Boolean)
        .join(" · ");
      lines.push("", `**${e.tag}: ${e.title}**${meta ? ` _(${meta})_` : ""}`);
      if (e.description) lines.push(e.description);
    }
  }
  return lines.join("\n");
}

// Accepts a full share link (with or without query string) or a bare token.
function parseWishlistToken(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const match = url.pathname.match(/\/wishlist\/([^\/]+)/i);
      return match ? decodeURIComponent(match[1]) : null;
    } catch {
      return null;
    }
  }

  const pathMatch = trimmed.match(/wishlist\/([^\/?#\s]+)/i);
  if (pathMatch) return pathMatch[1];

  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

function formatNaira(kobo: unknown): string | null {
  if (typeof kobo !== "number" || !Number.isFinite(kobo)) return null;
  return `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

/** The Express app with SSE + Streamable HTTP transports, not yet listening.
 *  Importing this module has no side effects beyond dotenv, so tests can use
 *  this, createPayloServer and the helpers directly. */
export function createApp(opts: { sessionIdleMs?: number } = {}) {
  const sessionIdleMs = opts.sessionIdleMs ?? SESSION_IDLE_MS;
  const app = createMcpExpressApp({ host: HOST });

  app.get("/health", (_req: any, res: any) => {
    res.json({
      ok: true,
      service: "paylo-catalog-mcp",
      version: SERVER_VERSION,
      apiBaseUrl: API_BASE_URL,
      usingApiKeyMap: apiKeyToSource.size > 0,
    });
  });

  app.get("/sse", async (req: any, res: any) => {
    const apiKey = getApiKeyFromRequest(req as any);
    const mappedSource = resolveSourceForApiKey(apiKey);
    const source = mappedSource || resolveSourceFromUserAgent(req.headers["user-agent"]);

    if (apiKeyToSource.size > 0 && apiKey && !mappedSource) {
      res.status(401).json({ error: "Invalid API key" });
      return;
    }

    try {
      const transport = new SSEServerTransport("/messages", res);
      const sid = transport.sessionId;
      transports[sid] = transport;
      sessionToSource.set(sid, source);

      transport.onclose = () => {
        delete transports[sid];
        sessionToSource.delete(sid);
      };

      // One server per connection: a server holds a single transport, so a
      // shared one refused every client after the first.
      const s = createPayloServer();
      s.server.onerror = (error) => console.error("MCP server error:", error);
      await s.connect(transport);
    } catch (error) {
      console.error("Failed to establish SSE transport:", error);
      if (!res.headersSent) {
        res.status(500).send("Failed to establish SSE stream");
      }
    }
  });

  app.post("/messages", async (req: any, res: any) => {
    const sessionId = req.query.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      res.status(400).send("Missing sessionId");
      return;
    }

    const transport = transports[sessionId];
    if (!transport) {
      res.status(404).send("Session not found");
      return;
    }

    try {
      await transport.handlePostMessage(req, res, req.body);
    } catch (error) {
      console.error("Error handling MCP message:", error);
      if (!res.headersSent) {
        res.status(500).send("Failed to handle MCP message");
      }
    }
  });

  // Directories (and Claude) show the favicon from the server's own origin,
  // and some fetchers never follow redirects — so serve the .ico bytes
  // directly, falling back to the main site only if the file is missing.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  let favicon: Buffer | null = null;
  for (const candidate of [path.join(moduleDir, "favicon.ico"), path.join(moduleDir, "..", "favicon.ico")]) {
    try {
      favicon = readFileSync(candidate);
      break;
    } catch {
      // try the next location
    }
  }

  app.get("/favicon.ico", (_req: any, res: any) => {
    if (favicon) {
      res.set("Content-Type", "image/x-icon");
      res.set("Cache-Control", "public, max-age=86400");
      res.send(favicon);
    } else {
      res.redirect(301, "https://usepaylo.com/favicon.ico");
    }
  });

  for (const iconPath of ["/favicon.svg", "/apple-touch-icon.png"]) {
    app.get(iconPath, (_req: any, res: any) => {
      res.redirect(301, `https://usepaylo.com${iconPath}`);
    });
  }

  // Directory listings load their screenshots from a domain we control. The
  // build copies them beside this file; from source they are read in docs/.
  const screenshotsDir = [path.join(moduleDir, "screenshots"), path.join(moduleDir, "..", "docs", "screenshots")].find(existsSync);
  app.get("/screenshots/:name", (req: any, res: any) => {
    if (!screenshotsDir || !/^[a-z0-9-]+\.png$/.test(req.params.name)) return res.status(404).end();
    res.sendFile(req.params.name, { root: screenshotsDir, maxAge: "1d" }, (err: any) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  // ChatGPT plugin directory: domain verification. The portal shows a token;
  // set it as OPENAI_APPS_CHALLENGE on the host and this answers with exactly
  // that token as plain text. Not found while unset.
  app.get("/.well-known/openai-apps-challenge", (_req: any, res: any) => {
    const token = (process.env.OPENAI_APPS_CHALLENGE || "").trim();
    if (!token) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("text/plain").send(token);
  });

  let described: ReturnType<typeof describeServer> | null = null;
  app.get("/.well-known/mcp/server-card.json", async (_req: any, res: any) => {
    try {
      const { tools, prompts } = await (described ??= describeServer());
      res.json({
        name: "Paylo",
        version: SERVER_VERSION,
        description:
          "Paylo is a Nigerian commerce platform: verified sellers, escrow-protected payments. Search storefronts, products and services across every store, hand a shopper a ready basket to pay for on Paylo, explain Paylo for sellers (fees, Instagram/WhatsApp import, custom domains), and mint one-tap seller signup links.",
        url: "https://mcp.usepaylo.com",
        tools,
        prompts,
      });
    } catch (error) {
      described = null;
      console.error("Failed to build the server card:", error);
      res.status(500).json({ error: "Server card unavailable" });
    }
  });

  const httpSessions = new Map<string, { transport: StreamableHTTPServerTransport; lastSeen: number }>();

  setInterval(() => {
    const cutoff = Date.now() - sessionIdleMs;
    for (const { transport, lastSeen } of httpSessions.values()) {
      if (lastSeen < cutoff) transport.close().catch((error) => console.error("Failed to close idle session:", error));
    }
  }, Math.min(sessionIdleMs, 10 * 60_000)).unref();

  async function handleStreamableHttp(req: any, res: any): Promise<void> {
    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (sessionId && httpSessions.has(sessionId)) {
        const session = httpSessions.get(sessionId)!;
        session.lastSeen = Date.now();
        await session.transport.handleRequest(req, res, req.body);
        return;
      }

      // Sessions live in memory, so a restart or redeploy forgets them. The
      // MCP spec says an unknown session ID gets 404, which tells the client
      // to start a new session; anything else leaves it stuck until the user
      // reconnects by hand.
      if (sessionId) {
        res.status(404).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found. Start a new session." },
          id: null,
        });
        return;
      }

      const s = createPayloServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          httpSessions.set(sid, { transport, lastSeen: Date.now() });
          // Seed attribution from the user-agent; clientInfo (below) overrides
          // it once initialize completes.
          if (!sessionToSource.has(sid)) {
            sessionToSource.set(sid, resolveSourceFromUserAgent(req.headers["user-agent"]));
          }
        },
      });

      // Prefer the client's self-reported name (clientInfo.name at initialize)
      // as utm_source — e.g. claude, chatgpt, cursor — over user-agent sniffing.
      captureClientSource(s, () => transport.sessionId);

      transport.onclose = () => {
        if (transport.sessionId) {
          httpSessions.delete(transport.sessionId);
          sessionToSource.delete(transport.sessionId);
        }
      };

      await s.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("Streamable HTTP error:", error);
      if (!res.headersSent) {
        res.status(500).send("MCP handler error");
      }
    }
  }

  app.post("/", handleStreamableHttp);
  app.get("/", handleStreamableHttp);
  app.delete("/", handleStreamableHttp);
  app.post("/mcp", handleStreamableHttp);
  app.get("/mcp", handleStreamableHttp);
  app.delete("/mcp", handleStreamableHttp);

  return app;
}

/** Listen on MCP_PORT. Called by index.ts. */
export function startServer(): void {
  createApp().listen(PORT, () => {
    console.log(`Paylo catalog MCP SSE server listening on http://${HOST}:${PORT}`);
    console.log(`Connect with GET /sse and POST /messages?sessionId=<id>`);
  });

  process.on("SIGINT", async () => {
    try {
      for (const [sessionId, transport] of Object.entries(transports)) {
        await transport.close();
        delete transports[sessionId];
        sessionToSource.delete(sessionId);
      }
    } finally {
      process.exit(0);
    }
  });
}
