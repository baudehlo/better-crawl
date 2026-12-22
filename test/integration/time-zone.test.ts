import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { executeArtifact } from '../../src/runtime/execute.js';
import type { BrowserOptions } from '../../src/types.js';
import { makeArtifact } from '../helpers/make-artifact.js';
import { html, startSite, type FixtureSite } from '../fixtures/sites/server.js';

const hasBrowser = await (async () => {
  try {
    const pw = await import('playwright');
    const browser = await pw.chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
})();

// A page that formats a UTC instant in the browser, like a camp schedule widget.
const page = html(`<main></main><script>
  const at = new Date(Date.UTC(2026, 6, 6, 13, 0));
  document.querySelector('main').textContent = [
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
    navigator.language,
  ].join(' | ');
</script>`);

describe.skipIf(!hasBrowser)('browser timezoneId and locale', () => {
  let site: FixtureSite;
  beforeAll(async () => {
    site = await startSite((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    });
  });
  afterAll(async () => {
    await site?.close();
  });

  async function read(noSandbox: boolean, browser?: BrowserOptions): Promise<string> {
    const artifact = makeArtifact(
      {
        engine: 'playwright',
        entryUrl: `${site.url}/`,
        selectors: { drawn: { css: 'main:has-text("|")', description: 'drawn', expect: 'one' } },
      },
      `export default async function crawl(ctx) {
  await ctx.goto(ctx.entryUrl);
  await ctx.waitFor('drawn');
  ctx.emit('page', { text: (await ctx.text('drawn'))[0] });
}
`,
    );
    const { report, items } = await executeArtifact(artifact, {
      schemas: { page: z.object({ text: z.string() }) },
      limits: { delayMs: 0 },
      ignoreRobots: true,
      noSandbox,
      ...(browser ? { browser } : {}),
    });
    expect(report.runtimeError).toBeUndefined();
    return (items['page']?.[0] as { text: string }).text;
  }

  it.each([false, true])('pages read dates in the given zone and locale (noSandbox %s)', async (noSandbox) => {
    expect(await read(noSandbox, { timezoneId: 'America/Toronto', locale: 'en-CA' })).toBe(
      'America/Toronto | 9:00 AM | en-CA',
    );
  });

  it('defaults to the host zone', async () => {
    const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect((await read(true)).split(' | ')[0]).toBe(hostZone);
  });
});
