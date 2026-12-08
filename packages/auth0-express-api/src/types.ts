import type { ActClaim, DPoPOptions } from '@auth0/auth0-api-js';

export interface RequiresAuthOptions {
  scopes?: string | string[];
}

export interface Token {
  sub: string;
  aud: string | string[];
  iss: string;
  scope?: string;
  /**
   * The RFC 8693 actor claim, present when this token was obtained through a
   * token exchange. Pass the token to `getCurrentActor()` or
   * `getDelegationChain()` to read the delegation chain.
   */
  act?: ActClaim;

  [claim: string]: unknown;
}

export interface Auth0ApiOptions {
  /**
   * The auth0 domain (without https://).
   * Can be provided via AUTH0_DOMAIN environment variable.
   */
  domain?: string;
  /**
   * The audience for the API.
   * Can be provided via AUTH0_AUDIENCE environment variable.
   */
  audience?: string;
  /**
   * The optional client ID of the application.
   * Required when calling Auth0 as a client through `req.auth0.client`, for
   * example `getTokenOnBehalfOf()`.
   */
  clientId?: string;
  /**
   * The optional client secret of the application.
   * At least one of `clientSecret` or `clientAssertionSigningKey` is required
   * when calling Auth0 as a client through `req.auth0.client`.
   */
  clientSecret?: string;
  /**
   * The optional client assertion signing key to use.
   * At least one of `clientSecret` or `clientAssertionSigningKey` is required
   * when calling Auth0 as a client through `req.auth0.client`.
   */
  clientAssertionSigningKey?: string | CryptoKey;
  /**
   * The optional client assertion signing algorithm to use with the `clientAssertionSigningKey`.
   * If not provided, it will default to `RS256`.
   */
  clientAssertionSigningAlg?: string;
  /**
   * Optional, custom Fetch implementation to use.
   */
  customFetch?: typeof fetch;
  /**
   * Optional list of allowed asymmetric JWT algorithms for verifying the access token's signature.
   * Defaults to `['RS256']` when not provided. An empty list or a symmetric (`HS*`) algorithm makes
   * `createAuth0Api()` throw an `InvalidConfigurationError`.
   */
  algorithms?: string[];
  /**
   * Controls how DPoP (RFC 9449) sender-constrained access tokens are handled.
   *
   * - `mode: 'allowed'` (default): accept `Bearer` and `DPoP` requests. A token bound to a key (`cnf.jkt`) must be
   *   presented with the `DPoP` scheme and a valid proof.
   * - `mode: 'required'`: accept only `DPoP` requests.
   * - `mode: 'disabled'`: accept only `Bearer` requests and ignore DPoP.
   *
   * `iatOffset` (default 300) and `iatLeeway` (default 30) set, in seconds, how old and how far in the future the `iat`
   * of a proof may be.
   *
   * The proof is bound to the URL of the request, so behind a reverse proxy set Express's `trust proxy` setting
   * so that `req.protocol` and `req.host` match the URL the client called.
   *
   * An invalid value makes `createAuth0Api()` throw an `InvalidConfigurationError`.
   */
  dpop?: DPoPOptions;
}
