jest.mock('./connectivity', () => ({
  checkServerReachable: jest.fn(),
}));

import { buildHeaders, FluentAPI } from './api';
import { authToken } from './authToken';

describe('buildHeaders', () => {
  beforeEach(() => {
    authToken.set(null);
  });

  it('omits Authorization when no token is set', () => {
    expect(buildHeaders()).toEqual({ 'Content-Type': 'application/json' });
  });

  it('includes Authorization when a token is set', () => {
    authToken.set('session-abc');
    expect(buildHeaders()).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer session-abc',
    });
  });

  it('prefers an explicit bearer over the global token', () => {
    authToken.set('global-token');
    expect(buildHeaders(undefined, 'explicit-token')).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer explicit-token',
    });
  });

  it('uses global token when explicit bearer is omitted', () => {
    authToken.set('global-token');
    expect(buildHeaders()).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer global-token',
    });
  });

  it('merges extra headers', () => {
    authToken.set('session-abc');
    expect(buildHeaders({ 'x-client-type': 'mobile' })).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer session-abc',
      'x-client-type': 'mobile',
    });
  });
});

describe('FluentAPI auth', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(fetchMock as unknown as typeof fetch);
    authToken.set(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('signIn stores the full bearer token from set-auth-token', async () => {
    const fullToken = 'abc123.SQ1HRA9rZ32gWBmvsIfuA2B2Fa/EkGIgyfjv57iHlQU=';
    const encodedHeader =
      'abc123.SQ1HRA9rZ32gWBmvsIfuA2B2Fa%2FEkGIgyfjv57iHlQU%3D';

    fetchMock.mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          token: 'abc123',
          user: { email: 't@fluent.local' },
        }),
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'set-auth-token' ? encodedHeader : null,
      },
    });

    const response = await FluentAPI.signIn('t@fluent.local', 't@123456');

    expect(response.token).toBe(fullToken);
  });

  it('sign-in, user lookup, sign-out and forgot-password never use the WebView cookie jar', async () => {
    // Pinned expo/fetch: anything but 'omit' routes through the WebView CookieManager.
    const usesWebViewCookieJar = (init?: RequestInit) =>
      (init?.credentials ?? 'include') !== 'omit';
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        text: async () =>
          JSON.stringify({ token: 'short', user: { email: 't@fluent.local' } }),
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'set-auth-token' ? 'header-token' : null,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ id: 241, email: 't@fluent.local' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ success: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ status: true }),
      });

    const signedIn = await FluentAPI.signIn('t@fluent.local', 't@123456');
    expect(signedIn.token).toBe('header-token');
    await FluentAPI.getUserByEmail('t@fluent.local', signedIn.token);
    authToken.set(signedIn.token);
    await FluentAPI.signOut();
    await FluentAPI.forgotPassword('t@fluent.local');

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/auth/sign-in/email',
      '/users/email/t%40fluent.local',
      '/api/auth/sign-out',
      '/api/auth/forget-password',
    ]);
    expect(calls.map(([, init]) => usesWebViewCookieJar(init))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(calls[0][1].headers).toMatchObject({
      'x-client-type': 'mobileV2',
      'User-Agent': 'fluent-mobile',
      Origin: 'http://localhost:9999',
    });
    expect(calls[0][1].headers).not.toHaveProperty('Authorization');
    expect(calls[1][1].headers).toMatchObject({
      Authorization: 'Bearer header-token',
    });
    expect(calls[2][1].headers).toMatchObject({
      Authorization: 'Bearer header-token',
      'x-client-type': 'mobileV2',
      'User-Agent': 'fluent-mobile',
    });
    expect(calls[3][1].headers).toMatchObject({
      'x-client-type': 'mobileV2',
      'User-Agent': 'fluent-mobile',
    });
  });

  it('signIn falls back to the body token when no set-auth-token header is exposed', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          token: 'body-token',
          user: { email: 't@fluent.local' },
        }),
      headers: { get: () => null },
    });

    await expect(
      FluentAPI.signIn('t@fluent.local', 't@123456'),
    ).resolves.toMatchObject({ token: 'body-token' });
    expect(fetchMock.mock.calls[0][1].credentials).toBe('omit');
  });

  it('signIn throws a stable error when the failure body is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => '',
    });

    await expect(
      FluentAPI.signIn('t@fluent.local', 'wrong'),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      message: 'API failed: 503',
    });
  });

  it('getUserProjects throws AuthError on 401 responses', async () => {
    authToken.set('revoked-token');

    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () =>
        JSON.stringify({ message: 'Invalid or revoked session token' }),
    });

    await expect(FluentAPI.getUserProjects(2)).rejects.toMatchObject({
      name: 'AuthError',
      message: 'Invalid or revoked session token',
    });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/self/projects');
    expect(url).not.toContain('/users/');
  });

  it.each([
    ['getLanguages', '/languages', []],
    ['getBooks', '/books', []],
    ['getBibles', '/bibles', []],
  ] as const)(
    '%s sends Authorization bearer and throws AuthError on 401',
    async (method, path, okBody) => {
      authToken.set('catalog-token');
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(okBody),
        headers: { get: () => null },
      });

      await FluentAPI[method]();

      expect(fetchMock).toHaveBeenCalledWith(
        `http://localhost:9999${path}`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer catalog-token',
          }),
        }),
      );

      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ message: 'User not authenticated' }),
      });

      await expect(FluentAPI[method]()).rejects.toMatchObject({
        name: 'AuthError',
        message: 'User not authenticated',
      });
    },
  );

  it.each([
    [
      'getLanguage',
      '/languages/3',
      { id: 3, langName: 'English', langCodeIso6393: 'eng' },
      3,
    ],
    [
      'getBook',
      '/books/41',
      { id: 41, code: 'MRK', eng_display_name: 'Mark' },
      41,
    ],
    [
      'getBible',
      '/bibles/10',
      { id: 10, languageId: 3, name: 'Source', abbreviation: 'SRC' },
      10,
    ],
  ] as const)(
    '%s by-id sends Authorization bearer and throws AuthError on 401',
    async (method, path, okBody, id) => {
      authToken.set('catalog-token');
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(okBody),
        headers: { get: () => null },
      });

      await (FluentAPI[method] as (rowId: number) => Promise<unknown>)(id);

      expect(fetchMock).toHaveBeenCalledWith(
        `http://localhost:9999${path}`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer catalog-token',
          }),
        }),
      );

      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ message: 'User not authenticated' }),
      });

      await expect(
        (FluentAPI[method] as (rowId: number) => Promise<unknown>)(id),
      ).rejects.toMatchObject({
        name: 'AuthError',
        message: 'User not authenticated',
      });
    },
  );

  it('getPericopeSets sends Authorization bearer', async () => {
    authToken.set('catalog-token');
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] }),
      headers: { get: () => null },
    });

    await FluentAPI.getPericopeSets();

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:9999/pericope-sets',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer catalog-token',
        }),
      }),
    );
  });

  it('catalog methods prefer an explicit bearer over the global token', async () => {
    authToken.set('global-token');
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([]),
      headers: { get: () => null },
    });

    await FluentAPI.getLanguages(undefined, 'explicit-token');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:9999/languages',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer explicit-token',
        }),
      }),
    );
  });

  it('by-id catalog methods prefer an explicit bearer over the global token', async () => {
    authToken.set('global-token');
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 3,
          langName: 'English',
          langCodeIso6393: 'eng',
        }),
      headers: { get: () => null },
    });

    await FluentAPI.getLanguage(3, 'explicit-token');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:9999/languages/3',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer explicit-token',
        }),
      }),
    );
  });
});
