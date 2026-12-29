import { z } from 'zod';
import { EmployeeLifecycleStatus, LeaveKind, LeaveLedgerKind, LeaveRequestStatus, Prisma, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { ForbiddenError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { CROSS_REGION_ROLES } from '../../../config/permissions';
import { employeeWhereForScope, inDepartment, resolveHrScope } from '../_shared/scope';
import { isoDate, todayInHrTimezone } from '../_shared/time';
import { LIVE_STATUSES, PENDING_STATUSES } from './calc';
import { claimInclude, serializeClaim } from './compoff';
import { availableFor, balancesFor, canManageLeave, holidaysBetween, num } from './data';
import { dateOnly, loadLeaveEmployee, requestInclude, serializeRequest, withPeople } from './requests';
import { ledgerRows } from './admin';

const isCross = (actor: AuthUser) => CROSS_REGION_ROLES.includes(actor.role);
const regionWhere = (actor: AuthUser): Prisma.EmployeeWhereInput => (isCross(actor) ? {} : { user: { regionId: actor.regionId } });

export const yearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).default(() => todayInHrTimezone().getUTCFullYear()) });
const pageFields = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
};
export const inboxQuery = z.object({
  status: z.enum(['PENDING', 'ALL']).default('PENDING'),
  ...pageFields,
  // Comp-off claims page separately (their own tab).
  coPage: z.coerce.number().int().min(1).default(1),
});
export type InboxQuery = z.infer<typeof inboxQuery>;
export const calendarQuery = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).default(() => isoDate(todayInHrTimezone()).slice(0, 7)),
  departmentId: z.string().optional(),
  q: z.string().trim().max(100).optional(),
  onLeaveOnly: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});
export type CalendarQuery = z.infer<typeof calendarQuery>;
export const listQuery = z.object({
  status: z.nativeEnum(LeaveRequestStatus).optional(),
  leaveTypeId: z.string().optional(),
  userId: z.string().optional(),
  departmentId: z.string().optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  // Kept so the route can see it: the validator replaces req.query with the parsed object.
  format: z.enum(['csv']).optional(),
});
export const reportQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100).default(() => todayInHrTimezone().getUTCFullYear()),
  departmentId: z.string().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  format: z.enum(['csv']).optional(),
});

// ── Mine ────────────────────────────────────────────────────────────────────

export async function myBalances(actor: AuthUser, year: number) {
  const employee = await loadLeaveEmployee(actor.id);
  return balancesFor(prisma, employee.id, year);
}

export async function myLedger(actor: AuthUser, year: number) {
  const employee = await loadLeaveEmployee(actor.id);
  return ledgerRows(employee.id, year);
}

// ── Approvals inbox ─────────────────────────────────────────────────────────

// Teammates (same manager) with leave overlapping the dates — helps the
// approver see who else is away.
async function overlapsFor(rows: { id: string; employeeId: string; fromDate: Date; toDate: Date; reportingToId: string | null }[]) {
  const out = new Map<string, { name: string; dateLabel: string; leaveType: string }[]>();
  for (const row of rows) {
    if (!row.reportingToId) {
      out.set(row.id, []);
      continue;
    }
    const others = await prisma.leaveRequest.findMany({
      where: {
        id: { not: row.id },
        employeeId: { not: row.employeeId },
        status: { in: LIVE_STATUSES },
        fromDate: { lte: row.toDate },
        toDate: { gte: row.fromDate },
        employee: { user: { reportingToId: row.reportingToId } },
        leaveType: { kind: { not: 'ATTENDANCE' } },
      },
      select: { fromDate: true, toDate: true, employee: { select: { user: { select: { name: true } } } }, leaveType: { select: { name: true } } },
      take: 10,
    });
    out.set(
      row.id,
      others.map((o) => ({
        name: o.employee.user.name,
        leaveType: o.leaveType.name,
        dateLabel: o.fromDate.getTime() === o.toDate.getTime() ? isoDate(o.fromDate) : `${isoDate(o.fromDate)} – ${isoDate(o.toDate)}`,
      })),
    );
  }
  return out;
}

const totalPages = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize));

export async function inbox(actor: AuthUser, query: InboxQuery) {
  const isHr = await canManageLeave(actor);
  const pendingOnly = query.status === 'PENDING';
  // Requests where you are the manager, plus (for HR) everyone in your branch.
  const scopeFor = (pending: boolean) => ({
    employee: { userId: { not: actor.id } },
    OR: [
      { managerApproverId: actor.id, ...(pending ? { status: LeaveRequestStatus.PENDING_MANAGER } : {}) },
      // Alternate reporting manager: only requests that went to a manager.
      { managerApproverId: { not: null }, employee: { alternateManagerId: actor.id }, ...(pending ? { status: LeaveRequestStatus.PENDING_MANAGER } : {}) },
      ...(isHr ? [{ employee: regionWhere(actor), ...(pending ? { status: { in: PENDING_STATUSES } } : {}) }] : []),
    ],
  });
  const where: Prisma.LeaveRequestWhereInput = scopeFor(pendingOnly);
  const claimWhere: Prisma.CompOffClaimWhereInput = scopeFor(pendingOnly);
  const order = { createdAt: pendingOnly ? ('asc' as const) : ('desc' as const) };

  const [rows, leavesTotal, leavesPending, claims, compOffsTotal, compOffsPending] = await Promise.all([
    prisma.leaveRequest.findMany({ where, include: requestInclude, orderBy: [order], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.leaveRequest.count({ where }),
    pendingOnly ? Promise.resolve(-1) : prisma.leaveRequest.count({ where: scopeFor(true) }),
    prisma.compOffClaim.findMany({ where: claimWhere, include: claimInclude, orderBy: order, skip: (query.coPage - 1) * query.pageSize, take: query.pageSize }),
    prisma.compOffClaim.count({ where: claimWhere }),
    pendingOnly ? Promise.resolve(-1) : prisma.compOffClaim.count({ where: scopeFor(true) }),
  ]);

  // Balances and teammate overlap only for the rows on this page.
  const overlaps = await overlapsFor(rows.map((r) => ({ id: r.id, employeeId: r.employeeId, fromDate: r.fromDate, toDate: r.toDate, reportingToId: r.employee.user.reportingToId })));
  const named = await withPeople(rows);
  const canActOn = (r: { status: LeaveRequestStatus; managerApproverId: string | null; employee: { alternateManagerId?: string | null; user: { regionId: string } } }) =>
    (r.status === LeaveRequestStatus.PENDING_MANAGER &&
      (r.managerApproverId === actor.id || (!!r.managerApproverId && r.employee.alternateManagerId === actor.id) || isHr)) ||
    (r.status === LeaveRequestStatus.PENDING_HR && isHr && (isCross(actor) || r.employee.user.regionId === actor.regionId));
  const leaves = await Promise.all(
    named.map(async (r) => {
      const balance = PENDING_STATUSES.includes(r.status) ? await availableFor(prisma, r.employeeId, r.leaveTypeId, r.fromDate.getUTCFullYear()) : null;
      return {
        ...serializeRequest(r),
        canAct: canActOn(r),
        balance: balance && balance.tracksBalance ? { available: balance.available, balance: balance.balance } : null,
        teamOverlap: overlaps.get(r.id) ?? [],
      };
    }),
  );
  const compOffs = claims.map((c) => ({ ...serializeClaim(c), canAct: canActOn(c) }));
  return {
    leaves,
    compOffs,
    // Waiting for action (badge counts), independent of the page shown.
    counts: { leaves: pendingOnly ? leavesTotal : leavesPending, compOffs: pendingOnly ? compOffsTotal : compOffsPending },
    pagination: {
      leaves: { page: query.page, pageSize: query.pageSize, total: leavesTotal, totalPages: totalPages(leavesTotal, query.pageSize) },
      compOffs: { page: query.coPage, pageSize: query.pageSize, total: compOffsTotal, totalPages: totalPages(compOffsTotal, query.pageSize) },
    },
  };
}

// ── Team calendar ───────────────────────────────────────────────────────────

const MASKED_TYPE = { id: 'masked', code: 'LEAVE', name: 'On leave', color: '#94A3B8' };

// People in your HR scope with full detail, plus your teammates and manager
// shown as "On leave" (approved only) so everyone knows who is away. Paged:
// a light pass decides who is in the list (and the month's totals), then only
// the page's people get details, leave and shifts — a fixed handful of queries.
export async function teamCalendar(actor: AuthUser, query: Partial<CalendarQuery> & { month: string }) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 25;
  const [y, m] = query.month.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 0));
  const scope = await resolveHrScope(actor);
  const me = await prisma.user.findUnique({ where: { id: actor.id }, select: { reportingToId: true } });
  const filters: Prisma.EmployeeWhereInput[] = [
    { lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED }, user: { status: UserStatus.ACTIVE } },
    ...(query.departmentId ? [inDepartment(query.departmentId)] : []),
    ...(query.q ? [{ user: { name: { contains: query.q, mode: 'insensitive' as const } } }] : []),
  ];
  const light = { id: true, userId: true, user: { select: { name: true } } } as const;
  const [scoped, peers] = await Promise.all([
    prisma.employee.findMany({ where: { AND: [employeeWhereForScope(scope), ...filters] }, select: light }),
    me?.reportingToId
      ? prisma.employee.findMany({ where: { AND: [...filters, { OR: [{ user: { reportingToId: me.reportingToId } }, { userId: me.reportingToId }] }] }, select: light })
      : Promise.resolve([]),
  ]);
  const inScope = new Set(scoped.map((e) => e.id));
  // You first, then everyone by name.
  let everyone = [...scoped, ...peers.filter((p) => !inScope.has(p.id))].sort(
    (a, b) => Number(b.userId === actor.id) - Number(a.userId === actor.id) || a.user.name.localeCompare(b.user.name),
  );

  // The month's leave for the whole list (light) — totals and the "on leave only" filter.
  const monthLeave = await prisma.leaveRequest.findMany({
    where: { employeeId: { in: everyone.map((e) => e.id) }, status: { in: LIVE_STATUSES }, fromDate: { lte: to }, toDate: { gte: from } },
    select: { employeeId: true, status: true, dayBreakdown: true },
  });
  const visible = monthLeave.filter((r) => inScope.has(r.employeeId) || r.status === LeaveRequestStatus.APPROVED);
  const withLeave = new Set(visible.map((r) => r.employeeId));
  if (query.onLeaveOnly) everyone = everyone.filter((e) => withLeave.has(e.id));
  const approvedDays = visible
    .filter((r) => r.status === LeaveRequestStatus.APPROVED)
    .reduce((sum, r) => sum + (r.dayBreakdown as { date: string; weight: number }[]).filter((d) => d.date.startsWith(query.month)).reduce((x, d) => x + d.weight, 0), 0);

  const total = everyone.length;
  const pageIds = everyone.slice((page - 1) * pageSize, page * pageSize).map((e) => e.id);
  const [details, requests, assignments, orgDefault] = await Promise.all([
    prisma.employee.findMany({
      where: { id: { in: pageIds } },
      select: { id: true, userId: true, weeklyOffsOverride: true, department: { select: { id: true, name: true } }, designation: { select: { name: true } }, user: { select: { name: true, regionId: true, departmentMemberships: { where: query.departmentId ? { departmentId: query.departmentId } : undefined, select: { department: { select: { id: true, name: true } } }, take: 1, orderBy: { createdAt: 'asc' } } } } },
    }),
    prisma.leaveRequest.findMany({
      where: { employeeId: { in: pageIds }, status: { in: LIVE_STATUSES }, fromDate: { lte: to }, toDate: { gte: from } },
      include: { leaveType: { select: { id: true, code: true, name: true, color: true } } },
      orderBy: { fromDate: 'asc' },
    }),
    prisma.shiftAssignment.findMany({
      where: { employeeId: { in: pageIds }, effectiveFrom: { lte: to }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }], shift: { active: true } },
      select: { employeeId: true, effectiveFrom: true, shift: { select: { weeklyOffs: true } } },
      orderBy: { effectiveFrom: 'desc' },
    }),
    prisma.shift.findFirst({ where: { isOrgDefault: true, active: true }, select: { weeklyOffs: true } }),
  ]);
  const regionIds = [...new Set(details.map((d) => d.user.regionId))];
  const [regions, holidays] = await Promise.all([
    prisma.region.findMany({ where: { id: { in: regionIds } }, select: { id: true, defaultShift: { select: { weeklyOffs: true, active: true } } } }),
    prisma.holiday.findMany({
      where: { date: { gte: from, lte: to }, OR: [{ regionId: null }, { regionId: { in: regionIds.length ? regionIds : [actor.regionId] } }] },
      orderBy: { date: 'asc' },
    }),
  ]);
  // Weekly offs: the person's shift assignment, else their branch default, else the org default.
  const weeklyOffsOf = (employeeId: string, regionId: string) => {
    const own = details.find((d) => d.id === employeeId)?.weeklyOffsOverride;
    if (own && own.length > 0) return own;
    const assigned = assignments.find((a) => a.employeeId === employeeId);
    if (assigned) return assigned.shift.weeklyOffs;
    const region = regions.find((r) => r.id === regionId);
    return (region?.defaultShift?.active ? region.defaultShift.weeklyOffs : orgDefault?.weeklyOffs) ?? [];
  };
  const byId = new Map(details.map((d) => [d.id, d]));

  return {
    month: query.month,
    people: pageIds.flatMap((id) => {
      const p = byId.get(id);
      return p
        ? [{
            employeeId: p.id,
            userId: p.userId,
            name: p.user.name,
            designation: p.designation?.name ?? null,
            department: p.department ?? p.user.departmentMemberships[0]?.department ?? null,
            regionId: p.user.regionId,
            weeklyOffs: weeklyOffsOf(p.id, p.user.regionId),
            isSelf: p.userId === actor.id,
            limited: !inScope.has(p.id),
          }]
        : [];
    }),
    requests: requests
      .filter((r) => inScope.has(r.employeeId) || r.status === LeaveRequestStatus.APPROVED)
      .map((r) => ({
        id: r.id,
        employeeId: r.employeeId,
        fromDate: r.fromDate,
        toDate: r.toDate,
        fromSession: r.fromSession,
        toSession: r.toSession,
        status: r.status,
        days: num(r.days),
        dayBreakdown: r.dayBreakdown,
        leaveType: inScope.has(r.employeeId) ? r.leaveType : MASKED_TYPE,
      })),
    holidays: holidays.map((h) => ({ id: h.id, name: h.name, date: h.date, regionId: h.regionId })),
    stats: { people: total, onLeave: withLeave.size, approvedDays, holidays: holidays.length },
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// Who is away on a date (approved only), for dashboard widgets.
export async function whoIsOff(actor: AuthUser, date: Date) {
  const calendar = await teamCalendar(actor, { month: isoDate(date).slice(0, 7), onLeaveOnly: true, pageSize: 1000 });
  const key = isoDate(date);
  const byId = new Map(calendar.people.map((p) => [p.employeeId, p]));
  return calendar.requests
    .filter((r) => r.status === LeaveRequestStatus.APPROVED)
    .flatMap((r) => {
      const day = (r.dayBreakdown as { date: string; weight: number; session: string }[]).find((d) => d.date === key && d.weight > 0);
      const person = byId.get(r.employeeId);
      return day && person ? [{ person, leaveType: r.leaveType, session: day.session, requestId: r.id }] : [];
    });
}

// ── HR lists, reports, CSV ──────────────────────────────────────────────────

async function assertHr(actor: AuthUser) {
  if (!(await canManageLeave(actor))) throw new ForbiddenError('Only HR can view this');
}

function listWhere(actor: AuthUser, q: z.infer<typeof listQuery>): Prisma.LeaveRequestWhereInput {
  return {
    employee: { AND: [regionWhere(actor), q.departmentId ? inDepartment(q.departmentId) : {}, q.userId ? { userId: q.userId } : {}] },
    ...(q.status ? { status: q.status } : {}),
    ...(q.leaveTypeId ? { leaveTypeId: q.leaveTypeId } : {}),
    ...(q.from ? { toDate: { gte: q.from } } : {}),
    ...(q.to ? { fromDate: { lte: q.to } } : {}),
  };
}

export async function listRequests(actor: AuthUser, q: z.infer<typeof listQuery>) {
  await assertHr(actor);
  const where = listWhere(actor, q);
  const [rows, total] = await Promise.all([
    prisma.leaveRequest.findMany({ where, include: requestInclude, orderBy: { fromDate: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.leaveRequest.count({ where }),
  ]);
  return { items: (await withPeople(rows)).map(serializeRequest), total, page: q.page, pageSize: q.pageSize };
}

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');

export async function requestsCsv(actor: AuthUser, q: z.infer<typeof listQuery>) {
  await assertHr(actor);
  const rows = await prisma.leaveRequest.findMany({ where: listWhere(actor, q), include: requestInclude, orderBy: { fromDate: 'desc' }, take: 5000 });
  const named = await withPeople(rows);
  return toCsv(
    ['Employee', 'Email/ID', 'Department', 'Branch', 'Leave type', 'From', 'From session', 'To', 'To session', 'Days', 'Status', 'Reason', 'Manager', 'Manager decision', 'HR decision', 'Applied on'],
    named.map((r) => [
      r.employee.user.name,
      r.employee.userId,
      r.employee.department?.name ?? '',
      r.employee.user.region.name,
      r.leaveType.name,
      isoDate(r.fromDate),
      r.fromSession,
      isoDate(r.toDate),
      r.toSession,
      num(r.days),
      r.status,
      r.reason,
      r.managerApproverName ?? '',
      r.managerDecidedAt ? `${r.managerDecidedByName ?? ''} ${r.managerDecidedAt.toISOString()}` : '',
      r.hrDecidedAt ? `${r.hrDecidedByName ?? ''} ${r.hrDecidedAt.toISOString()}` : '',
      r.createdAt.toISOString(),
    ]),
  );
}

// Everyone's balances for a year (one row per employee, a column group per type).
// One page of everyone's balances (`all` for the CSV download).
// Active employees HR may manage balances for, with the report's filters.
function balanceEmployeeWhere(actor: AuthUser, q: { departmentId?: string; q?: string }): Prisma.EmployeeWhereInput {
  return {
    AND: [
      { lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED }, user: { status: UserStatus.ACTIVE, ...(isCross(actor) ? {} : { regionId: actor.regionId }) } },
      q.departmentId ? inDepartment(q.departmentId) : {},
      q.q ? { OR: [{ user: { name: { contains: q.q, mode: 'insensitive' } } }, { user: { email: { contains: q.q, mode: 'insensitive' } } }] } : {},
    ],
  };
}

export async function balanceReport(actor: AuthUser, q: z.infer<typeof reportQuery>, all = false) {
  await assertHr(actor);
  const where = balanceEmployeeWhere(actor, q);
  const [employees, total] = await Promise.all([
    prisma.employee.findMany({
      where,
      select: { id: true, userId: true, department: { select: { name: true } }, user: { select: { name: true, email: true, region: { select: { name: true } }, departmentMemberships: { where: q.departmentId ? { departmentId: q.departmentId } : undefined, select: { department: { select: { id: true, name: true } } }, take: 1, orderBy: { createdAt: 'asc' } } } } },
      orderBy: { user: { name: 'asc' } },
      skip: all ? 0 : (q.page - 1) * q.pageSize,
      take: all ? 5000 : q.pageSize,
    }),
    prisma.employee.count({ where }),
  ]);
  const rows = [];
  for (const e of employees) {
    const balances = await balancesFor(prisma, e.id, q.year);
    rows.push({
      employeeId: e.id,
      userId: e.userId,
      name: e.user.name,
      email: e.user.email,
      department: e.department?.name ?? e.user.departmentMemberships[0]?.department.name ?? null,
      region: e.user.region.name,
      balances: balances.map((b) => ({
        leaveTypeId: b.leaveType.id,
        code: b.leaveType.code,
        tracksBalance: b.tracksBalance,
        opening: b.opening,
        accrued: b.accrued,
        adjusted: b.adjusted,
        used: b.used,
        pending: b.pending,
        lapsed: b.lapsed,
        balance: b.balance,
        available: b.available,
      })),
    });
  }
  return { year: q.year, rows, page: q.page, pageSize: q.pageSize, total, totalPages: totalPages(total, q.pageSize) };
}

export async function balanceReportCsv(actor: AuthUser, q: z.infer<typeof reportQuery>) {
  const report = await balanceReport(actor, q, true);
  const codes = report.rows[0]?.balances.map((b) => b.code) ?? [];
  const tracked = new Set(report.rows[0]?.balances.filter((b) => b.tracksBalance).map((b) => b.code) ?? []);
  const header = ['Employee', 'Email', 'Department', 'Branch', ...codes.flatMap((c) => (tracked.has(c) ? [`${c} available`, `${c} used`, `${c} pending`] : [`${c} used`]))];
  return toCsv(
    header,
    report.rows.map((r) => [
      r.name,
      r.email,
      r.department ?? '',
      r.region,
      ...r.balances.flatMap((b) => (b.tracksBalance ? [b.available, b.used, b.pending] : [b.used])),
    ]),
  );
}

export async function upcomingHolidays(actor: AuthUser, limit = 5) {
  const today = todayInHrTimezone();
  const rows = await holidaysBetween(prisma, actor.regionId, today, new Date(Date.UTC(today.getUTCFullYear() + 1, 11, 31)));
  return rows.slice(0, limit);
}

// ── Opening balances (go-live) ──────────────────────────────────────────────
// The figure HR loaded per person and paid leave type for a year. It's stored
// as one ADJUSTMENT entry per person/type with period "opening-<year>", so
// saving again replaces it. `carried` (last year's carry forward) is shown
// alongside so HR doesn't count the same days twice.

export const openingPeriod = (year: number) => `opening-${year}`;

export async function openingBalances(actor: AuthUser, q: z.infer<typeof reportQuery>, all = false) {
  await assertHr(actor);
  const where = balanceEmployeeWhere(actor, q);
  const [types, employees, total] = await Promise.all([
    prisma.leaveType.findMany({ where: { active: true, kind: LeaveKind.PAID }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, code: true, name: true, color: true } }),
    prisma.employee.findMany({
      where,
      select: { id: true, userId: true, department: { select: { name: true } }, user: { select: { name: true, email: true, region: { select: { name: true } } } } },
      orderBy: { user: { name: 'asc' } },
      skip: all ? 0 : (q.page - 1) * q.pageSize,
      take: all ? 5000 : q.pageSize,
    }),
    prisma.employee.count({ where }),
  ]);
  const entries = employees.length
    ? await prisma.leaveLedgerEntry.findMany({
        where: {
          employeeId: { in: employees.map((e) => e.id) },
          year: q.year,
          OR: [{ kind: LeaveLedgerKind.ADJUSTMENT, period: openingPeriod(q.year) }, { kind: LeaveLedgerKind.CARRY_FORWARD }],
        },
        select: { employeeId: true, leaveTypeId: true, kind: true, days: true },
      })
    : [];
  const rows = employees.map((e) => {
    const opening: Record<string, number> = {};
    const carried: Record<string, number> = {};
    for (const x of entries) {
      if (x.employeeId !== e.id) continue;
      const bucket = x.kind === LeaveLedgerKind.ADJUSTMENT ? opening : carried;
      if (x.kind === LeaveLedgerKind.CARRY_FORWARD && num(x.days) <= 0) continue;
      bucket[x.leaveTypeId] = (bucket[x.leaveTypeId] ?? 0) + num(x.days);
    }
    return { userId: e.userId, name: e.user.name, email: e.user.email, department: e.department?.name ?? null, region: e.user.region.name, opening, carried };
  });
  return { year: q.year, types, rows, page: q.page, pageSize: q.pageSize, total, totalPages: totalPages(total, q.pageSize) };
}

/** A filled-in template: Email, Name, Branch, then one column per paid leave type. */
export async function openingTemplateCsv(actor: AuthUser, q: z.infer<typeof reportQuery>) {
  const data = await openingBalances(actor, q, true);
  return toCsv(
    ['Email', 'Name', 'Branch', ...data.types.map((t) => t.code)],
    data.rows.map((r) => [r.email, r.name, r.region, ...data.types.map((t) => r.opening[t.id] ?? '')]),
  );
}
