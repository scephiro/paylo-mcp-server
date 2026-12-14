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

type Service = {
  id: string;
  name?: string;
  price?: Money;
  salePrice?: Money;
  images?: string[];
  duration?: { formatted?: string } | null;
  availability?: { available?: boolean } | null;
  urls?: { service?: string } | null;
  store?: Store | null;
};
type Storefront = {
  slug: string;
  name?: string;
  description?: string;
  category?: string;
  icon?: string | null;
  image?: string | null;
  state?: string | null;
  area?: string | null;
  activeListings?: number;
  shopForMe?: boolean;
  urls?: { storefront?: string } | null;
  url?: string;
};
type Plan = {
  id: string;
  name?: string;
  intro?: string;
  price?: Money;
  terms?: string;
  charge?: string;
  benefits?: string[];
  image?: string | null;
  joinUrl?: string;
};
type WishItem = {
  id: string;
  name?: string;
  note?: string | null;
  image?: string | null;
  price?: string | null;
  is_purchased?: boolean;
  funding?: {
    goal?: string | null;
    progress?: string | null;
    remaining?: string | null;
    goal_kobo?: number | null;
    progress_kobo?: number;
    remaining_kobo?: number | null;
    is_fully_funded?: boolean;
    contributor_count?: number;
  } | null;
};
type Wishlist = {
  wishlist: { name?: string; owner?: string; target_date?: string | null; url?: string };
  items: WishItem[];
  summary?: { item_count?: number; fully_funded_count?: number; total_remaining_kobo?: number };
};

/** What the tool result is: the view draws whichever shopping tool called it. */
type Result =
  | { kind: "products" }
  | { kind: "services"; services: Service[]; total: number }
  | { kind: "stores"; stores: Storefront[]; total: number }
  | { kind: "memberships"; store: { name?: string; url?: string }; plans: Plan[] }
  | { kind: "wishlist"; data: Wishlist };

type Screen =
  | { kind: "list" }
  | { kind: "detail"; p: Product; full?: FullProduct; error?: string; choiceId?: string; qty: number; img: number; more: boolean }
  | { kind: "basket" }
  | { kind: "compose"; store: Storefront; text: string; error?: string };

const root = document.getElementById("root") as HTMLElement;
let query = "";
let products: Product[] = [];
let resultTotal = 0;
let loaded = false; // the search result has arrived
let result: Result = { kind: "products" };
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

// ---------------------------------------------------------------- services, stores, memberships, wishlists

function countHead(n: number, noun: string, plural: string, right: string): HTMLElement {
  const head = el("div", "head");
  head.append(el("span", "count", `${n} ${n === 1 ? noun : plural}${query ? ` for "${query}"` : ""}`));
  head.append(el("span", "brand", right));
  return head;
}

function servicesScreen(list: Service[], total: number): HTMLElement[] {
  if (list.length === 0) return [el("p", "empty-state", query ? `No services on Paylo matched "${query}".` : "No services found.")];
  const track = el("div", "track");
  for (const sv of list) {
    const c = el("article", "card");
    const url = sv.urls?.service;
    if (url) c.onclick = () => void app.openLink({ url });
    const open = sv.availability?.available !== false;
    const media = photo(sv.images?.[0], sv.name ?? "", "media");
    if (!open) media.append(el("span", "badge", "Not taking bookings"));
    c.append(media);
    const body = el("div", "body");
    body.append(el("h3", "name", sv.name ?? "Service"));
    body.append(priceNode(sv.price, sv.salePrice));
    if (sv.duration?.formatted) body.append(el("div", "where", sv.duration.formatted));
    const store = el("div", "store");
    store.append(el("span", "storename", sv.store?.name ?? "Paylo store"));
    body.append(store);
    const where = place(sv.store);
    if (where) body.append(el("div", "where", where));
    const actions = el("div", "actions");
    if (url) actions.append(button(open ? "Book on Paylo" : "See on Paylo", "ghost", () => void app.openLink({ url })));
    body.append(actions);
    c.append(body);
    track.append(c);
  }
  return [countHead(total, "service", "services", "Pick a time on Paylo"), track];
}

function storesScreen(list: Storefront[], total: number): HTMLElement[] {
  if (list.length === 0) return [el("p", "empty-state", query ? `No stores on Paylo matched "${query}".` : "No stores found.")];
  const track = el("div", "track");
  for (const st of list) {
    const c = el("article", "card");
    const url = st.urls?.storefront ?? st.url;
    if (url) c.onclick = () => void app.openLink({ url });
    const media = photo(st.image ?? st.icon ?? undefined, st.name ?? "", "media cover");
    if (st.icon) {
      const logo = photo(st.icon, "", "logo");
      media.append(logo);
    }
    c.append(media);
    const body = el("div", "body");
    body.append(el("h3", "name", st.name ?? st.slug));
    const where = place(st);
    if (where) body.append(el("div", "where", where));
    const facts = [st.category, st.activeListings ? `${st.activeListings} listings` : null].filter(Boolean).join(" · ");
    if (facts) body.append(el("div", "where", facts));
    // Only some stores take Shop for me; its button is the mark, so no extra chip.
    const actions = el("div", st.shopForMe ? "actions stack" : "actions");
    if (url) actions.append(button("Visit", "ghost", () => void app.openLink({ url })));
    if (st.shopForMe) actions.append(button("Shop for me", "ghost", () => go({ kind: "compose", store: st, text: "" })));
    body.append(actions);
    c.append(body);
    track.append(c);
  }
  return [countHead(total, "store", "stores", "Verified stores"), track];
}

async function sendShopForMe(d: Extract<Screen, { kind: "compose" }>): Promise<void> {
  const text = d.text.trim();
  if (text.length < 3) {
    d.error = "Say what you want in a few words.";
    render();
    return;
  }
  busy = "shopforme";
  d.error = undefined;
  render();
  try {
    const data = await call("get_shop_for_me_link", { storefrontSlug: d.store.slug, request: text });
    if (data.url) {
      void app.updateModelContext({
        content: [{ type: "text", text: `The shopper started a Shop for me request at ${d.store.name ?? d.store.slug}: "${text}". They finish it on Paylo.` }],
      }).catch(() => {});
      await app.openLink({ url: data.url });
      notice = "Opened on Paylo. Finish the request there.";
    }
  } catch (e) {
    d.error = (e as Error).message;
  } finally {
    busy = null;
    render();
  }
}

function composeScreen(d: Extract<Screen, { kind: "compose" }>): HTMLElement[] {
  const top = el("div", "head");
  top.append(button("← Stores", "link", () => go({ kind: "list" })));
  const box = el("div", "compose");
  box.append(el("h2", "title", `Shop for me at ${d.store.name ?? d.store.slug}`));
  box.append(el("p", "muted", "Tell them what you want. They find it, and you approve the price before you pay for the items."));
  const field = el("textarea", "brief");
  field.value = d.text;
  field.placeholder = "e.g. Two 50cl jars of pure honey, delivered to Bwari";
  field.maxLength = 500;
  field.rows = 3;
  field.oninput = () => {
    d.text = field.value;
    if (d.error) {
      d.error = undefined;
      errLine.textContent = "";
    }
  };
  box.append(field);
  const errLine = el("p", "field-error", d.error ?? "");
  box.append(errLine);
  box.append(el("p", "muted small", "No payment here. On Paylo you confirm the request and where it goes, and pay the store's Shop for me fee."));
  const actions = el("div", "buy");
  actions.append(button("Continue on Paylo", "primary wide", () => void sendShopForMe(d), "shopforme"));
  box.append(actions);
  // Put the cursor in the box when the screen opens.
  setTimeout(() => field.focus(), 0);
  return [top, box];
}

function membershipsScreen(store: { name?: string; url?: string }, plans: Plan[]): HTMLElement[] {
  const name = store.name ?? "This store";
  if (plans.length === 0) return [el("p", "empty-state", `${name} has no memberships on Paylo right now.`)];
  const head = el("div", "head");
  head.append(el("span", "count", `${name} memberships`));
  head.append(el("span", "brand", "Join on Paylo"));
  const track = el("div", "track wide");
  for (const plan of plans) {
    const c = el("article", "card plan");
    const media = photo(plan.image ?? undefined, plan.name ?? "", "media short");
    if (!plan.image) {
      media.classList.remove("empty");
      media.classList.add("mono");
      media.append(el("span", "initials", initials(plan.name ?? "M")));
    }
    c.append(media);
    const body = el("div", "body");
    body.append(el("h3", "name", plan.name ?? "Membership"));
    body.append(el("div", "now", plan.terms ?? plan.price?.formatted ?? ""));
    if (plan.intro) body.append(el("p", "intro", plan.intro));
    const benefits = plan.benefits ?? [];
    if (benefits.length) {
      const ul = el("ul", "perks");
      for (const b of benefits.slice(0, 4)) ul.append(el("li", "", b));
      body.append(ul);
      if (benefits.length > 4) body.append(el("div", "where", `and ${benefits.length - 4} more`));
    }
    if (plan.charge) body.append(el("p", "muted small", plan.charge));
    const actions = el("div", "actions");
    const url = plan.joinUrl;
    if (url) actions.append(button("Join on Paylo", "ghost", () => void app.openLink({ url })));
    body.append(actions);
    c.append(body);
    track.append(c);
  }
  return [head, track];
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (words.slice(0, 2).map((w) => w[0]).join("") || "M").toUpperCase();
}

function wishlistScreen(w: Wishlist): HTMLElement[] {
  const info = w.wishlist ?? {};
  const url = info.url;
  const head = el("div", "wishhead");
  const left = el("div", "who");
  left.append(el("strong", "", info.name ?? "Wishlist"));
  const when = info.target_date ? new Date(info.target_date).toLocaleDateString("en-NG", { day: "numeric", month: "short" }) : null;
  left.append(el("span", "muted", [info.owner ? `${info.owner}'s wishlist` : null, when ? `for ${when}` : null].filter(Boolean).join(" · ")));
  head.append(left);
  if (url) head.append(button("Gift on Paylo", "primary", () => void app.openLink({ url })));

  const items = w.items ?? [];
  const remaining = w.summary?.total_remaining_kobo ?? 0;
  const open = items.filter((i) => !i.is_purchased && !i.funding?.is_fully_funded).length;
  // The figure that says why the list was opened: what is still to give.
  const lead = el("p", "lead");
  lead.textContent =
    items.length === 0
      ? "Nothing on this wishlist yet."
      : open === 0
        ? "Everything on this wishlist is covered."
        : `${naira(remaining)} still to go across ${open} ${open === 1 ? "item" : "items"}.`;

  const list = el("div", "wishlist");
  for (const it of items) {
    const row = el("div", "wishrow");
    if (url) row.onclick = () => void app.openLink({ url });
    row.append(photo(it.image ?? undefined, it.name ?? "", "lthumb"));
    const mid = el("div", "lmid");
    mid.append(el("div", "lname", it.name ?? "Item"));
    const f = it.funding;
    const done = it.is_purchased || f?.is_fully_funded;
    if (done) {
      mid.append(el("span", "chip-tag", it.is_purchased ? "Bought" : "Fully funded"));
    } else if (f?.goal_kobo) {
      const pct = Math.max(0, Math.min(100, Math.round(((f.progress_kobo ?? 0) / f.goal_kobo) * 100)));
      const bar = el("div", "meter");
      const fill = el("div", "fill");
      fill.style.width = `${pct}%`;
      bar.append(fill);
      mid.append(bar);
      mid.append(
        el("div", "where", (f.progress_kobo ?? 0) > 0 ? `${f.progress ?? ""} of ${f.goal ?? ""} given` : `${f.goal ?? it.price ?? ""}, nothing given yet`)
      );
    } else if (it.price) {
      mid.append(el("div", "where", it.price));
    }
    if (it.note) mid.append(el("div", "where", it.note));
    row.append(mid);
    list.append(row);
  }
  return [head, lead, list];
}

/** Moves to another screen; a notice belongs to the screen it was shown on. */
function go(next: Screen): void {
  screen = next;
  notice = "";
  render();
}

function resultScreen(): HTMLElement[] {
  if (!loaded) return [el("p", "empty-state", "Searching Paylo…")];
  switch (result.kind) {
    case "services":
      return servicesScreen(result.services, result.total);
    case "stores":
      return storesScreen(result.stores, result.total);
    case "memberships":
      return membershipsScreen(result.store, result.plans);
    case "wishlist":
      return wishlistScreen(result.data);
    default:
      return listScreen();
  }
}

function render(): void {
  const parts =
    screen.kind === "detail"
      ? detailScreen(screen)
      : screen.kind === "basket"
        ? basketScreen()
        : screen.kind === "compose"
          ? composeScreen(screen)
          : resultScreen();
  const bar = basketBar();
  root.replaceChildren(...parts, ...(bar ? [bar] : []));
}

// ---------------------------------------------------------------- host wiring

/** The text block of a search_products result, as JSON. */
export function parseResult(result: any): any {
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
  // Phones get side margins; the notch and rounded corners get their insets.
  const root = document.documentElement;
  if (ctx.platform) root.dataset.platform = ctx.platform;
  if (ctx.safeAreaInsets) {
    root.style.setProperty("--inset-left", `${Math.max(0, ctx.safeAreaInsets.left ?? 0)}px`);
    root.style.setProperty("--inset-right", `${Math.max(0, ctx.safeAreaInsets.right ?? 0)}px`);
  }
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
app.ontoolresult = (toolResult) => {
  const data = parseResult(toolResult) ?? {};
  if (Array.isArray(data.services)) {
    const list = data.services.filter((x: any) => x && typeof x.id === "string");
    result = { kind: "services", services: list, total: data.pagination?.total ?? list.length };
  } else if (Array.isArray(data.storefronts)) {
    const list = data.storefronts.filter((x: any) => x && typeof x.slug === "string");
    result = { kind: "stores", stores: list, total: data.total ?? list.length };
  } else if (Array.isArray(data.plans)) {
    result = { kind: "memberships", store: data.store ?? {}, plans: data.plans.filter((x: any) => x && typeof x.id === "string") };
  } else if (data.wishlist && Array.isArray(data.items)) {
    result = { kind: "wishlist", data };
  } else {
    result = { kind: "products" };
    products = (data.products ?? []).filter((p: any) => p && typeof p.id === "string");
    resultTotal = data.pagination?.total ?? products.length;
  }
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
