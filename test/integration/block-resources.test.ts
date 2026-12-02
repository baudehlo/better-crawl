import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveBlockResources } from '../../src/runtime/block.js';
import { executeArtifact } from '../../src/runtime/execute.js';
import { makeArtifact } from '../helpers/make-artifact.js';
import { startAuthProxy, type AuthProxy } from '../fixtures/sites/auth-proxy.js';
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

describe.skipIf(!hasBrowser)('blockResources', () => {
  let site: FixtureSite;
  let proxy: AuthProxy;
  let log: string[];

  beforeAll(async () => {
    proxy = await startAuthProxy('crawler', 's3cret');
    site = await startSite((req, res) => {
      log.push(`${(req.headers.host ?? '').split(':')[0]} ${req.url}`);
      const port = (req.headers.host ?? '').split(':')[1];
      if (req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=600' });
        res.end(`fetch('/data.json').then((r) => r.json()).then((d) => { document.querySelector('main').textContent = d.text; });`);
      } else if (req.url === '/data.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'drawn from data' }));
      } else if (req.url === '/' || req.url === '/two') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          html(
            `<main></main><img src="/pic.png"><script src="/app.js"></script>` +
              `<script src="http://localhost:${port}/tracker.js"></script>`,
          ),
        );
      } else {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end('');
      }
    });
  });
  afterAll(async () => {
    await site?.close();
    await proxy?.close();
  });

  const crawl = `export default async function crawl(ctx) {
  await ctx.goto(ctx.entryUrl);
  await ctx.waitFor('drawn');
  await ctx.goto(ctx.entryUrl + 'two');
  await ctx.waitFor('drawn');
}
`;

  const expected = [
    '127.0.0.1 /',
    '127.0.0.1 /app.js',
    '127.0.0.1 /data.json',
    '127.0.0.1 /two',
    '127.0.0.1 /app.js',
    '127.0.0.1 /data.json',
  ];

  async function run(opts: { block: boolean; noSandbox: boolean; proxied?: boolean }): Promise<string[]> {
    log = [];
    const artifact = makeArtifact(
      {
        engine: 'playwright',
        entryUrl: `${site.url}/`,
        selectors: { drawn: { css: 'main:has-text("drawn from data")', description: 'drawn', expect: 'one' } },
      },
      crawl,
    );
    const blockResources = resolveBlockResources(opts.block && { hosts: ['localhost'] });
    const { report } = await executeArtifact(artifact, {
      limits: { delayMs: 0 },
      ignoreRobots: true,
      noSandbox: opts.noSandbox,
      ...(opts.proxied ? { proxy: { server: proxy.url.replace('http://', 'http://crawler:s3cret@') } } : {}),
      ...(blockResources ? { blockResources } : {}),
    });
    expect(report.runtimeError).toBeUndefined();
    return log;
  }

  it.each([false, true])('aborts images and blocked hosts, keeps the page, its scripts and their data (noSandbox %s)', async (noSandbox) => {
    expect(await run({ block: true, noSandbox })).toEqual(expected);
  });

  // Playwright answers the proxy's auth challenge in the same request interception that blocks.
  it('blocks behind an authenticating proxy', async () => {
    expect(await run({ block: true, noSandbox: false, proxied: true })).toEqual(expected);
    expect(proxy.log).toContain(`200 ${site.url}/two`);
  });

  it('loads everything when off', async () => {
    const requested = await run({ block: false, noSandbox: true });
    expect(requested).toContain('127.0.0.1 /pic.png');
    expect(requested).toContain('localhost /tracker.js');
  });
});
