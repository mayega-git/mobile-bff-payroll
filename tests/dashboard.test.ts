import { describe, expect, it } from 'vitest';

import { buildDashboard } from '../src/lib/dashboard.js';

const run = (id: string, periode: string, status: string, gross: number) => ({
  id, periode, status, nbEmployes: 2, totalGross: gross, totalNet: gross - 100, totalEmployerCharges: 50,
});

describe('payroll dashboard', () => {
  it('takes the latest period, compares with the previous one and counts the work to do', () => {
    const data = buildDashboard(
      {
        runs: [run('a', '2026-10', 'CLOSED', 1000), run('b', '2026-11', 'CALCULATED', 1100)],
        employees: [{ status: 'ACTIVE' }, { status: 'TERMINATED' }],
        garnishments: [{ status: 'ACTIVE', monthlyAmount: 30 }],
        settlements: [],
        retro: [{ status: 'PENDING', deltaNet: 40 }],
        payElements: [{ active: true }, { active: false }],
        taxScales: [],
        lookupTables: [],
      },
      new Date('2026-12-01'),
    );
    expect(data.current).toEqual({ id: 'b', periode: '2026-11', status: 'CALCULATED' });
    expect(data.kpis?.cost).toBe(1150);
    expect(data.deltas.gross).toBe(10);
    expect(data.pipeline).toEqual({ toValidate: 1, toApprove: 0, toPay: 0 });
    expect(data.ytd).toEqual({ runs: 2, gross: 2100, employerCharges: 100 });
    expect(data.workforce).toEqual({ active: 1, paidCurrent: 2 });
    expect(data.garnish).toEqual({ active: 1, monthly: 30 });
    expect(data.config.payElementsActive).toBe(1);
    expect(data.hasCurrentMonthRun).toBe(false);
  });
});
