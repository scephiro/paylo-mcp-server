/**
 * Paylo shopping view: the MCP App for search_products.
 *
 * Runs inside the host's sandboxed iframe (Claude, ChatGPT and other MCP Apps
 * hosts) and works like a small Paylo storefront:
 *   • a carousel of the search results (photo, price, store, place) with Add;
 *   • a product screen with every photo, the full description, sizes and
 *     colours, and a quantity;
 *   • one basket for the whole conversation (basket_view / basket_set_item on
 *     the server), with its total always showing in the bar at the bottom;
 *   • checkout per store: get_cart_link makes the Paylo cart link (one store
 *     per link) and the host opens it. Paying happens on Paylo, in escrow.
 * The assistant is told what is in the basket (updateModelContext), so it can
 * answer questions about it.
 *
 * Built by src/ui/build.mjs into one self-contained HTML file; the server
 * serves it as ui://paylo/products.html. Not compiled by tsc.
 */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

type Money = { amount?: number; formatted?: string } | null | undefined;
type Availability = { inStock?: boolean } | null | undefined;
type Store = { slug?: string; name?: string; area?: string | null; state?: string | null };
type Product = {
  id: string;
  handle?: string;
  name?: string;
  description?: string;
  price?: Money;
  salePrice?: Money;
  images?: string[];
  availability?: Availability;
  variantCount?: number;
  urls?: { product?: string } | null;
  storefrontSlug?: string;
  store?: Store | null;
};
type Variant = { id: string; name?: string; color?: string | null; size?: string | null; price?: Money; salePrice?: Money; availability?: Availability; url?: string };
type FullProduct = Product & { color?: string | null; size?: string | null; variants?: Variant[]; options?: { name?: string; required?: boolean }[] };
type Choice = { id: string; label: string; price: Money; salePrice: Money; inStock: boolean; url?: string };
type BasketLine = { productId: string; storefrontSlug: string; quantity: number; name?: string; variantLabel?: string; image?: string; unitKobo?: number; productUrl?: string; lineFormatted: string };
type BasketStore = { storefrontSlug: string; storeName: string; storeArea: string | null; storeState: string | null; lines: BasketLine[]; subtotalKobo: number; subtotalFormatted: string };
type Basket = { itemCount: number; totalKobo: number; totalFormatted: string; stores: BasketStore[] };

type Screen =
  | { kind: "list" }
  | { kind: "detail"; p: Product; full?: FullProduct; error?: string; choiceId?: string; qty: number; img: number; more: boolean }
  | { kind: "basket" };

const root = document.getElementById("root") as HTMLElement;
let query = "";
let products: Product[] = [];
let resultTotal = 0;
let loaded = false; // the search result has arrived
let basket: Basket = { itemCount: 0, totalKobo: 0, totalFormatted: "₦0", stores: [] };
let screen: Screen = { kind: "list" };
let busy: string | null = null; // what is being saved, e.g. "add:<id>"
let notice = "";
const checkoutLinks: Record<string, { url: string; expiresAt?: string; notAdded: string[] }> = {};

// ---------------------------------------------------------------- helpers

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className: string, onClick: () => void, busyKey?: string): HTMLButtonElement {
  const b = el("button", className, busyKey && busy === busyKey ? "Saving…" : label);
  b.type = "button";
  b.onclick = (e) => {
    e.stopPropagation();
    if (busy) return;
    onClick();
  };
  return b;
}

function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function payKobo(price: Money, sale: Money): number | undefined {
  return sale?.amount ?? price?.amount ?? undefined;
}

function priceNode(price: Money, sale: Money): HTMLElement {
  const node = el("div", "price");
  if (sale?.formatted) {
    node.append(el("span", "now", sale.formatted));
    if (price?.formatted) node.append(el("s", "was", price.formatted));
  } else if (price?.formatted) {
    node.append(el("span", "now", price.formatted));
  }
  return node;
}

function place(store: Store | null | undefined): string {
  return [store?.area, store?.state].filter(Boolean).join(", ");
}

function storeSlug(p: Product): string {
  return p.storefrontSlug ?? p.store?.slug ?? "";
}

function photo(src: string | undefined, alt: string, className: string): HTMLElement {
  const box = el("div", className);
  if (src) {
    const img = el("img");
    img.src = src;
    img.alt = alt;
    img.loading = "lazy";
    img.onerror = () => {
      img.remove();
      box.classList.add("empty");
    };
    box.append(img);
  } else {
    box.classList.add("empty");
  }
  return box;
}

function inBasket(productId: string): BasketLine | undefined {
  const id = productId.toLowerCase();
  for (const s of basket.stores) for (const l of s.lines) if (l.productId.toLowerCase() === id) return l;
  return undefined;
}

/** Calls a server tool through the host and returns its text result as JSON. */
async function call(name: string, args: Record<string, unknown>): Promise<any> {
  let result;
  try {
    result = await app.callServerTool({ name, arguments: args });
  } catch {
    throw new Error("Couldn't reach Paylo. Try again.");
  }
  const text = (result.content ?? []).find((c: any) => c?.type === "text") as any;
  if (result.isError) throw new Error(shopperMessage(text?.text));
  try {
    return JSON.parse(text?.text ?? "{}");
  } catch {
    return {};
  }
}

/** Paylo's own sentences pass through; protocol and validation errors become one plain line. */
function shopperMessage(raw: string | undefined): string {
  if (!raw || /MCP error|-32\d{3}|validation|Invalid arguments|Unexpected|fetch failed|status \d{3}/i.test(raw)) {
    return "That didn't work. Try again.";
  }
  return raw;
}

/** Tells the assistant what is in the cart, without sending a message. */
function shareBasket(): void {
  const lines = basket.stores.flatMap((s) =>
    s.lines.map((l) => `- ${l.quantity} × ${l.name ?? l.productId}${l.variantLabel ? ` (${l.variantLabel})` : ""}, ${l.lineFormatted}, from ${s.storeName}`)
  );
  const text = lines.length
    ? `The shopper's Paylo cart (${basket.itemCount} ${basket.itemCount === 1 ? "item" : "items"}, ${basket.totalFormatted} before delivery):\n${lines.join("\n")}\nThey add, change and check out from the Paylo view themselves: one checkout link per store.`
    : "The shopper's Paylo cart is empty.";
  void app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
}

// ---------------------------------------------------------------- actions

async function setQuantity(line: {
  productId: string;
  storefrontSlug: string;
  quantity: number;
  name?: string;
  variantLabel?: string;
  image?: string;
  unitKobo?: number;
  productUrl?: string;
  store?: Store | null;
}, busyKey: string): Promise<void> {
  busy = busyKey;
  notice = "";
  render();
  try {
    const args: Record<string, unknown> = {
      productId: line.productId,
      storefrontSlug: line.storefrontSlug,
      quantity: line.quantity,
    };
    for (const k of ["name", "variantLabel", "image", "unitKobo", "productUrl"] as const) if (line[k] !== undefined) args[k] = line[k];
    if (line.store?.name) args.storeName = line.store.name;
    if (line.store?.area) args.storeArea = line.store.area;
    if (line.store?.state) args.storeState = line.store.state;
    const data = await call("basket_set_item", args);
    if (data.basket) basket = data.basket;
    delete checkoutLinks[line.storefrontSlug]; // the basket changed, so a link made earlier is out of date
    shareBasket();
  } catch (e) {
    notice = (e as Error).message;
  } finally {
    busy = null;
    render();
  }
}

function addFromCard(p: Product): void {
  const current = inBasket(p.id)?.quantity ?? 0;
  void setQuantity(
    {
      productId: p.id,
      storefrontSlug: storeSlug(p),
      quantity: current + 1,
      name: p.name,
      image: p.images?.[0],
      unitKobo: payKobo(p.price, p.salePrice),
      productUrl: p.urls?.product,
      store: p.store,
    },
    `add:${p.id}`
  );
}

async function openDetail(p: Product): Promise<void> {
  go({ kind: "detail", p, qty: 1, img: 0, more: false, choiceId: p.id });
  try {
    const data = await call("get_product", { storefrontSlug: storeSlug(p), productSlug: p.handle ?? p.id });
    if (screen.kind === "detail" && screen.p === p) {
      screen.full = data.product as FullProduct;
      render();
    }
  } catch (e) {
    if (screen.kind === "detail" && screen.p === p) {
      screen.error = (e as Error).message;
      render();
    }
  }
}

async function checkout(store: BasketStore): Promise<void> {
  busy = `checkout:${store.storefrontSlug}`;
  notice = "";
  render();
  try {
    const data = await call("get_cart_link", {
      storefrontSlug: store.storefrontSlug,
      items: store.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
    });
    const url: string | undefined = data.cart?.url;
    const notAdded: string[] = (data.notAdded ?? []).map((n: any) => `${n.name ?? "A product"}: ${n.reason ?? "could not be added"}`);
    if (!url) {
      notice = notAdded[0] ?? "This store's basket could not be made into a checkout link.";
      return;
    }
    checkoutLinks[store.storefrontSlug] = { url, expiresAt: data.cart?.expiresAt, notAdded };
    void app.updateModelContext({
      content: [{ type: "text", text: `The shopper opened Paylo checkout for ${store.storeName} (${url}). Delivery is added there from their address.` }],
    }).catch(() => {});
    await app.openLink({ url });
  } catch (e) {
    notice = (e as Error).message;
  } finally {
    busy = null;
    render();
  }
}

// ---------------------------------------------------------------- screens

function card(p: Product): HTMLElement {
  const c = el("article", "card");
  c.onclick = () => void openDetail(p);
  const inStock = p.availability?.inStock !== false;
  const media = photo(p.images?.[0], p.name ?? "", "media");
  if (!inStock) media.append(el("span", "badge", "Out of stock"));
  c.append(media);

  const body = el("div", "body");
  body.append(el("h3", "name", p.name ?? "Product"));
  body.append(priceNode(p.price, p.salePrice));
  const store = el("div", "store");
  store.append(el("span", "storename", p.store?.name ?? "Paylo store"));
  body.append(store);
  const where = place(p.store);
  if (where) body.append(el("div", "where", where));

  const actions = el("div", "actions");
  const line = inBasket(p.id);
  if (!inStock) {
    actions.append(button("Details", "ghost", () => void openDetail(p)));
  } else if ((p.variantCount ?? 0) > 1) {
    actions.append(button("Choose size or colour", "ghost", () => void openDetail(p)));
  } else if (line) {
    actions.append(stepper(line.quantity, (q) => void setQuantity({ ...lineArgs(line), quantity: q }, `qty:${p.id}`), `qty:${p.id}`));
  } else {
    actions.append(button("Add to cart", "ghost", () => addFromCard(p), `add:${p.id}`));
  }
  body.append(actions);
  c.append(body);
  return c;
}

function lineArgs(l: BasketLine) {
  return { productId: l.productId, storefrontSlug: l.storefrontSlug, quantity: l.quantity };
}

const BIN_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';

function stepper(qty: number, onChange: (q: number) => void, busyKey: string): HTMLElement {
  const s = el("div", "stepper");
  s.onclick = (e) => e.stopPropagation();
  const minus = button("−", "step", () => onChange(qty - 1));
  if (qty <= 1) {
    minus.innerHTML = BIN_SVG;
    minus.setAttribute("aria-label", "Remove from cart");
  }
  s.append(
    minus,
    el("span", "qty", busy === busyKey ? "…" : String(qty)),
    button("+", "step", () => onChange(qty + 1))
  );
  return s;
}

function listScreen(): HTMLElement[] {
  if (!loaded) return [el("p", "empty-state", "Searching Paylo…")];
  if (products.length === 0) {
    return [el("p", "empty-state", query ? `No products on Paylo matched "${query}".` : "No products found.")];
  }
  const head = el("div", "head");
  head.append(el("span", "count", `${resultTotal} ${resultTotal === 1 ? "result" : "results"}${query ? ` for "${query}"` : ""}`));
  head.append(el("span", "brand", "Verified stores · held safe until delivery"));
  const track = el("div", "track");
  for (const p of products) track.append(card(p));
  return [head, track];
}

function choicesFor(full: FullProduct): Choice[] {
  const label = (v: { color?: string | null; size?: string | null; name?: string }) =>
    [v.color, v.size].filter(Boolean).join(" · ") || v.name || "This one";
  const own: Choice = {
    id: full.id,
    label: label(full),
    price: full.price,
    salePrice: full.salePrice,
    inStock: full.availability?.inStock !== false,
    url: full.urls?.product,
  };
  const rest = (full.variants ?? []).map((v) => ({
    id: v.id,
    label: label(v),
    price: v.price,
    salePrice: v.salePrice,
    inStock: v.availability?.inStock !== false,
    url: v.url,
  }));
  return rest.length ? [own, ...rest].sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true })) : [own];
}

function detailScreen(d: Extract<Screen, { kind: "detail" }>): HTMLElement[] {
  const p = d.full ?? d.p;
  const top = el("div", "head");
  top.append(button("← Results", "link", () => go({ kind: "list" })));
  top.append(el("span", "brand", p.store?.name ?? ""));

  const wrap = el("div", "detail");

  // Photos: swipe or tap a thumbnail.
  const images = p.images?.length ? p.images : [undefined];
  const gallery = el("div", "gallery");
  const main = photo(images[Math.min(d.img, images.length - 1)], p.name ?? "", "hero");
  if (images.length > 1) {
    main.onclick = () => {
      d.img = (d.img + 1) % images.length;
      render();
    };
  }
  gallery.append(main);
  if (images.length > 1) {
    const thumbs = el("div", "thumbs");
    images.forEach((src, i) => {
      const t = photo(src, `${p.name ?? ""} ${i + 1}`, `thumb${i === d.img ? " on" : ""}`);
      t.onclick = () => {
        d.img = i;
        render();
      };
      thumbs.append(t);
    });
    gallery.append(thumbs);
  }
  wrap.append(gallery);

  const info = el("div", "info");
  info.append(el("h2", "title", p.name ?? "Product"));

  const choices = d.full ? choicesFor(d.full) : [];
  const chosen = choices.find((c) => c.id === d.choiceId) ?? choices[0];
  info.append(priceNode(chosen?.price ?? p.price, chosen?.salePrice ?? p.salePrice));

  const store = el("div", "store");
  store.append(el("span", "storename", `${d.p.store?.name ?? "Paylo store"}${place(d.p.store) ? ` · ${place(d.p.store)}` : ""}`));
  info.append(store);

  if (!d.full && !d.error) info.append(el("p", "muted", "Loading details…"));
  if (d.error) info.append(el("p", "muted", `Couldn't load the details: ${d.error}`));

  if (choices.length > 1) {
    info.append(el("div", "label", "Size or colour"));
    const chips = el("div", "chips");
    for (const c of choices) {
      const chip = button(c.inStock ? c.label : `${c.label} · sold out`, `chip${c.id === chosen?.id ? " on" : ""}${c.inStock ? "" : " out"}`, () => {
        d.choiceId = c.id;
        render();
      });
      chips.append(chip);
    }
    info.append(chips);
  }

  const required = (d.full?.options ?? []).filter((o) => o.required);
  const productUrl = chosen?.url ?? p.urls?.product;
  const actions = el("div", "buy");
  if (required.length) {
    info.append(el("p", "muted", `This product needs ${required.map((o) => o.name ?? "an option").join(", ")} chosen on its Paylo page before checkout.`));
    if (productUrl) actions.append(button("Choose on Paylo", "primary wide", () => void app.openLink({ url: productUrl })));
  } else if (chosen && !chosen.inStock) {
    actions.append(el("span", "muted", "Sold out"));
  } else if (d.full && chosen) {
    const line = inBasket(chosen.id);
    const qtyBox = el("div", "stepper");
    qtyBox.append(
      button("−", "step", () => {
        d.qty = Math.max(1, d.qty - 1);
        render();
      }),
      el("span", "qty", String(d.qty)),
      button("+", "step", () => {
        d.qty = Math.min(99, d.qty + 1);
        render();
      })
    );
    actions.append(qtyBox);
    const unit = payKobo(chosen.price, chosen.salePrice);
    const label = `${line ? "Add more" : "Add to cart"}${unit ? ` · ${naira(unit * d.qty)}` : ""}`;
    actions.append(
      button(label, "primary wide", () => {
        void setQuantity(
          {
            productId: chosen.id,
            storefrontSlug: storeSlug(d.p),
            quantity: (line?.quantity ?? 0) + d.qty,
            name: p.name,
            variantLabel: choices.length > 1 ? chosen.label : undefined,
            image: p.images?.[0],
            unitKobo: unit,
            productUrl,
            store: d.p.store,
          },
          `add:${chosen.id}`
        ).then(() => {
          d.qty = 1;
          notice = notice || "Added to your cart.";
          render();
        });
      }, `add:${chosen.id}`)
    );
  }
  info.append(actions);

  if (p.description) {
    const desc = el("p", `desc${d.more ? " open" : ""}`, p.description.trim());
    info.append(desc);
    if (p.description.length > 220) {
      info.append(button(d.more ? "Less" : "More", "link", () => {
        d.more = !d.more;
        render();
      }));
    }
  }
  if (productUrl) info.append(button("See it on Paylo ↗", "link", () => void app.openLink({ url: productUrl })));

  wrap.append(info);
  return [top, wrap];
}

function basketScreen(): HTMLElement[] {
  const top = el("div", "head");
  top.append(button("← Keep shopping", "link", () => go({ kind: "list" })));
  if (basket.itemCount === 0) return [top, el("p", "empty-state", "Your cart is empty. Add items from the results to start.")];

  const summary = el("div", "summary");
  const stores = basket.stores.length;
  summary.append(
    el("span", "muted", `${basket.itemCount} ${basket.itemCount === 1 ? "item" : "items"} across ${stores} ${stores === 1 ? "store" : "stores"}`),
    el("strong", "total", basket.totalFormatted)
  );
  const out: HTMLElement[] = [top, summary];
  if (stores > 1) out.push(el("p", "muted small", "Each store checks out on its own Paylo page."));
  for (const s of basket.stores) {
    const box = el("section", "storebox");
    const h = el("div", "storehead");
    const count = s.lines.reduce((n, l) => n + l.quantity, 0);
    const who = el("div", "who");
    who.append(el("strong", "", s.storeName), el("span", "muted", `${count} ${count === 1 ? "item" : "items"} · ${s.subtotalFormatted}`));
    h.append(who, el("span", "muted", [s.storeArea, s.storeState].filter(Boolean).join(", ")));
    box.append(h);
    for (const l of s.lines) {
      const row = el("div", "line");
      row.append(photo(l.image, l.name ?? "", "lthumb"));
      const mid = el("div", "lmid");
      mid.append(el("div", "lname", l.name ?? "Product"));
      if (l.variantLabel) mid.append(el("div", "muted", l.variantLabel));
      mid.append(el("div", "lprice", l.lineFormatted));
      row.append(mid);
      row.append(stepper(l.quantity, (q) => void setQuantity({ ...lineArgs(l), quantity: q }, `qty:${l.productId}`), `qty:${l.productId}`));
      box.append(row);
    }
    const link = checkoutLinks[s.storefrontSlug];
    const foot = el("div", "storefoot");
    if (link) {
      foot.append(el("span", "muted", link.expiresAt ? `Checkout link ready until ${new Date(link.expiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" })}` : "Checkout link ready"));
      foot.append(button("Open checkout again", "primary", () => void app.openLink({ url: link.url })));
      for (const n of link.notAdded) box.append(el("p", "muted", n));
    } else {
      foot.append(button(`Check out at ${s.storeName}`, "primary wide", () => void checkout(s), `checkout:${s.storefrontSlug}`));
    }
    box.append(foot);
    out.push(box);
  }
  out.push(el("p", "muted small", "Delivery is added at checkout from your address. Prices and stock are confirmed again when you pay, and your money is held safe until your order arrives."));
  return out;
}

function basketBar(): HTMLElement | null {
  if (basket.itemCount === 0 && !notice) return null;
  // The cart screen already leads with the total; the bar would say it twice.
  if (screen.kind === "basket" && !notice) return null;
  const bar = el("div", "bar");
  if (notice) bar.append(el("span", "notice", notice));
  if (basket.itemCount > 0) {
    const sum = el("span", "sum");
    sum.append(
      el("strong", "", basket.totalFormatted),
      el("span", "muted", ` + delivery · ${basket.itemCount} ${basket.itemCount === 1 ? "item" : "items"}`)
    );
    bar.append(sum);
    if (screen.kind !== "basket") {
      bar.append(button("View cart", "primary", () => go({ kind: "basket" })));
    }
  }
  return bar;
}

/** Moves to another screen; a notice belongs to the screen it was shown on. */
function go(next: Screen): void {
  screen = next;
  notice = "";
  render();
}

function render(): void {
  const parts = screen.kind === "detail" ? detailScreen(screen) : screen.kind === "basket" ? basketScreen() : listScreen();
  const bar = basketBar();
  root.replaceChildren(...parts, ...(bar ? [bar] : []));
}

// ---------------------------------------------------------------- host wiring

/** The text block of a search_products result, as JSON. */
export function parseResult(result: any): { products?: Product[]; pagination?: { total?: number } | null } | null {
  const text = (result?.content ?? []).find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function applyContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    hostTheme = true;
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

// Until the host says otherwise, follow the device's light or dark setting, so
// the view never flashes the wrong theme and still matches in a host that
// sends no theme. The host's own theme and colours win once they arrive.
let hostTheme = false;
const deviceDark = window.matchMedia?.("(prefers-color-scheme: dark)");
applyDocumentTheme(deviceDark?.matches ? "dark" : "light");
deviceDark?.addEventListener?.("change", (e) => {
  if (!hostTheme) applyDocumentTheme(e.matches ? "dark" : "light");
});

const app = new App({ name: "Paylo shopping", version: "2.0.0" }, {});

app.ontoolinput = (params) => {
  const q = (params.arguments as any)?.query;
  if (typeof q === "string") query = q;
};
app.ontoolresult = (result) => {
  const data = parseResult(result);
  products = (data?.products ?? []).filter((p) => p && typeof p.id === "string");
  resultTotal = data?.pagination?.total ?? products.length;
  loaded = true;
  screen = { kind: "list" };
  render();
};
app.onhostcontextchanged = (ctx) => applyContext(ctx);

render();
app
  .connect()
  .then(async () => {
    applyContext(app.getHostContext());
    // Products added from an earlier search in this conversation.
    const data = await call("basket_view", {});
    if (data.basket) {
      basket = data.basket;
      render();
    }
  })
  .catch(() => {});
