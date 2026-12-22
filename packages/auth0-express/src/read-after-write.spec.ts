/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test, describe, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { http, HttpResponse } from 'msw';
import { StatelessStateStore } from '@auth0/auth0-server-js';
import type { StateData } from '@auth0/auth0-server-js';
import {
  domain,
  server,
  setupTests,
  resetMockConfig,
  createConfiguredApp,
  parseCookies,
  mockOpenIdConfiguration,
} from './test-utils/test-setup.js';
import { decrypt, encrypt } from './test-utils/encryption.js';
import { ExpressCookieHandler } from './store/express-cookie-handler.js';
import type { StoreOptions } from './types.js';

// The SDK keeps the session in a cookie. It saves the session on the response and reads it from the request, so a save
// in a request must be visible to a later read in the same request. These specs call the client twice in one route.

const SESSION_COOKIE = '__a0_session';
const SESSION_SECRET = '<secret>';
const SCOPE = 'openid profile email offline_access';

beforeAll(() =>
  server.listen({
    onUnhandledRequest: 'bypass',
  })
);

afterAll(() => server.close());

beforeEach(async () => {
  await setupTests();
});

afterEach(() => {
  resetMockConfig();
  server.resetHandlers();
});

const nowInSeconds = () => Math.floor(Date.now() / 1000);

/** The `Cookie` header of a browser that holds a stateless session with an expired access token and a refresh token. */
async function expiredSessionCookie(refreshToken: string): Promise<string> {
  const state: StateData = {
    user: { sub: 'user_123' },
    idToken: undefined,
    refreshToken,
    tokenSets: [{ audience: 'default', accessToken: 'AT_EXPIRED', scope: SCOPE, expiresAt: nowInSeconds() - 3600 }],
    internal: { sid: 'sid_123', createdAt: nowInSeconds() },
  };
  const value = await encrypt(state as any, SESSION_SECRET, SESSION_COOKIE, nowInSeconds() + 3600);
  return `${SESSION_COOKIE}.0=${value}`;
}

/** The session that a browser would hold after it applied the `Set-Cookie` headers of a response, in order. */
async function readSession(setCookieHeader: string | string[] | undefined): Promise<StateData | undefined> {
  const chunks = Object.entries(parseCookies(setCookieHeader))
    .filter(([name, value]) => name.startsWith(`${SESSION_COOKIE}.`) && value !== '')
    .sort(([a], [b]) => parseInt(a.split('.')[1] ?? '0', 10) - parseInt(b.split('.')[1] ?? '0', 10));
  if (chunks.length === 0) return undefined;
  return (await decrypt(chunks.map(([, value]) => value).join(''), SESSION_SECRET, SESSION_COOKIE)) as any;
}

/**
 * A token endpoint that behaves like a tenant with refresh token rotation on and no leeway: every refresh token works
 * once, and one that was used before is refused. It records every request that it gets.
 */
function mockRotatingTokenEndpoint(firstRefreshToken: string) {
  let current = firstRefreshToken;
  let rotations = 0;
  const requests: { grantType: string | null; refreshToken: string | null }[] = [];

  server.use(
    http.post(mockOpenIdConfiguration.token_endpoint, async ({ request }) => {
      const body = new URLSearchParams(await request.text());
      const grantType = body.get('grant_type');
      const refreshToken = grantType === 'refresh_token' ? body.get('refresh_token') : body.get('subject_token');
      requests.push({ grantType, refreshToken });

      if (refreshToken !== current) {
        return HttpResponse.json(
          { error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' },
          { status: 403 }
        );
      }

      if (grantType === 'refresh_token') {
        rotations += 1;
        current = `RT${rotations}`;
        return HttpResponse.json({
          access_token: `AT${rotations}`,
          refresh_token: current,
          expires_in: 3600,
          scope: SCOPE,
          token_type: 'Bearer',
        });
      }

      return HttpResponse.json({
        access_token: 'CONNECTION_AT',
        expires_in: 3600,
        scope: 'read:calendar',
        issued_token_type: 'http://auth0.com/oauth/token-type/federated-connection-access-token',
        token_type: 'Bearer',
      });
    })
  );

  return { requests };
}

describe.each([
  ['a stateless session', {}],
  [
    'a stateless session that is migrated from express-openid-connect',
    { legacyCompatibility: {}, sessionConfiguration: { absoluteDuration: 604800 } },
  ],
])('read after write in one request, with %s', (_name, extraOptions) => {
  function createApp() {
    return createConfiguredApp({
      domain: domain,
      clientId: '<client_id>',
      clientSecret: '<client_secret>',
      appBaseUrl: 'http://localhost:3000',
      sessionSecret: SESSION_SECRET,
      ...extraOptions,
    });
  }

  test('refreshes an expired access token once when getAccessToken is called twice', async () => {
    const tokenEndpoint = mockRotatingTokenEndpoint('RT0');
    const app = createApp();
    app.get('/tokens', async (req, res) => {
      try {
        const first = await req.auth0.client.getAccessToken();
        const second = await req.auth0.client.getAccessToken();
        res.json({ first: first.accessToken, second: second.accessToken });
      } catch (error) {
        res.status(500).json({ error: (error as Error).message });
      }
    });

    const res = await request(app)
      .get('/tokens')
      .set('cookie', await expiredSessionCookie('RT0'));

    // One refresh with the refresh token of the session. A second call would send RT0 again.
    expect(tokenEndpoint.requests).toEqual([{ grantType: 'refresh_token', refreshToken: 'RT0' }]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ first: 'AT1', second: 'AT1' });

    // The browser ends up with the rotated refresh token and the new access token:
    // the second call did not undo the save.
    const session = await readSession(res.headers['set-cookie']);
    expect(session?.refreshToken).toBe('RT1');
    expect(session?.tokenSets.map((tokenSet) => tokenSet.accessToken)).toEqual(['AT1']);
  });

  test('keeps the token set of getAccessToken when getAccessTokenForConnection follows it', async () => {
    const tokenEndpoint = mockRotatingTokenEndpoint('RT0');
    const app = createApp();
    app.get('/tokens', async (req, res) => {
      try {
        const accessToken = await req.auth0.client.getAccessToken();
        const connectionToken = await req.auth0.client.getAccessTokenForConnection({ connection: 'google-oauth2' });
        res.json({ accessToken: accessToken.accessToken, connectionToken: connectionToken.accessToken });
      } catch (error) {
        res.status(500).json({ error: (error as Error).message });
      }
    });

    const res = await request(app)
      .get('/tokens')
      .set('cookie', await expiredSessionCookie('RT0'));

    // The exchange for the connection uses the refresh token that the first call rotated to,
    // not the one that it replaced.
    expect(tokenEndpoint.requests.map(({ refreshToken }) => refreshToken)).toEqual(['RT0', 'RT1']);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: 'AT1', connectionToken: 'CONNECTION_AT' });

    const session = await readSession(res.headers['set-cookie']);
    expect(session?.refreshToken).toBe('RT1');
    expect(session?.tokenSets.map((tokenSet) => tokenSet.accessToken)).toEqual(['AT1']);
    expect(session?.connectionTokenSets?.map((tokenSet) => tokenSet.accessToken)).toEqual(['CONNECTION_AT']);
  });
});

describe('a session that shrinks inside one request', () => {
  const state = (padding: string): StateData => ({
    user: { sub: 'user_123' },
    idToken: undefined,
    refreshToken: padding,
    tokenSets: [],
    internal: { sid: 'sid_123', createdAt: nowInSeconds() },
  });

  // Replays the calls on the response like a browser does, in order, so the jar is what the next request would send.
  function createRequestWithJar() {
    const jar = new Map<string, string>();
    const response = {
      cookie: vi.fn((name: string, value: string) => void jar.set(name, value)),
      clearCookie: vi.fn((name: string) => void jar.delete(name)),
    };
    const storeOptions = { request: { cookies: {} }, response } as unknown as StoreOptions;
    return { jar, storeOptions };
  }

  test('leaves no chunk of the first save behind when the second save needs fewer chunks', async () => {
    const store = new StatelessStateStore<StoreOptions>({ secret: SESSION_SECRET }, new ExpressCookieHandler());
    const { jar, storeOptions } = createRequestWithJar();
    // The encrypted session is about 4/3 of this text, which needs three chunks of 3072 characters.
    const large = 'x'.repeat(5000);

    await store.set(SESSION_COOKIE, state(large), false, storeOptions);
    expect([...jar.keys()].sort()).toEqual([`${SESSION_COOKIE}.0`, `${SESSION_COOKIE}.1`, `${SESSION_COOKIE}.2`]);

    await store.set(SESSION_COOKIE, state('small'), false, storeOptions);
    expect([...jar.keys()]).toEqual([`${SESSION_COOKIE}.0`]);

    // The next request carries the jar and reads the small session.
    const nextRequest = createRequestWithJar().storeOptions;
    nextRequest.request.cookies = Object.fromEntries(jar);
    const session = await store.get(SESSION_COOKIE, nextRequest);
    expect(session?.refreshToken).toBe('small');
  });
});

// Not covered yet: calls that run at the same time in one request both read the session before either one saves, so
// both send the same refresh token. That needs a single refresh per session in `@auth0/auth0-server-js`.
test.todo('two token calls at the same time in one request (for example with Promise.all) refresh only once');

describe('a logout inside one request', () => {
  test('getUser finds no user after logout in the same request', async () => {
    const app = createConfiguredApp({
      domain: domain,
      clientId: '<client_id>',
      clientSecret: '<client_secret>',
      appBaseUrl: 'http://localhost:3000',
      sessionSecret: SESSION_SECRET,
    });
    app.get('/logout-then-user', async (req, res) => {
      try {
        const before = await req.auth0.client.getUser();
        await req.auth0.client.logout({ returnTo: 'http://localhost:3000' });
        const after = await req.auth0.client.getUser();
        res.json({ before: before?.sub ?? null, after: after?.sub ?? null });
      } catch (error) {
        res.status(500).json({ error: (error as Error).message });
      }
    });

    const res = await request(app)
      .get('/logout-then-user')
      .set('cookie', await expiredSessionCookie('RT0'));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ before: 'user_123', after: null });
    // The session cookie is cleared on the response as well.
    expect(parseCookies(res.headers['set-cookie'])[`${SESSION_COOKIE}.0`]).toBe('');
  });
});
