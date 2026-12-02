import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BLOCKED_HOSTS,
  DEFAULT_BLOCKED_RESOURCE_TYPES,
  isBlockedHost,
  resolveBlockResources,
} from '../src/runtime/block.js';

describe('resolveBlockResources', () => {
  it('is off unless asked', () => {
    expect(resolveBlockResources(undefined)).toBeUndefined();
    expect(resolveBlockResources(false)).toBeUndefined();
  });

  it('true blocks the built-in types and hosts', () => {
    expect(resolveBlockResources(true)).toEqual({
      types: [...DEFAULT_BLOCKED_RESOURCE_TYPES],
      hosts: [...DEFAULT_BLOCKED_HOSTS],
    });
  });

  it('an object replaces either list and keeps the other default', () => {
    const hosts = DEFAULT_BLOCKED_HOSTS.filter((h) => h !== 'google.com/recaptcha');
    expect(resolveBlockResources({ hosts })).toEqual({ types: [...DEFAULT_BLOCKED_RESOURCE_TYPES], hosts });
    expect(resolveBlockResources({ types: ['image'] })?.types).toEqual(['image']);
  });

  it('rejects a resource type it does not know', () => {
    expect(() => resolveBlockResources({ types: ['images'] })).toThrow(/unknown resource type "images"/);
  });
});

describe('isBlockedHost', () => {
  it('matches a host and its subdomains, and an optional path prefix', () => {
    const hosts = ['clarity.ms', 'google.com/recaptcha'];
    expect(isBlockedHost('https://clarity.ms/tag.js', hosts)).toBe(true);
    expect(isBlockedHost('https://www.clarity.ms:8443/x', hosts)).toBe(true);
    expect(isBlockedHost('https://notclarity.ms/x', hosts)).toBe(false);
    expect(isBlockedHost('https://www.google.com/recaptcha/api.js', hosts)).toBe(true);
    expect(isBlockedHost('https://www.google.com/maps', hosts)).toBe(false);
    expect(isBlockedHost('data:image/png;base64,AA', hosts)).toBe(false);
  });
});
