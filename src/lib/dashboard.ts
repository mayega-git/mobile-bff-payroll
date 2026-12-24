/** Payroll dashboard figures, computed as the web application does (api/hrm/payroll/dashboard). */
type Item = Record<string, unknown>;

export interface DashboardSources {
  runs: Item[];
  employees: Item[];
  garnishments: Item[];
  settlements: Item[];
  retro: Item[];
  payElements: Item[];
  taxScales: Item[];
  lookupTables: Item[];
}

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const period = (run: Item) => String(run.periode ?? '');
const sum = (items: Item[], value: (item: Item) => number) => items.reduce((total, item) => total + value(item), 0);
const employerCost = (run: Item) => num(run.totalGross) + num(run.totalEmployerCharges);
const delta = (now: number, before: number) => (before ? ((now - before) / before) * 100 : null);

export function buildDashboard(sources: DashboardSources, now: Date = new Date()) {
  const { runs, employees, garnishments, settlements, retro, payElements, taxScales, lookupTables } = sources;
  const sorted = [...runs].sort((a, b) => period(b).localeCompare(period(a)));
  const current = sorted[0] ?? null;
  const previous = current ? (sorted.find((r) => period(r) < period(current)) ?? null) : null;
  const inStatus = (items: Item[], ...statuses: string[]) => items.filter((i) => statuses.includes(String(i.status)));
  const ytdRuns = runs.filter((r) => period(r).startsWith(String(now.getFullYear())));
  const activeGarnishments = inStatus(garnishments, 'ACTIVE');
  const pendingRetro = inStatus(retro, 'PENDING');
  const toSettle = inStatus(settlements, 'CALCULATED');
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

  return {
    currency: String(current?.currency ?? 'XAF'),
    runsTotal: runs.length,
    hasCurrentMonthRun: runs.some((r) => period(r) === month),
    workforce: { active: inStatus(employees, 'ACTIVE').length, paidCurrent: num(current?.nbEmployes) },
    current: current ? { id: String(current.id), periode: period(current), status: String(current.status) } : null,
    kpis: current
      ? {
          headcount: num(current.nbEmployes),
          gross: num(current.totalGross),
          net: num(current.totalNet),
          deductions: num(current.totalEmployeeDeductions),
          incomeTax: num(current.totalIncomeTax),
          employerCharges: num(current.totalEmployerCharges),
          cost: employerCost(current),
        }
      : null,
    deltas:
      current && previous
        ? {
            gross: delta(num(current.totalGross), num(previous.totalGross)),
            net: delta(num(current.totalNet), num(previous.totalNet)),
            cost: delta(employerCost(current), employerCost(previous)),
          }
        : { gross: null, net: null, cost: null },
    evolution: sorted
      .slice(0, 12)
      .reverse()
      .map((r) => ({
        periode: period(r),
        gross: num(r.totalGross),
        net: num(r.totalNet),
        employerCharges: num(r.totalEmployerCharges),
        cost: employerCost(r),
      })),
    pipeline: {
      toValidate: inStatus(runs, 'CALCULATED', 'REVIEW').length,
      toApprove: inStatus(runs, 'VALIDATED').length,
      toPay: inStatus(runs, 'APPROVED').length,
    },
    retro: { pending: pendingRetro.length, netDelta: sum(pendingRetro, (r) => num(r.deltaNet)) },
    settlements: { calculated: toSettle.length, toPay: sum(toSettle, (s) => num(s.netSettlement)) },
    garnish: { active: activeGarnishments.length, monthly: sum(activeGarnishments, (g) => num(g.monthlyAmount)) },
    config: {
      payElementsActive: payElements.filter((e) => e.active === true).length,
      payElementsTotal: payElements.length,
      taxScalesActive: taxScales.filter((t) => t.active === true).length,
      lookupActive: lookupTables.filter((t) => t.active === true).length,
    },
    ytd: {
      runs: ytdRuns.length,
      gross: sum(ytdRuns, (r) => num(r.totalGross)),
      employerCharges: sum(ytdRuns, (r) => num(r.totalEmployerCharges)),
    },
    recentRuns: sorted.slice(0, 6).map((r) => ({
      id: String(r.id),
      periode: period(r),
      status: String(r.status),
      headcount: num(r.nbEmployes),
      gross: num(r.totalGross),
      net: num(r.totalNet),
      cost: employerCost(r),
    })),
  };
}
