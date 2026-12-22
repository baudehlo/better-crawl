# Changelog

All notable changes to better-crawl. npm had 0.3.3 as its latest release; 0.4.0 to 0.5.0 were
tagged in git history only, so 0.6.0 on npm contains everything below.

## 0.6.2 (2026-12-22)

- **`browser.timezoneId` and `browser.locale` set the browser's time zone and locale** (playwright
  engine). A page that formats dates or times in the browser shows them in that zone, not the host's:
  a crawl host running in UTC can read a Toronto site as Toronto shows it with
  `browser: { timezoneId: 'America/Toronto', locale: 'en-CA' }`. Default unchanged (the host's zone).
  Applies to the scout, self-test, replay, and heal runs, sandboxed or not.

## 0.6.1 (2026-12-02)

- **`blockResources` saves bandwidth on the playwright engine** (for example on a metered residential
  proxy). Off by default. `true` aborts images, media, and fonts, and requests to known analytics, ad,
  chat-widget, video-embed, consent, and captcha hosts. `{ types, hosts }` replaces either list;
  `DEFAULT_BLOCKED_RESOURCE_TYPES` and `DEFAULT_BLOCKED_HOSTS` are exported to extend or filter. A
  page's own document always loads. Applies to the scout, self-test, replay, and heal runs.

## 0.6.0 (2026-11-30)

Behaviour changes:
- **`page` events show the page as the crawl read it (playwright engine).** A page is now
  snapshotted when the crawl leaves it (`goto`, `click`) or ends on it, not right after navigation.
  The HTML therefore includes what the page's own scripts drew after load, and what the crawler's
  waits and interactions revealed. Cheerio is unchanged.
- **A heal names its healer.** When `heal` repairs an artifact, it writes its own model into
  `manifest.stats.model` and updates `manifest.stats.generatedAt`. A host can tell a healed artifact
  from the one it stored (for example, a hand-written crawler is no longer hand-written once healed).

## 0.5.0 (2026-11-30)

- **Works with models that reject forced tool use** (for example `claude-sonnet-5-5`, which gets
  native structured output from the AI SDK):
  - Codegen and the selector-only heal now ask for selectors as a list of `{ name, css, ... }`
    (converted to the manifest's table). The old name-keyed record could only come back empty under
    strict structured output.
  - When the scout's forced `report_findings` is answered in plain text, the loop now ends normally
    and asks for the report in up to two follow-up turns, instead of failing the whole generation.
- Tokens spent by a failed scout loop or codegen call are reported (`llm-usage`), and the
  "self-test failed" log says why (lint errors, or the run's error and failed assertions).
- **Breaking for custom `LlmClient` implementations:** `runAgentLoop` takes `messages` (to continue a
  conversation) and returns them.

## 0.4.2 (2026-11-21)

- **A site the browser cannot load is scouted as cheerio-only.** When the browser fails to load a
  page (an auth challenge, a proxy 407, an error page, a blank page) but a plain fetch works, the
  scout says so, reads raw HTML from then on, checks selectors with cheerio, and rejects engine
  `playwright` in `report_findings`.
- **Proxy credentials in the URL work in the browser.** `ProxyOptions.server` may carry credentials
  (`http://user:pass@host:port`); they are now passed to Playwright as `username`/`password`
  (explicit fields win). Before, the browser got the proxy's 407.

## 0.4.1 (2026-11-19)

- The scout's forced report fits its input-token budget: `report_findings` is forced once only three
  more steps the size of the last one fit (the report, a rejection, its fix), instead of at 80%.

## 0.4.0 (2026-11-18)

- **`codeChecks`** (common option): your own static checks on generated code. They run with the
  library's lint, before any self-test, in generation and heal; each returned string is a failure
  the repair turn is asked to fix.
- **`maxScoutInputTokens`** (generate option): a budget for the scout's input tokens summed over its
  steps. `report_findings` is forced near the end, and the loop stops when the budget is spent.
- Codegen never copies the site's data (dates, items, names, prices, fallback values) into the code,
  and defers to the task instructions when they give their own rule for dates without a year.
