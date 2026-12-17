/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi } from 'vitest';
import { ExpressCookieHandler } from './express-cookie-handler.js';
import type { StoreOptions } from '../types.js';

function createStoreOptions(): StoreOptions {
  return {
    request: { cookies: {} } as any,
    response: { cookie: vi.fn(), clearCookie: vi.fn() } as any,
  };
}

describe('ExpressCookieHandler', () => {
  describe('setCookie', () => {
    it('converts maxAge from seconds to milliseconds', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', { maxAge: 3600 }, storeOptions);

      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'value', {
        maxAge: 3_600_000,
      });
    });

    it('should ensure 0 remains 0', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', { maxAge: 0 }, storeOptions);
      
      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'value', {
        maxAge: 0,
      });
    });

    it('sets maxAge to undefined when not provided', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', {}, storeOptions);

      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'value', {
        maxAge: undefined,
      });
    });

    it('passes other options through unchanged', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', { maxAge: 60, httpOnly: true, secure: true, path: '/' }, storeOptions);

      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'value', {
        maxAge: 60_000,
        httpOnly: true,
        secure: true,
        path: '/',
      });
    });

    it('records the raw value in request.cookies so a later getCookie in the same request returns it', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', { maxAge: 60 }, storeOptions);

      expect(handler.getCookie('session', storeOptions)).toBe('value');
    });

    it('overwrites a value the request already carried', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'old' };

      handler.setCookie('session', 'new', {}, storeOptions);

      expect(handler.getCookie('session', storeOptions)).toBe('new');
    });

    it('does not encode the value that it records in request.cookies', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'a b;c=d/é', {}, storeOptions);

      expect(handler.getCookie('session', storeOptions)).toBe('a b;c=d/é');
      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'a b;c=d/é', { maxAge: undefined });
    });

    it('treats maxAge 0 as a clear: a later getCookie finds nothing, and the response still gets maxAge 0', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'old', other: 'kept' };

      handler.setCookie('session', '', { maxAge: 0 }, storeOptions);

      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', '', { maxAge: 0 });
      expect(handler.getCookie('session', storeOptions)).toBeUndefined();
      expect(handler.getCookies(storeOptions)).toEqual({ other: 'kept' });
    });

    it('does not throw when request.cookies is undefined, and a later getCookie returns the value', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      (storeOptions.request as any).cookies = undefined;

      expect(() => handler.setCookie('session', 'value', {}, storeOptions)).not.toThrow();

      expect(storeOptions.response.cookie).toHaveBeenCalledWith('session', 'value', { maxAge: undefined });
      expect(handler.getCookie('session', storeOptions)).toBe('value');
    });
  });

  describe('getCookie', () => {
    it('returns the cookie value from the request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'abc123' };

      const value = handler.getCookie('session', storeOptions);

      expect(value).toBe('abc123');
    });

    it('returns undefined for a missing cookie', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      const value = handler.getCookie('missing', storeOptions);

      expect(value).toBeUndefined();
    });
  });

  describe('getCookies', () => {
    it('returns all cookies from the request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'abc', other: 'xyz' };

      const cookies = handler.getCookies(storeOptions);

      expect(cookies).toEqual({ session: 'abc', other: 'xyz' });
    });

    it('includes a cookie written by setCookie in the same request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { other: 'xyz' };

      handler.setCookie('session', 'abc', {}, storeOptions);

      expect(handler.getCookies(storeOptions)).toEqual({ other: 'xyz', session: 'abc' });
    });

    it('omits a cookie removed by deleteCookie in the same request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'abc', other: 'xyz' };

      handler.deleteCookie('session', storeOptions);

      expect(handler.getCookies(storeOptions)).toEqual({ other: 'xyz' });
      expect(Object.keys(handler.getCookies(storeOptions))).not.toContain('session');
    });
  });

  describe('deleteCookie', () => {
    it('calls clearCookie on the response without options when none provided', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.deleteCookie('session', storeOptions);

      expect(storeOptions.response.clearCookie).toHaveBeenCalledWith('session', undefined);
    });

    it('forwards only path and domain to clearCookie, ignoring other cookie attributes', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.deleteCookie('session', storeOptions, {
        path: '/app',
        domain: 'example.com',
        maxAge: 3600,
        secure: true,
        sameSite: 'lax',
      });

      expect(storeOptions.response.clearCookie).toHaveBeenCalledWith('session', {
        path: '/app',
        domain: 'example.com',
      });
    });

    it('returns undefined from getCookie after the cookie is deleted in the same request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'old' };

      handler.deleteCookie('session', storeOptions);

      expect(handler.getCookie('session', storeOptions)).toBeUndefined();
    });

    it('returns undefined from getCookie when the cookie was set and then deleted in the same request', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      handler.setCookie('session', 'value', {}, storeOptions);
      handler.deleteCookie('session', storeOptions);

      expect(handler.getCookie('session', storeOptions)).toBeUndefined();
      expect(handler.getCookies(storeOptions)).toEqual({});
    });

    it('leaves the other cookies of the request alone', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      storeOptions.request.cookies = { session: 'old', other: 'xyz' };

      handler.deleteCookie('session', storeOptions);

      expect(handler.getCookie('other', storeOptions)).toBe('xyz');
    });

    it('does not throw when deleting a name that was never set', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();

      expect(() => handler.deleteCookie('never-set', storeOptions)).not.toThrow();

      expect(storeOptions.response.clearCookie).toHaveBeenCalledWith('never-set', undefined);
    });

    it('does not throw when request.cookies is undefined', () => {
      const handler = new ExpressCookieHandler();
      const storeOptions = createStoreOptions();
      (storeOptions.request as any).cookies = undefined;

      expect(() => handler.deleteCookie('session', storeOptions)).not.toThrow();

      expect(storeOptions.response.clearCookie).toHaveBeenCalledWith('session', undefined);
    });
  });
});
