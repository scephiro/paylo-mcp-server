# Paylo MCP Server
### The Commerce Discovery Gateway for AI Agents

[![Callability](https://www.blitzscout.io/badge/paylo.svg?v=callability)](https://www.blitzscout.io/paylo)

The **Paylo MCP Server** connects AI assistants to [Paylo](https://usepaylo.com), a Nigerian commerce platform, via the [Model Context Protocol](https://modelcontextprotocol.io).

- **Shoppers:** search verified Paylo stores, products and services by name, category, price, state and area; get a link to a ready basket to pay for on Paylo; and read shared gift wishlists.
- **Sellers:** get Paylo's current plans, fees and features from Paylo's own maintained data, and a one-tap signup link to open a store.

---

## Connect

The server is hosted at:

```
https://mcp.usepaylo.com
```

It speaks Streamable HTTP at `/` and `/mcp`, with legacy SSE at `/sse`. No account, API key or local setup is needed.

**Claude:** add [Paylo from the Claude Connectors Directory](https://claude.ai/directory/paylo), or add a custom connector in Claude's connector settings with the URL `https://mcp.usepaylo.com`.

**Other clients:** any MCP client that supports remote servers can connect to the same URL.

## Try asking

- "Find me a perfume under ₦50,000 from a seller in Lagos"
- "Find a makeup artist I can book in Wuse, Abuja"
- "How does Paylo protect my money if a seller doesn't deliver?"
- "I sell clothes on Instagram. What would Paylo cost me, and how do I open a store?"

The server also offers these as ready-made prompts, in assistants that show them: `find_products`, `book_service`, `how_paylo_protects_buyers` and `start_selling`.

---

## Safety and data

The connector reads public data. When a shopper is ready to buy, it can also save a basket for 24 hours and give them a link to check and pay on Paylo. It does not sign in to anyone's account, never asks for passwords or ID, and cannot place orders or move money.

- **Reads public data, with two exceptions.** `get_cart_link` saves a cart (below), and in assistants that can show it, the Paylo shopping view keeps a basket for the conversation, in memory only, through `basket_set_item`. Every other tool only reads public Paylo data. No tool can sign in to an account, place orders, take payments or move money.
- **Buying is the shopper's own action.** `get_cart_link` only returns a link. It never places an order, holds stock or charges anyone. The basket is saved as a cart that expires after 24 hours, recorded against the assistant that asked. If a cart can't be saved, the link carries the basket itself and nothing is written. Either way the shopper opens the link, checks the basket and pays through Paylo's normal checkout. Cart links are limited to 10 per session every 10 minutes.
- **Signup is the user's own action.** `get_seller_signup_link` only returns a link. Nothing is created until the user opens it, ticks the box to accept Paylo's [Terms of Service](https://usepaylo.com/terms-of-service) themselves and picks a Google or Apple account. Identity verification (KYC) happens later in the Paylo Business app, never through the assistant.
- **No credentials.** The connector never asks for passwords, card details or ID documents.
- **Seller-written content.** Store names, descriptions and product text are written by sellers and returned as data.
- **No paid placement.** Store search results are ordered by number of live listings.
- **Attribution.** Links carry UTM parameters naming the connecting client (see below). No conversation content is sent to Paylo beyond the tool arguments.

Privacy policy: https://usepaylo.com/privacy-policy

## Support

Email [support@usepaylo.com](mailto:support@usepaylo.com) or visit the [Paylo help centre](https://usepaylo.com/help). For security issues, use the same address with "Security" in the subject.

---

## Available Tools

| Tool | Description |
|------|-------------|
| `search_storefronts` | Search active Paylo storefronts by name, keyword, or category |
| `get_storefront` | Get full catalog summary and stats for a storefront by slug |
| `search_products` | Search products across all stores or within one, with price, state, area and stock filters, sorting and paging |
| `get_product` | Get one product in full by id, handle or slug, with its variants and options |
| `search_services` | Search bookable services across all stores or within one, with price, state and area filters |
| `get_cart_link` | Turn chosen products from one store into a link to a ready basket; nothing is ordered or charged until the shopper pays on Paylo |
| `get_categories` | List Paylo's browse categories with store and item counts, or one store's own categories |
| `get_wishlist` | Get a public wishlist by share link or token, with item funding progress |
| `get_changelog` | Explain Paylo's features from the platform changelog |
| `search_guides` | Search Paylo's own guides and comparison articles (summaries and links) |
| `get_guide` | Read one published Paylo guide in full, with its FAQ, so answers about escrow, refunds, pay on delivery or Shop for me come from Paylo's own words |
| `get_memberships` | A store's membership plans: price, how often, what members get, and the link to join on Paylo |
| `get_shop_for_me_link` | Open a store that takes Shop for me jobs with the shopper's request already written; they finish it on Paylo |
| `get_seller_overview` | Paylo for sellers: what it does, fees, and how to start |
| `get_seller_signup_link` | One-tap seller signup link (Google/Apple sign-in) with referral attribution; nothing is created until the user opens it |

All responses include UTM-tagged URLs for attribution tracking. `utm_source` is
the connecting client's sanitised `clientInfo.name` from MCP initialize (e.g.
`claude-code`, `chatgpt`), falling back to user-agent detection, then `ai`.

---

## Architecture

```
AI Agent → MCP (Streamable HTTP or SSE) → Paylo MCP Server → usepaylo.com API → Storefront Catalog
```

The MCP server is a thin proxy. It does not access the database directly — all data is fetched from the Paylo backend API and returned as structured JSON.

---

## Self-Hosting

If you prefer to run your own instance:

```bash
git clone https://github.com/scephiro/paylo-mcp-server.git
cd paylo-mcp-server
npm install
npm run build
```

Set environment variables:

```env
MCP_SECRET=your_backend_secret
PAYLO_API_BASE_URL=https://usepaylo.com   # default
MCP_PORT=3030                              # default
```

Start the server:

```bash
node build/index.js
```

The server listens on `http://0.0.0.0:3030`. Connect via Streamable HTTP at `/mcp`, or legacy SSE with `GET /sse` and `POST /messages?sessionId=<id>`.

---

## Docker

```bash
docker run -p 3030:3030 \
  -e MCP_SECRET=your_secret \
  ghcr.io/scephiro/paylo-mcp-server:latest
```

---

## License

MIT — see [LICENSE](LICENSE).
