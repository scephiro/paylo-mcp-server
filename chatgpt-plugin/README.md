# Paylo in the ChatGPT plugin directory

The package for listing Paylo in ChatGPT's plugin directory, so a ChatGPT user
can add it in one click. OpenAI's docs: [submission](https://developers.openai.com/plugins/deploy/submission),
[review](https://developers.openai.com/plugins/deploy/app-review),
[guidelines](https://developers.openai.com/plugins/plugin-guidelines).

| File | What it is |
|---|---|
| `plugin.json` | Listing text, links, logo, review test cases, countries |
| `mcp.json` | The server: `https://mcp.usepaylo.com/mcp`, no sign-in |
| `assets/logo.png` | Square 512 px logo |

Tools, their annotations, the shopping view and the server instructions are
not in the package: the portal reads them from the live server ("Scan Tools"),
and rescans it daily after publication.

## Build the ZIP

```sh
cd chatgpt-plugin && rm -f ../paylo-chatgpt-plugin.zip && zip -r ../paylo-chatgpt-plugin.zip plugin.json mcp.json assets
```

`plugin.json`, `mcp.json` and `assets/` must sit at the root of the ZIP.

## Before uploading

1. **Demo video.** Record a short screen capture of the five positive test
   prompts in ChatGPT (Developer Mode, custom connector at
   `https://mcp.usepaylo.com/mcp`), upload it somewhere a reviewer can open
   without signing in, and put the link in `review.demo_recording_url`.
2. **Developer name.** `interface.developerName` must match the verified
   business name on the OpenAI organisation exactly.
3. **Category.** `Shopping` is a guess: the docs only say to use a category
   title from the dashboard. Change it to the dashboard's exact wording.
4. **Countries.** `publication.countries` lists where the listing shows:
   Nigeria plus the UK, US and Canada for buyers abroad. Edit as wanted.

## Submitting

1. Verify the organisation (individual or business) in the OpenAI Platform
   settings.
2. platform.openai.com/plugins: upload the ZIP under the verified developer
   identity.
3. Domain verification: the portal shows a token. Set it as
   `OPENAI_APPS_CHALLENGE` on the Render service and redeploy; the server
   answers `https://mcp.usepaylo.com/.well-known/openai-apps-challenge` with
   exactly that token.
4. Scan Tools, check what it imported, then Submit for review.
5. After approval, press Publish. Only then does it appear in the directory.

## Known risks in review

- **Memberships.** The guidelines allow commerce in physical goods only and
  exclude subscriptions. `get_memberships` links to a store's recurring plans.
  If review objects, take it out of the ChatGPT listing or explain that plans
  are mostly recurring physical deliveries. No test case uses it.
- **Checkout links.** One guideline asks for checkout on your own domain;
  another says not to link straight to a checkout page. `get_cart_link` opens
  a basket page on usepaylo.com that the shopper confirms before checkout.
- **Saved carts.** Test prompt 2 makes a real saved cart at `miscents` each
  time a reviewer runs it. It expires unopened and the nightly sweep deletes it.
- **`mcp.json` and its schema.** OpenAI's own example puts
  `extensions["com.openai"].auth` inside the server entry, as here. The
  published Agent Plugins schema does not allow extra keys there. The portal
  is what validates the package, so this follows OpenAI's example; if the
  upload rejects it, remove the `extensions` block.

Changing the server address later needs a new plugin. Changing the listing
text or test cases needs a new draft and another review. Tool changes are
picked up by the daily scan; a new tool stays unavailable until approved.
