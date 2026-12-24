import type { FastifyInstance } from 'fastify';

import {
  authenticateRequest,
  hasSessionPermission,
  requirePermission,
  type BffDeps,
} from '../auth/guards.js';
import type { StoredMobileSession } from '../auth/session-store.js';
import { buildDashboard } from '../lib/dashboard.js';
import { apiFail, apiOk } from '../lib/errors.js';

type Params = Record<string, string>;
type Query = Record<string, string>;

export interface PayrollRoute {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  /** Missing means any authenticated user (own account only). */
  permission?: 'hrm:payroll:read' | 'hrm:payroll:run' | 'hrm:payroll:validate' | 'accounting:post';
  upstream: (input: { params: Params; query: Query; organizationId: string }) => string;
  upstreamMethod?: 'PUT';
  /** Body sent upstream when the client has none to give. */
  upstreamBody?: unknown;
  /** Set the caller's organization in the body: the client never chooses it. */
  orgBody?: boolean;
  /** Read HRM employees instead when the caller may (same rule as the web application). */
  fromHrm?: boolean;
}

const BASE = '/api/v1/payroll';
const id = (value: string | undefined) => encodeURIComponent(value ?? '');
const search = (values: Query) => {
  const text = new URLSearchParams(values).toString();
  return text ? `?${text}` : '';
};
const currentPeriod = () => new Date().toISOString().slice(0, 7);

const list = (path: string, upstream: PayrollRoute['upstream']): PayrollRoute => ({
  method: 'GET',
  path,
  permission: 'hrm:payroll:read',
  upstream,
});
/** Organization scoped listing. */
const orgList = (path: string, resource: string): PayrollRoute =>
  list(path, ({ query, organizationId }) => `${BASE}/${resource}${search({ ...query, organizationId })}`);
const create = (path: string, resource: string, orgBody = false): PayrollRoute => ({
  method: 'POST',
  path,
  permission: 'hrm:payroll:run',
  orgBody,
  upstream: () => `${BASE}/${resource}`,
});
const transition = (
  path: string,
  upstream: (params: Params) => string,
  permission: PayrollRoute['permission'] = 'hrm:payroll:run',
): PayrollRoute => ({
  method: 'POST',
  upstreamMethod: 'PUT',
  path,
  permission,
  upstream: ({ params }) => `${BASE}/${upstream(params)}`,
});

const remove = (path: string, resource: (params: Params) => string): PayrollRoute => ({
  method: 'DELETE',
  path,
  permission: 'hrm:payroll:run',
  upstream: ({ params }) => `${BASE}/${resource(params)}`,
});

export const PAYROLL_ROUTES: readonly PayrollRoute[] = [
  // Employees
  orgList('/api/payroll/employees', 'employees'),
  create('/api/payroll/employees', 'employees', true),
  {
    method: 'POST',
    path: '/api/payroll/employees/import',
    permission: 'hrm:payroll:run',
    upstream: ({ organizationId }) => `${BASE}/employees/import${search({ organizationId })}`,
  },
  list('/api/payroll/employees/template', () => `${BASE}/employees/template`),
  orgList('/api/payroll/data-source', 'employees/data-source'),
  /** Who is who: HRM organizations keep their people in HRM, standalone ones in payroll. */
  {
    method: 'GET',
    path: '/api/payroll/roster',
    permission: 'hrm:payroll:read',
    upstream: ({ organizationId }) => `${BASE}/employees${search({ organizationId })}`,
    fromHrm: true,
  },
  list('/api/organization/services', ({ organizationId }) =>
    `/api/organizations/${id(organizationId)}/services`,
  ),
  // Employer block of the payslip, and the agencies offered when a run is launched
  list('/api/payroll/organization', ({ organizationId }) => `/api/organizations/${id(organizationId)}`),
  list('/api/agencies', ({ organizationId }) => `/api/organizations/${id(organizationId)}/agencies`),
  // Monthly variables
  list('/api/payroll/variables', ({ query, organizationId }) =>
    `${BASE}/variables${search({ period: currentPeriod(), ...query, organizationId })}`,
  ),
  create('/api/payroll/variables', 'variables', true),
  // Runs
  orgList('/api/payroll/runs', 'runs'),
  create('/api/payroll/runs', 'runs'),
  list('/api/payroll/runs/:id', ({ params }) => `${BASE}/runs/${id(params.id)}`),
  list('/api/payroll/runs/:id/entries', ({ params }) => `${BASE}/runs/${id(params.id)}/entries`),
  list('/api/payroll/entries/:id', ({ params }) => `${BASE}/entries/${id(params.id)}/payslip`),
  // Same rights as the web application: the accountant approves, pays and closes.
  ...['validate', 'reject', 'approve', 'initiate-payment', 'mark-paid', 'close'].map((action) =>
    transition(
      `/api/payroll/runs/:id/${action}`,
      (p) => `runs/${id(p.id)}/${action}`,
      action === 'validate' || action === 'reject' ? 'hrm:payroll:validate' : 'accounting:post',
    ),
  ),
  // Cancel or deactivate
  ...['pay-elements', 'tax-brackets', 'lookup-tables', 'retroactive', 'garnishments'].map((resource) =>
    remove(`/api/payroll/${resource}/:id`, (p) => `${resource}/${id(p.id)}`),
  ),
  {
    method: 'DELETE',
    path: '/api/payroll/employees/:id',
    permission: 'hrm:payroll:run',
    upstreamMethod: 'PUT',
    upstreamBody: { departureDate: null },
    upstream: ({ params }) => `${BASE}/employees/${id(params.id)}/deactivate`,
  },
  list('/api/payroll/documents/:id/verify', ({ params }) => `${BASE}/documents/${id(params.id)}/verify`),
  // Configuration
  ...['pay-elements', 'tax-brackets', 'lookup-tables'].flatMap((resource): PayrollRoute[] => [
    list(`/api/payroll/${resource}`, ({ query }) =>
      `${BASE}/${resource}${search({ countryCode: 'CM', ...query })}`,
    ),
    create(`/api/payroll/${resource}`, resource),
    transition(`/api/payroll/${resource}/:id/activate`, (p) => `${resource}/${id(p.id)}/activate`),
  ]),
  // Back pay, final settlements, garnishments
  orgList('/api/payroll/retroactive', 'retroactive'),
  create('/api/payroll/retroactive', 'retroactive'),
  transition('/api/payroll/retroactive/:id/apply', (p) => `retroactive/${id(p.id)}/apply`),
  orgList('/api/payroll/final-settlements', 'final-settlements'),
  create('/api/payroll/final-settlements', 'final-settlements'),
  transition('/api/payroll/final-settlements/:id/pay', (p) => `final-settlements/${id(p.id)}/pay`),
  orgList('/api/payroll/garnishments', 'garnishments'),
  create('/api/payroll/garnishments', 'garnishments', true),
  transition('/api/payroll/garnishments/:id/suspend', (p) => `garnishments/${id(p.id)}/suspend`),
  transition('/api/payroll/garnishments/:id/resume', (p) => `garnishments/${id(p.id)}/resume`),
  // Declarations and documents
  list('/api/payroll/declarations', ({ query }) => `${BASE}/declarations${search(query)}`),
  list('/api/payroll/documents', ({ query }) => `${BASE}/documents${search(query)}`),
  ...['payslip', 'final-settlement', 'work-certificate'].map(
    (kind): PayrollRoute => ({
      method: 'POST',
      path: `/api/payroll/documents/${kind}`,
      permission: 'hrm:payroll:run',
      upstream: ({ query }) => `${BASE}/documents/${kind}${search(query)}`,
    }),
  ),
  // Own account
  {
    method: 'POST',
    path: '/api/payroll/account/password',
    upstream: () => '/api/auth/change-password',
  },
];

export function registerPayrollRoutes(app: FastifyInstance, deps: BffDeps) {
  // The statutory CSV comes from the backend as text: hand it over for the app to share.
  app.get('/api/payroll/declarations/csv', async (request, reply) => {
    const session = await requirePermission(request, reply, deps, 'hrm:payroll:read');
    if (!session) return;
    const { type = '', runId = '' } = request.query as Query;
    const upstream = await deps.ksm.call<Response>(
      `${BASE}/declarations/csv${search({ type, runId })}`,
      { method: 'GET', raw: true },
      session,
    );
    if (!upstream.ok) {
      return reply.status(upstream.status).send(apiFail(upstream.status, 'CSV_FAILED', 'Export impossible.'));
    }
    return reply.status(200).send(apiOk({ csv: await upstream.text() }));
  });

  app.get('/api/payroll/dashboard', async (request, reply) => {
    const session = await requirePermission(request, reply, deps, 'hrm:payroll:read');
    if (!session) return;
    const organizationId = session.workspace?.organizationId;
    if (!organizationId) {
      return reply.status(400).send(apiFail(400, 'NO_ORGANIZATION', 'Aucune organisation dans la session.'));
    }
    const org = search({ organizationId });
    const country = search({ countryCode: 'CM' });
    const canRun = hasSessionPermission(session, 'hrm:payroll:run');
    // A source the account cannot read counts as empty, as on the web.
    const read = (path: string) =>
      deps.ksm
        .call<Record<string, unknown>[]>(path, { method: 'GET' }, session)
        .then((data) => (Array.isArray(data) ? data : []))
        .catch(() => []);
    const [runs, employees, garnishments, settlements, retro, payElements, taxScales, lookupTables] =
      await Promise.all([
        read(`${BASE}/runs${org}`),
        read(`/api/v1/hrm/employees${org}`),
        read(`${BASE}/garnishments${org}`),
        read(`${BASE}/final-settlements${org}`),
        read(`${BASE}/retroactive${org}`),
        canRun ? read(`${BASE}/pay-elements${country}`) : [],
        canRun ? read(`${BASE}/tax-brackets${country}`) : [],
        canRun ? read(`${BASE}/lookup-tables${country}`) : [],
      ]);
    return reply.status(200).send(
      apiOk(
        buildDashboard({ runs, employees, garnishments, settlements, retro, payElements, taxScales, lookupTables }),
      ),
    );
  });

  for (const route of PAYROLL_ROUTES) {
    app.route({
      method: route.method,
      url: route.path,
      handler: async (request, reply) => {
        const session: StoredMobileSession | null = route.permission
          ? await requirePermission(request, reply, deps, route.permission)
          : await authenticateRequest(request, reply, deps);
        if (!session) return;

        const organizationId = session.workspace?.organizationId;
        if (!organizationId) {
          return reply
            .status(400)
            .send(apiFail(400, 'NO_ORGANIZATION', 'Aucune organisation dans la session.'));
        }

        if (route.fromHrm && hasSessionPermission(session, 'hrm:employee:read')) {
          const people = await deps.ksm.call<Record<string, unknown>[]>(
            `/api/v1/hrm/employees${search({ organizationId })}`,
            { method: 'GET' },
            session,
          );
          return reply.status(200).send(
            apiOk(
              people.map((p) => ({
                ...p,
                displayName: p.actorDisplayName ?? p.matricule,
                active: p.status !== 'TERMINATED',
              })),
            ),
          );
        }

        const path = route.upstream({
          params: (request.params ?? {}) as Params,
          query: (request.query ?? {}) as Query,
          organizationId,
        });
        const method = route.upstreamMethod ?? route.method;
        const body = route.orgBody
          ? { ...(request.body as object), organizationId }
          : request.body;

        const call = deps.ksm.call(
          path,
          {
            method,
            body: method === 'GET' || method === 'DELETE' ? undefined : (route.upstreamBody ?? body),
            idempotencyKey: request.headers['idempotency-key'] as string | undefined,
          },
          session,
        );
        let data: unknown;
        try {
          data = await call;
        } catch (error) {
          // A wrong current password is not an expired session: a 401 would sign the app out.
          if ((error as { errorCode?: string }).errorCode === 'AUTH_INVALID_CREDENTIALS') {
            return reply
              .status(400)
              .send(apiFail(400, 'AUTH_INVALID_CREDENTIALS', 'Mot de passe actuel incorrect.'));
          }
          throw error;
        }
        return reply.status(200).send(apiOk(data));
      },
    });
  }
}

