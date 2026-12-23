import { describe, expect, it, vi } from 'vitest';

import { buildMobileBffApp } from '../src/app.js';
import { MemorySessionStore } from '../src/auth/session-store.js';
import { parseBffEnv } from '../src/config/env.js';

function testEnv() {
  return parseBffEnv({
    NODE_ENV: 'test',
    KSM_BASE_URL: 'http://ksm.internal:8080',
    KSM_CLIENT_ID: 'mobile-client-id',
    KSM_API_KEY: 'super-secret-ksm-api-key',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
    LOG_LEVEL: 'silent',
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('mobile-bff server contract tests', () => {
  it('serves health and ready endpoints without authentication', async () => {
    const app = buildMobileBffApp({
      env: testEnv(),
      store: new MemorySessionStore(),
      enableLogger: false,
    });

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true, data: { status: 'up', service: 'mobile-bff' } });

    const ready = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().data.redis).toBe(true);
    await app.close();
  });

  it('completes login + MFA flow, issues compact Bearer tokens and injects KSM headers only server-side', async () => {
    const ksmCalls: Array<{ url: string; headers: HeadersInit | undefined; body?: string }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      ksmCalls.push({ url, headers: init?.headers, body: init?.body as string | undefined });

      if (url.endsWith('/api/auth/discover-contexts')) {
        return jsonResponse({
          data: {
            selectionToken: 'sel-tok-1',
            expiresInSeconds: 300,
            contexts: [
              {
                contextId: 'ctx-1',
                tenantId: 'tenant-1',
                userId: 'user-1',
                actorId: 'actor-1',
                organizations: [{ organizationId: 'org-1', tenantId: 'tenant-1', organizationName: 'Sotracam SA' }],
              },
            ],
          },
        });
      }
      if (url.endsWith('/api/auth/select-context')) {
        return jsonResponse({
          data: { nextStep: 'CONFIRM_MFA', mfaToken: 'ksm-mfa-tok', channel: 'EMAIL', expiresInSeconds: 300 },
        });
      }
      if (url.endsWith('/api/auth/login/mfa/confirm')) {
        return jsonResponse({
          data: {
            id: 'user-1',
            tenantId: 'tenant-1',
            actorId: 'actor-1',
            username: 'hr.admin',
            email: 'c.ngobassa@sotracam.cm',
            accessToken: 'header.' + Buffer.from(JSON.stringify({ tid: 'tenant-1', oid: 'org-1' })).toString('base64url') + '.sig',
            refreshToken: 'ksm-rt-1',
            expiresInSeconds: 900,
            authorities: ['hrm:employee:create#ORGANIZATION:org-1', 'hrm:employee:read#ORGANIZATION:org-1'],
            roleCodes: ['HR_ADMIN#ORGANIZATION:org-1'],
          },
        });
      }
      if (url.endsWith('/api/auth/logout')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ data: [] });
    });

    const app = buildMobileBffApp({
      env: testEnv(),
      store: new MemorySessionStore(),
      fetchImpl: fetchMock,
      enableLogger: false,
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'c.ngobassa@sotracam.cm', password: 'Secret!' },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.json().data.step).toBe('mfa');

    const challengeId = loginRes.json().data.challengeId;
    const mfaRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login/mfa',
      payload: { challengeId, code: '123456' },
    });
    expect(mfaRes.statusCode).toBe(200);
    const body = mfaRes.json().data;
    expect(body.step).toBe('authenticated');
    expect(body.accessToken.length).toBeLessThan(2048);
    expect(body.refreshToken.length).toBeLessThan(2048);
    expect(JSON.stringify(body)).not.toContain('super-secret-ksm-api-key');
    expect(JSON.stringify(body)).not.toContain('ksm-rt-1');

    // Verify KSM headers carried server secrets
    const firstHeaders = ksmCalls[0]?.headers as Record<string, string>;
    expect(firstHeaders['X-Client-Id']).toBe('mobile-client-id');
    expect(firstHeaders['X-Api-Key']).toBe('super-secret-ksm-api-key');

    // Logout revokes upstream and clears local Bearer token
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(logoutRes.statusCode).toBe(200);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);
    await app.close();
  });

  it('coalesces concurrent KSM refresh under lock on near-expiry token', async () => {
    const store = new MemorySessionStore();
    const { tokens } = await store.createSession({
      ksmAccessToken: 'old-ksm-at',
      ksmRefreshToken: 'old-ksm-rt',
      ksmExpiresAt: Math.floor(Date.now() / 1000) + 10, // expires in 10s (< 120s buffer)
      user: {
        userId: 'u-1',
        actorId: 'a-1',
        tenantId: 't-1',
        email: 'emp@sotracam.cm',
        fullName: 'Sandrine',
        permissions: ['hrm:payroll:read#ORGANIZATION:org-1'],
        roles: ['EMPLOYEE'],
      },
      workspace: { tenantId: 't-1', organizationId: 'org-1' },
      forcePasswordChange: false,
    });

    let refreshCount = 0;
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/refresh')) {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse({ data: { accessToken: 'new-ksm-at', refreshToken: 'new-ksm-rt', expiresInSeconds: 900 } });
      }
      return jsonResponse({ data: [] });
    });

    const app = buildMobileBffApp({
      env: testEnv(),
      store,
      fetchImpl: fetchMock,
      enableLogger: false,
    });

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'GET', url: '/api/payroll/runs', headers: { authorization: `Bearer ${tokens.accessToken}` } }),
      app.inject({ method: 'GET', url: '/api/payroll/runs', headers: { authorization: `Bearer ${tokens.accessToken}` } }),
    ]);

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(refreshCount).toBe(1);
    await app.close();
  });


  it('reports an unreachable backend instead of an internal error', async () => {
    const app = buildMobileBffApp({
      env: testEnv(),
      store: new MemorySessionStore(),
      enableLogger: false,
      fetchImpl: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'user@example.test', password: 'x' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().errorCode).toBe('UPSTREAM_UNREACHABLE');
    await app.close();
  });

  it.each([
    ['name@yowyob.com', ['name@yowyob.com', 'name']],
    ['name@example.test', ['name@example.test']],
  ])('retries only a yowyob identity with the username (%s)', async (email, expected) => {
    const tried: string[] = [];
    const app = buildMobileBffApp({
      env: testEnv(),
      store: new MemorySessionStore(),
      enableLogger: false,
      fetchImpl: vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
        tried.push((JSON.parse(init.body) as { principal: string }).principal);
        return new Response(JSON.stringify({ success: false, errorCode: 'AUTH_INVALID_CREDENTIALS' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }),
    });
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'x' } });
    expect(res.statusCode).toBe(401);
    expect(tried).toEqual(expected);
    await app.close();
  });
});
