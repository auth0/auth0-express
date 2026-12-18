import { Request, Response, NextFunction } from 'express';
import type { RequiresAuthOptions, Token } from '../types.js';
import { sendBearerError } from './claim-auth.js';
import { challengesFor, getCredentials, getDpopMode, getRequestUrl } from '../dpop.js';

function validateScopes(token: Token, requiredScopes: string | string[]): boolean {
  const scopes = Array.isArray(requiredScopes) ? requiredScopes : [requiredScopes];

  // Extract token scopes (handling different formats)
  let tokenScopes: string[] = [];

  if (token.scope) {
    tokenScopes = typeof token.scope === 'string' ? token.scope.split(' ') : token.scope;
  }

  // All required scopes must be present
  return scopes.every((required) => tokenScopes.includes(required));
}

/**
 * Middleware factory to require authentication on a route
 * @param options RequiresAuthOptions
 * @returns Express middleware function
 */
export function requiresAuth(options: RequiresAuthOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // Express 4 ignores a rejected promise, so anything that throws while
    // answering goes to `next()` instead.
    try {
      const apiClient = req.auth0?.client;

      if (!apiClient) {
        return next(
          new Error('Auth0 ApiClient not found on request. Make sure the Auth0 Express API router is registered.')
        );
      }

      const mode = getDpopMode(apiClient);
      const credentials = getCredentials(req);

      if (!credentials) {
        return res.status(401).header('WWW-Authenticate', challengesFor(mode)).end();
      }

      const { accessToken, scheme } = credentials;
      let token: Token;

      try {
        token = (await apiClient.verifyAccessToken(
          scheme === 'DPoP'
            ? {
                accessToken,
                scheme: 'dpop',
                dpopProof: credentials.dpopProof as string,
                httpMethod: req.method,
                httpUrl: getRequestUrl(req),
              }
            : { accessToken }
        )) as Token;
      } catch (error) {
        // The messages can hold text from the request, such as the name of an unknown `crit` entry of the token or the
        // reason a proof was refused.
        const { code, message } = error as { code?: string; message?: string };
        const options = { scheme, fromRequest: true };

        if (code === 'verify_access_token_error') {
          return sendBearerError(res, 401, 'invalid_token', message ?? '', undefined, options);
        }

        // RFC 9449 section 7.1: a refused proof is a 401 under the DPoP scheme.
        if (code === 'invalid_dpop_proof') {
          return sendBearerError(res, 401, 'invalid_dpop_proof', message ?? '', undefined, {
            ...options,
            scheme: 'DPoP',
          });
        }

        if (code === 'invalid_request') {
          // No message means the request used a scheme this API does not take, or sent a DPoP token with no proof. Like a
          // request with no credentials, that is answered with the challenges and no error.
          if (!message) {
            return res.status(401).header('WWW-Authenticate', challengesFor(mode)).end();
          }

          return sendBearerError(res, 400, 'invalid_request', message, undefined, options);
        }

        return sendBearerError(res, 401, 'invalid_token', 'Invalid token', undefined, { scheme });
      }

      let scopesAllowed = true;

      if (options.scopes) {
        try {
          scopesAllowed = validateScopes(token, options.scopes);
        } catch {
          // A `scope` claim that is neither a string nor a list cannot be read. Auth0 never issues one. As in 1.0.0, the
          // token is answered as an invalid token, and the error handler of the app is not called.
          return sendBearerError(res, 401, 'invalid_token', 'Invalid token', undefined, { scheme });
        }
      }

      if (!scopesAllowed) {
        return sendBearerError(res, 403, 'insufficient_scope', 'Insufficient scopes', undefined, { scheme });
      }

      req.auth0.user = token;
      // Non-enumerable, so logging or serialising `req.auth0` cannot leak it.
      Object.defineProperty(req.auth0, 'token', {
        value: accessToken,
        enumerable: false,
        writable: true,
        configurable: true,
      });
      // Outside the verification `try`, so that an error thrown from here is not answered as a failed token. It goes to
      // the outer catch, and so to `next(error)`.
      next();
    } catch (error) {
      next(error);
    }
  };
}
