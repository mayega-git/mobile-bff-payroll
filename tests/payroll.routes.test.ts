import { describe, expect, it } from 'vitest';

import { PAYROLL_ROUTES } from '../src/routes/payroll.routes.js';

const find = (method: string, path: string) =>
  PAYROLL_ROUTES.find((r) => r.method === method && r.path === path)!;
const input = { params: { id: 'a/b' }, query: {}, organizationId: 'org-1' };

describe('payroll routes', () => {
  it('declares each method and path once', () => {
    const keys = PAYROLL_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('protects every route except the own password change', () => {
    expect(PAYROLL_ROUTES.filter((r) => !r.permission).map((r) => r.path)).toEqual([
      '/api/payroll/account/password',
    ]);
  });

  it('forces the session organization on listings', () => {
    const route = find('GET', '/api/payroll/runs');
    expect(route.upstream({ ...input, query: { organizationId: 'other' } })).toBe(
      '/api/v1/payroll/runs?organizationId=org-1',
    );
  });

  it('encodes identifiers and uses PUT for run transitions', () => {
    const route = find('POST', '/api/payroll/runs/:id/validate');
    expect(route.upstreamMethod).toBe('PUT');
    expect(route.permission).toBe('hrm:payroll:validate');
    expect(route.upstream(input)).toBe('/api/v1/payroll/runs/a%2Fb/validate');
  });

  it('reads the employer and the agencies of the session organization only', () => {
    expect(find('GET', '/api/payroll/organization').upstream({ ...input, query: { organizationId: 'other' } })).toBe(
      '/api/organizations/org-1',
    );
    expect(find('GET', '/api/agencies').upstream(input)).toBe('/api/organizations/org-1/agencies');
  });
});
