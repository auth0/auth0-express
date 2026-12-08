import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { createHash } from 'node:crypto';
import * as jose from 'jose';
import express from 'express';
import request from 'supertest';
import { createAuth0Api, requiresAuth, type DPoPOptions } from './index.js';
import { generateToken, jwks } from './test-utils/tokens.js';
import { parseChallenge } from './test-utils/www-authenticate.js';

const domain = 'auth0.local';
const audience = '<audience>';
const host = 'api.example.com';
const url = `http://${host}/test`;

const server = setupServer(
  http.get(`https://${domain}/.well-known/openid-configuration`, () =>
    HttpResponse.json({
      issuer: `https://${domain}/`,
      token_endpoint: `https://${domain}/oauth/token`,
      jwks_uri: `https://${domain}/.well-known/jwks.json`,
    })
  ),
  http.get(`https://${domain}/.well-known/jwks.json`, () => HttpResponse.json({ keys: jwks }))
);

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

type Key = Awaited<ReturnType<typeof newKey>>;

async function newKey() {
  const { publicKey, privateKey } = await jose.generateKeyPair('ES256');
  const jwk = await jose.exportJWK(publicKey);
  return { privateKey, jwk, jkt: await jose.calculateJwkThumbprint(jwk) };
}

const athOf = (accessToken: string) => createHash('sha256').update(accessToken).digest('base64url');

interface ProofOptions {
  signer?: Key;
  jwk?: jose.JWK;
  htm?: string;
  htu?: string;
  iat?: number;
  ath?: string;
  claims?: Record<string, unknown>;
}

async function makeProof(key: Key, accessToken: string, o: ProofOptions = {}) {
  return new jose.SignJWT({
    htm: o.htm ?? 'GET',
    htu: o.htu ?? url,
    ath: o.ath ?? athOf(accessToken),
    jti: crypto.randomUUID(),
    ...o.claims,
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: o.jwk ?? key.jwk })
    .setIssuedAt(o.iat)
    .sign((o.signer ?? key).privateKey);
}

const boundToken = (key: Key) =>
  generateToken(domain, 'user_123', audience, undefined, undefined, undefined, { cnf: { jkt: key.jkt } });

function app(dpop?: DPoPOptions, options: Parameters<typeof requiresAuth>[0] = {}, trustProxy = false) {
  const a = express();
  if (trustProxy) a.set('trust proxy', true);
  a.use(createAuth0Api({ domain, audience, dpop }));
  a.get('/test', requiresAuth(options), (req, res) => res.json({ sub: req.auth0.user?.sub }));
  return a;
}

const get = (a: express.Express) => request(a).get('/test').set('Host', host);

// Node joins repeated headers with a comma, so read the raw header lines to see one challenge per line.
const challenges = (res: request.Response) =>
  res.res.rawHeaders.flatMap((value, i, all) => (all[i - 1]?.toLowerCase() === 'www-authenticate' && i % 2 === 1 ? [value] : [])).map(parseChallenge);

describe('DPoP requests', () => {
  it.each([undefined, { mode: 'allowed' }, { mode: 'required' }] as const)('should accept a valid proof (%j)', async (dpop) => {
    const key = await newKey();
    const token = await boundToken(key);
    const res = await get(app(dpop))
      .set('Authorization', `DPoP ${token}`)
      .set('DPoP', await makeProof(key, token));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sub: 'user_123' });
  });

  it('should accept the scheme in any case', async () => {
    const key = await newKey();
    const token = await boundToken(key);
    const res = await get(app()).set('Authorization', `dpop ${token}`).set('DPoP', await makeProof(key, token));

    expect(res.status).toBe(200);
  });

  it('should ignore the query string when it compares the URL', async () => {
    const key = await newKey();
    const token = await boundToken(key);
    const res = await request(app())
      .get('/test?a=1')
      .set('Host', host)
      .set('Authorization', `DPoP ${token}`)
      .set('DPoP', await makeProof(key, token));

    expect(res.status).toBe(200);
  });

  it('should match the URL a proxy forwarded when trust proxy is on', async () => {
    const key = await newKey();
    const token = await boundToken(key);
    const proof = await makeProof(key, token, { htu: `https://${host}/test` });
    const res = await get(app(undefined, {}, true))
      .set('X-Forwarded-Proto', 'https')
      .set('Authorization', `DPoP ${token}`)
      .set('DPoP', proof);

    expect(res.status).toBe(200);
  });

  it('should refuse the forwarded URL when trust proxy is off', async () => {
    const key = await newKey();
    const token = await boundToken(key);
    const proof = await makeProof(key, token, { htu: `https://${host}/test` });
    const res = await get(app())
      .set('X-Forwarded-Proto', 'https')
      .set('Authorization', `DPoP ${token}`)
      .set('DPoP', proof);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_dpop_proof');
  });

  it('should still accept an unbound token as Bearer in allowed mode', async () => {
    const token = await generateToken(domain, 'user_123', audience);
    const res = await get(app()).set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
  });

  it('should check the scopes of a DPoP request and answer under the DPoP scheme', async () => {
    const key = await newKey();
    const token = await generateToken(domain, 'user_123', audience, undefined, undefined, undefined, {
      cnf: { jkt: key.jkt },
      scope: 'read:a',
    });
    const res = await get(app(undefined, { scopes: ['write:a'] }))
      .set('Authorization', `DPoP ${token}`)
      .set('DPoP', await makeProof(key, token));

    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toMatch(/^DPoP error="insufficient_scope", .*algs="ES256"$/);
  });

  describe('refused proofs', () => {
    const cases: Array<[string, (key: Key, token: string) => Promise<ProofOptions>, string]> = [
      ['a wrong method', async () => ({ htm: 'POST' }), 'htm'],
      ['a wrong URL', async () => ({ htu: 'http://api.example.com/other' }), 'htu'],
      ['a wrong access token hash', async () => ({ ath: athOf('another') }), 'ath'],
      ['an old iat', async () => ({ iat: Math.floor(Date.now() / 1000) - 3600 }), 'iat'],
      ['an iat in the future', async () => ({ iat: Math.floor(Date.now() / 1000) + 3600 }), 'iat'],
      // The attack: the public key of the victim in the header, a signature of the attacker.
      ['a signature by another key than the one in the header', async (key) => ({ signer: await newKey(), jwk: key.jwk }), ''],
      ['a key that the token is not bound to', async () => {
        const other = await newKey();
        return { signer: other, jwk: other.jwk };
      }, ''],
    ];

    it.each(cases)('should answer 401 invalid_dpop_proof or invalid_token for %s', async (_label, build) => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app())
        .set('Authorization', `DPoP ${token}`)
        .set('DPoP', await makeProof(key, token, await build(key, token)));

      expect(res.status).toBe(401);
      expect(['invalid_dpop_proof', 'invalid_token']).toContain(res.body.error);
      const [first] = challenges(res);
      expect(first?.scheme).toBe('DPoP');
      expect(first?.params).toContainEqual(['algs', 'ES256']);
    });

    it('should refuse a proof that another key signed as invalid_dpop_proof', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app())
        .set('Authorization', `DPoP ${token}`)
        .set('DPoP', await makeProof(key, token, { signer: await newKey() }));

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_dpop_proof');
    });

    it('should refuse a bound token whose proof is for another key as invalid_token', async () => {
      const key = await newKey();
      const other = await newKey();
      const token = await boundToken(key);
      const res = await get(app())
        .set('Authorization', `DPoP ${token}`)
        .set('DPoP', await makeProof(other, token));

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_token');
    });

    it('should refuse a replay of a proof against another method', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const a = app();
      a.post('/test', requiresAuth(), (_req, res) => res.json({}));
      const res = await request(a)
        .post('/test')
        .set('Host', host)
        .set('Authorization', `DPoP ${token}`)
        .set('DPoP', await makeProof(key, token));

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_dpop_proof');
    });

    it('should refuse a DPoP token with no proof, with the challenges and no error', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app()).set('Authorization', `DPoP ${token}`);

      expect(res.status).toBe(401);
      expect(challenges(res).map((c) => c.scheme)).toEqual(['Bearer', 'DPoP']);
      expect(res.text).toBe('');
    });

    it('should refuse two proofs', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const proof = await makeProof(key, token);
      const res = await get(app()).set('Authorization', `DPoP ${token}`).set('DPoP', `${proof}, ${proof}`);

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_dpop_proof');
    });

    it('should refuse the DPoP scheme for a token that is not bound', async () => {
      const key = await newKey();
      const token = await generateToken(domain, 'user_123', audience);
      const res = await get(app()).set('Authorization', `DPoP ${token}`).set('DPoP', await makeProof(key, token));

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_token');
    });

    it('should keep a header that Node accepts for a hostile proof', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app()).set('Authorization', `DPoP ${token}`).set('DPoP', 'a"b\\c.d.e');

      expect(res.status).toBe(401);
      expect(() => challenges(res)).not.toThrow();
    });
  });

  describe('bound tokens as Bearer', () => {
    it('should refuse with a Bearer invalid_token error', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app()).set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_token');
      expect(res.headers['www-authenticate']).toMatch(/^Bearer error="invalid_token"/);
    });
  });

  describe('modes', () => {
    it('should advertise both schemes with no credentials in allowed mode', async () => {
      const res = await get(app());

      expect(res.status).toBe(401);
      expect(challenges(res)).toEqual([
        { scheme: 'Bearer', params: [] },
        { scheme: 'DPoP', params: [['algs', 'ES256']] },
      ]);
    });

    it('should advertise only DPoP with no credentials in required mode', async () => {
      const res = await get(app({ mode: 'required' }));

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('DPoP algs="ES256"');
    });

    it('should advertise only Bearer with no credentials in disabled mode', async () => {
      const res = await get(app({ mode: 'disabled' }));

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('should refuse Bearer in required mode with the DPoP challenge and no error', async () => {
      const token = await generateToken(domain, 'user_123', audience);
      const res = await get(app({ mode: 'required' })).set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('DPoP algs="ES256"');
    });

    it('should refuse DPoP in disabled mode with the Bearer challenge', async () => {
      const key = await newKey();
      const token = await boundToken(key);
      const res = await get(app({ mode: 'disabled' }))
        .set('Authorization', `DPoP ${token}`)
        .set('DPoP', await makeProof(key, token));

      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
    });

    it('should throw for an invalid dpop option', () => {
      expect(() => createAuth0Api({ domain, audience, dpop: { mode: 'sometimes' } as never })).toThrow(
        'Invalid DPoP configuration'
      );
    });
  });
});
