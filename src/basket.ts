/**
 * The shopper's basket inside the Paylo shopping view (the MCP App).
 *
 * One basket per MCP session, so every product carousel in a conversation
 * adds to the same basket and shows the same total. Kept in memory, like the
 * sessions themselves: a restart empties it, which is fine because nothing in
 * it is an order. Checkout makes one Paylo cart link per store (a link holds
 * one store's products), and Paylo confirms prices and stock again there.
 *
 * The name, picture and price stored with each line come from the view and
 * are for showing the basket only. They never price anything.
 */

export type BasketLineInput = {
  productId: string;
  storefrontSlug: string;
  quantity: number;
  name?: string;
  variantLabel?: string;
  image?: string;
  unitKobo?: number;
  productUrl?: string;
  storeName?: string;
  storeArea?: string;
  storeState?: string;
};

type Line = Required<Pick<BasketLineInput, "productId" | "storefrontSlug" | "quantity">> &
  Omit<BasketLineInput, "productId" | "storefrontSlug" | "quantity"> & { addedAt: number };

type Basket = { lines: Map<string, Line>; touchedAt: number };

export const BASKET_LIMITS = { linesPerStore: 25, lines: 50, maxQuantity: 99, ttlMs: 24 * 60 * 60 * 1000 };

export function formatKobo(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

export class BasketStore {
  private baskets = new Map<string, Basket>();
  constructor(private now: () => number = Date.now) {}

  private sweep(): void {
    const cutoff = this.now() - BASKET_LIMITS.ttlMs;
    for (const [key, basket] of this.baskets) if (basket.touchedAt < cutoff) this.baskets.delete(key);
  }

  private basket(key: string): Basket {
    this.sweep();
    let basket = this.baskets.get(key);
    if (!basket) {
      basket = { lines: new Map(), touchedAt: this.now() };
      this.baskets.set(key, basket);
    }
    return basket;
  }

  /** Sets a product's quantity. 0 removes it. Returns an error sentence when
   *  the basket is full, otherwise null. */
  set(key: string, input: BasketLineInput): string | null {
    const basket = this.basket(key);
    basket.touchedAt = this.now();
    const quantity = Math.max(0, Math.min(BASKET_LIMITS.maxQuantity, Math.floor(input.quantity)));
    const id = input.productId.toLowerCase();
    if (quantity === 0) {
      basket.lines.delete(id);
      return null;
    }
    const existing = basket.lines.get(id);
    if (!existing) {
      const sameStore = [...basket.lines.values()].filter((l) => l.storefrontSlug === input.storefrontSlug).length;
      if (sameStore >= BASKET_LIMITS.linesPerStore) {
        return `A basket can hold ${BASKET_LIMITS.linesPerStore} different products from one store. Check out this store first.`;
      }
      if (basket.lines.size >= BASKET_LIMITS.lines) {
        return `The basket is full (${BASKET_LIMITS.lines} products). Check out a store first.`;
      }
    }
    basket.lines.set(id, {
      ...existing,
      ...stripUndefined(input),
      quantity,
      addedAt: existing?.addedAt ?? this.now(),
    } as Line);
    return null;
  }

  view(key: string) {
    const basket = this.basket(key);
    const stores = new Map<string, { storefrontSlug: string; storeName?: string; storeArea?: string; storeState?: string; lines: Line[] }>();
    const lines = [...basket.lines.values()].sort((a, b) => a.addedAt - b.addedAt);
    for (const line of lines) {
      let store = stores.get(line.storefrontSlug);
      if (!store) {
        store = { storefrontSlug: line.storefrontSlug, lines: [] };
        stores.set(line.storefrontSlug, store);
      }
      store.storeName ??= line.storeName;
      store.storeArea ??= line.storeArea;
      store.storeState ??= line.storeState;
      store.lines.push(line);
    }
    let total = 0;
    let count = 0;
    const storeList = [...stores.values()].map((s) => {
      const subtotal = s.lines.reduce((sum, l) => sum + (l.unitKobo ?? 0) * l.quantity, 0);
      total += subtotal;
      count += s.lines.reduce((sum, l) => sum + l.quantity, 0);
      return {
        storefrontSlug: s.storefrontSlug,
        storeName: s.storeName ?? s.storefrontSlug,
        storeArea: s.storeArea ?? null,
        storeState: s.storeState ?? null,
        lines: s.lines.map(({ addedAt, ...line }) => ({
          ...line,
          lineKobo: (line.unitKobo ?? 0) * line.quantity,
          lineFormatted: formatKobo((line.unitKobo ?? 0) * line.quantity),
        })),
        subtotalKobo: subtotal,
        subtotalFormatted: formatKobo(subtotal),
      };
    });
    return {
      itemCount: count,
      totalKobo: total,
      totalFormatted: formatKobo(total),
      stores: storeList,
      note: "Delivery is added at checkout from the shopper's address. Each store checks out on its own Paylo link, and prices and stock are confirmed again there.",
    };
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
