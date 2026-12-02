import type { BrowserContext } from 'playwright';
import type { BlockResourcesOptions } from '../types.js';

/** Resource types `blockResources: true` aborts: the bulk of a page's bytes, never its data. */
export const DEFAULT_BLOCKED_RESOURCE_TYPES: readonly string[] = ['image', 'media', 'font'];

/**
 * Analytics, ad, chat-widget, video-embed, consent and captcha hosts that
 * `blockResources: true` aborts. An entry matches the host and its subdomains;
 * `host/path` also requires that path prefix.
 */
export const DEFAULT_BLOCKED_HOSTS: readonly string[] = [
  'googletagmanager.com',
  'google-analytics.com',
  'googleadservices.com',
  'googlesyndication.com',
  'doubleclick.net',
  'adservice.google.com',
  'connect.facebook.net',
  'facebook.com',
  'hotjar.com',
  'clarity.ms',
  'analytics.tiktok.com',
  'snap.licdn.com',
  'px.ads.linkedin.com',
  'bat.bing.com',
  'ct.pinterest.com',
  'widget.intercom.io',
  'js.intercomcdn.com',
  'js.hs-scripts.com',
  'js.hs-analytics.net',
  'js.hsadspixel.net',
  'js.hs-banner.com',
  'embed.tawk.to',
  'static.zdassets.com',
  'client.crisp.chat',
  'youtube.com',
  'youtube-nocookie.com',
  'ytimg.com',
  'player.vimeo.com',
  'js-agent.newrelic.com',
  'bam.nr-data.net',
  'browser.sentry-cdn.com',
  'cdn.segment.com',
  'cdn.mxpnl.com',
  'fullstory.com',
  'consent.cookiebot.com',
  'cdn.cookielaw.org',
  'google.com/recaptcha',
  'gstatic.com/recaptcha',
  'maps.googleapis.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

export interface ResolvedBlockResources {
  types: string[];
  hosts: string[];
}

const RESOURCE_TYPES = new Set([
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'xhr',
  'fetch',
  'eventsource',
  'websocket',
  'manifest',
  'other',
]);

export function resolveBlockResources(
  option: boolean | BlockResourcesOptions | undefined,
): ResolvedBlockResources | undefined {
  if (!option) return undefined;
  const { types = DEFAULT_BLOCKED_RESOURCE_TYPES, hosts = DEFAULT_BLOCKED_HOSTS } =
    option === true ? {} : option;
  for (const type of types) {
    if (!RESOURCE_TYPES.has(type)) {
      throw new TypeError(
        `blockResources: unknown resource type "${type}" (one of ${[...RESOURCE_TYPES].join(', ')})`,
      );
    }
  }
  return { types: [...types], hosts: [...hosts] };
}

/** Whether a URL falls under one of the host entries — pure, for tests. */
export function isBlockedHost(url: string, hosts: readonly string[]): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname, pathname } = new URL(url);
  return hosts.some((entry) => {
    const slash = entry.indexOf('/');
    const host = slash < 0 ? entry : entry.slice(0, slash);
    return (
      (hostname === host || hostname.endsWith(`.${host}`)) &&
      (slash < 0 || pathname.startsWith(entry.slice(slash)))
    );
  });
}

/**
 * Abort the context's requests of the blocked types and hosts; a page's own
 * document always loads. Playwright routing disables the HTTP cache, but so
 * does its handling of proxy credentials, which is the case this exists for.
 */
export async function blockContextResources(
  context: BrowserContext,
  block: ResolvedBlockResources,
): Promise<void> {
  const types = new Set(block.types);
  await context.route('**/*', (route) => {
    const request = route.request();
    const type = request.resourceType();
    const pageDocument = type === 'document' && request.frame().parentFrame() === null;
    if (!pageDocument && (types.has(type) || isBlockedHost(request.url(), block.hosts))) {
      return route.abort('blockedbyclient');
    }
    return route.fallback();
  });
}
