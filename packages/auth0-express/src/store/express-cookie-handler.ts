import { CookieHandler, CookieSerializeOptions } from '@auth0/auth0-server-js';
import { StoreOptions } from '../types.js';
import { getRequestContext } from './request-context.js';

/**
 * Express-specific cookie handler that uses AsyncLocalStorage to automatically
 * access the current request and response objects.
 *
 * This implementation supports both explicit storeOptions and AsyncLocalStorage context.
 * When storeOptions are provided, they take precedence. Otherwise, it falls back to
 * retrieving the request context from AsyncLocalStorage.
 */
export class ExpressCookieHandler implements CookieHandler<StoreOptions> {
  setCookie(name: string, value: string, options?: CookieSerializeOptions, storeOptions?: StoreOptions): void {
    const { request, response } = storeOptions ?? getRequestContext();

    // options.maxAge is in seconds, but Express expects milliseconds
    const maxAge = options?.maxAge != null ? options.maxAge * 1000 : undefined;

    response.cookie(name, value, { ...options, maxAge });

    // The browser sends its cookies once, and cookie-parser reads them once, so a later read in this request would
    // see the old value. Record the raw value too, so that the request reads its own writes.
    // `maxAge: 0` is how a store asks to clear a cookie, and the browser drops it, so a later read must not find it.
    // The record is by name only: it does not model `path` or `domain`, so it is not a copy of the browser's cookies.
    if (options?.maxAge != null && options.maxAge <= 0) {
      if (request.cookies) {
        delete request.cookies[name];
      }
    } else {
      request.cookies ??= {};
      request.cookies[name] = value;
    }
  }

  getCookie(name: string, storeOptions?: StoreOptions): string | undefined {
    const { request } = storeOptions ?? getRequestContext();
    return request.cookies?.[name];
  }

  getCookies(storeOptions?: StoreOptions): Record<string, string> {
    const { request } = storeOptions ?? getRequestContext();
    return request.cookies as Record<string, string>;
  }

  deleteCookie(name: string, storeOptions?: StoreOptions, options?: CookieSerializeOptions): void {
    const { request, response } = storeOptions ?? getRequestContext();
    response.clearCookie(name, options ? { path: options.path, domain: options.domain } : undefined);

    // Same as in setCookie: a later read in this request must not see the cookie that was cleared.
    if (request.cookies) {
      delete request.cookies[name];
    }
  }
}
