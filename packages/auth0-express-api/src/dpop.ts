import type { Request } from 'express';
import type { ApiClient, DPoPOptions } from '@auth0/auth0-api-js';

/** The DPoP behaviour of an `ApiClient`, as `dpop.mode` of `createAuth0Api()`. */
export type DpopMode = NonNullable<DPoPOptions['mode']>;

/** The proof algorithms that `@auth0/auth0-api-js` accepts, advertised to clients in the `algs` parameter. */
const DPOP_ALGS = 'ES256';

// The router knows the mode, `requiresAuth()` needs it to answer with the right challenges. A WeakMap keyed by the
// client keeps it out of the public `req.auth0` surface.
const modes = new WeakMap<object, DpopMode>();

export function setDpopMode(client: ApiClient, mode: DPoPOptions['mode']): void {
  modes.set(client, mode ?? 'allowed');
}

export function getDpopMode(client: ApiClient): DpopMode {
  return modes.get(client) ?? 'allowed';
}

export type AuthScheme = 'Bearer' | 'DPoP';

/** The `WWW-Authenticate` challenge of one scheme, with no error. */
export function bareChallenge(scheme: AuthScheme): string {
  return scheme === 'DPoP' ? `DPoP algs="${DPOP_ALGS}"` : 'Bearer';
}

/** The schemes a mode accepts, in the order they are advertised. */
export function schemesFor(mode: DpopMode): AuthScheme[] {
  if (mode === 'required') return ['DPoP'];
  if (mode === 'disabled') return ['Bearer'];
  return ['Bearer', 'DPoP'];
}

/** The `WWW-Authenticate` challenges for a request that carries no usable credentials. */
export function challengesFor(mode: DpopMode): string | string[] {
  const challenges = schemesFor(mode).map(bareChallenge);
  return challenges.length === 1 ? challenges[0]! : challenges;
}

export interface Credentials {
  scheme: AuthScheme;
  accessToken: string;
  /** The `DPoP` request header. Only read for the `DPoP` scheme. */
  dpopProof?: string;
}

/**
 * Reads the access token, the scheme it was sent with, and the DPoP proof from the request. Returns `undefined` when
 * there is no `Bearer` or `DPoP` token to read.
 */
export function getCredentials(req: Request): Credentials | undefined {
  const parts = req.headers.authorization?.split(' ');
  const accessToken = parts?.length === 2 ? parts[1] : undefined;

  if (!accessToken) {
    return undefined;
  }

  const scheme = parts![0]!.toLowerCase();

  if (scheme === 'bearer') {
    return { scheme: 'Bearer', accessToken };
  }

  if (scheme === 'dpop') {
    const proof = req.headers.dpop;
    return { scheme: 'DPoP', accessToken, dpopProof: typeof proof === 'string' ? proof : undefined };
  }

  return undefined;
}

/**
 * The URL of the request as the client called it, for the `htu` check of the proof. It relies on `req.protocol` and
 * `req.get('host')`, which follow the `trust proxy` setting of the app. The query string is ignored by the check.
 */
export function getRequestUrl(req: Request): string {
  return `${req.protocol}://${req.get('host') ?? ''}${req.originalUrl}`;
}
