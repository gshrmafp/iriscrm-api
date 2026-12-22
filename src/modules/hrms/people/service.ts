import { z } from 'zod';
import { EmployeeLifecycleStatus, LeaveKind, LeaveRequestStatus, Prisma, UserStatus } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { NotFoundError } from '../../../core/errors/AppError';
import { AuthUser } from '../../../core/middleware/types';
import { inDepartment } from '../_shared/scope';
import { addDays, isoDate, todayInHrTimezone } from '../_shared/time';
import { upcomingHolidays } from '../leave/reads';

// People features every employee can use (owner's decision): colleague search
// across the whole company, My Team, and the Home feed. Only work-profile
// fields leave this module — name, designation, department, branch, work
// email. No phone, address, salary, documents or birth year.

export const searchQuery = z.object({
  q: z.string().trim().max(100).optional(),
  departmentId: z.string().optional(),
  regionId: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});

const activeEmployee: Prisma.EmployeeWhereInput = {
  lifecycleStatus: { not: EmployeeLifecycleStatus.EXITED },
  user: { status: UserStatus.ACTIVE },
};

const personSelect = {
  id: true,
  userId: true,
  workLocation: true,
  designation: { select: { name: true } },
  department: { select: { id: true, name: true } },
  user: {
    select: {
      name: true,
      email: true,
      role: true,
      region: { select: { id: true, name: true } },
      departmentMemberships: { select: { department: { select: { id: true, name: true } } }, take: 1, orderBy: { createdAt: 'asc' as const } },
    },
  },
} as const;
type PersonRow = Prisma.EmployeeGetPayload<{ select: typeof personSelect }>;

export function toPerson(e: PersonRow) {
  return {
    userId: e.userId,
    employeeId: e.id,
    name: e.user.name,
    email: e.user.email,
    role: e.user.role,
    designation: e.designation?.name ?? null,
    department: e.department ?? e.user.departmentMemberships[0]?.department ?? null,
    region: e.user.region,
    workLocation: e.workLocation,
  };
}
export type Person = ReturnType<typeof toPerson>;

// ── Search ──────────────────────────────────────────────────────────────────

export async function searchPeople(q: z.infer<typeof searchQuery>) {
  const where: Prisma.EmployeeWhereInput = {
    AND: [
      activeEmployee,
      q.q ? { OR: [{ user: { name: { contains: q.q, mode: 'insensitive' } } }, { user: { email: { contains: q.q, mode: 'insensitive' } } }, { designation: { name: { contains: q.q, mode: 'insensitive' } } }] } : {},
      q.departmentId ? inDepartment(q.departmentId) : {},
      q.regionId ? { user: { regionId: q.regionId } } : {},
    ],
  };
  const [rows, total] = await Promise.all([
    prisma.employee.findMany({ where, select: personSelect, orderBy: { user: { name: 'asc' } }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.employee.count({ where }),
  ]);
  return { items: rows.map(toPerson), total, page: q.page, pageSize: q.pageSize, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) };
}

export async function getPerson(userId: string) {
  const row = await prisma.employee.findFirst({
    where: { AND: [activeEmployee, { userId }] },
    select: { ...personSelect, user: { select: { ...personSelect.user.select, reportingTo: { select: { id: true, name: true } } } } },
  });
  if (!row) throw new NotFoundError('Colleague not found');
  return { ...toPerson(row), manager: row.user.reportingTo };
}

// ── Team circle helpers ─────────────────────────────────────────────────────

// Monday–Sunday of the current week, in the HR timezone.
function thisWeek() {
  const today = todayInHrTimezone();
  const monday = addDays(today, -((today.getUTCDay() + 6) % 7));
  return { today, from: monday, to: addDays(monday, 6) };
}

// Who is away this week among the given people: approved real leave only
// (not WFH / on duty), dates only — never the leave type.
async function offThisWeek(employeeIds: string[]) {
  if (!employeeIds.length) return [];
  const { from, to } = thisWeek();
  const rows = await prisma.leaveRequest.findMany({
    where: {
      employeeId: { in: employeeIds },
      status: LeaveRequestStatus.APPROVED,
      fromDate: { lte: to },
      toDate: { gte: from },
      leaveType: { kind: { not: LeaveKind.ATTENDANCE } },
    },
    select: { fromDate: true, toDate: true, employee: { select: personSelect } },
    orderBy: { fromDate: 'asc' },
  });
  return rows.map((r) => ({ person: toPerson(r.employee), fromDate: isoDate(r.fromDate), toDate: isoDate(r.toDate) }));
}

// Today's attendance for teammates: late, on time, remote, on leave, or not in yet.
async function todayStatus(employeeIds: string[]) {
  const today = todayInHrTimezone();
  const [days, remotePunches] = await Promise.all([
    prisma.attendanceDay.findMany({ where: { employeeId: { in: employeeIds }, workDate: today }, select: { employeeId: true, status: true, firstInAt: true, lateMinutes: true } }),
    prisma.attendancePunch.findMany({ where: { employeeId: { in: employeeIds }, workDate: today, type: 'IN', bypassAnywhere: true }, select: { employeeId: true }, distinct: ['employeeId'] }),
  ]);
  const remote = new Set(remotePunches.map((p) => p.employeeId));
  const byId = new Map(days.map((d) => [d.employeeId, d]));
  return new Map(
    employeeIds.map((id) => {
      const d = byId.get(id);
      const onLeave = d?.status === 'ON_LEAVE';
      const isRemote = remote.has(id) || d?.status === 'WFH' || d?.status === 'ON_DUTY';
      const inAt = d?.firstInAt ?? null;
      const late = !!inAt && (d?.lateMinutes ?? 0) > 0;
      return [id, { inAt, late, onTime: !!inAt && !late, remote: isRemote, onLeave }];
    }),
  );
}

// ── My Team ─────────────────────────────────────────────────────────────────

export async function myTeam(actor: AuthUser) {
  const me = await prisma.employee.findUnique({
    where: { userId: actor.id },
    select: { ...personSelect, user: { select: { ...personSelect.user.select, reportingToId: true, departmentMemberships: { select: { department: { select: { id: true, name: true } } } } } } },
  });
  if (!me) throw new NotFoundError('No employee record for this account');
  const managerId = me.user.reportingToId;
  const [manager, peers, reports] = await Promise.all([
    managerId ? prisma.employee.findFirst({ where: { AND: [activeEmployee, { userId: managerId }] }, select: personSelect }) : Promise.resolve(null),
    managerId
      ? prisma.employee.findMany({ where: { AND: [activeEmployee, { user: { reportingToId: managerId } }, { userId: { not: actor.id } }] }, select: personSelect, orderBy: { user: { name: 'asc' } } })
      : Promise.resolve([]),
    prisma.employee.findMany({ where: { AND: [activeEmployee, { user: { reportingToId: actor.id } }] }, select: personSelect, orderBy: { user: { name: 'asc' } } }),
  ]);

  // Departments: the HR record's plus every Organization → Departments membership.
  const deptMap = new Map<string, { id: string; name: string }>();
  if (me.department) deptMap.set(me.department.id, me.department);
  for (const m of me.user.departmentMemberships) deptMap.set(m.department.id, m.department);
  const departments = await Promise.all(
    [...deptMap.values()].map(async (d) => ({ ...d, people: await prisma.employee.count({ where: { AND: [activeEmployee, inDepartment(d.id)] } }) })),
  );

  const teammates = [...(manager ? [manager] : []), ...peers, ...reports];
  const status = await todayStatus(teammates.map((t) => t.id));
  const withStatus = (row: PersonRow) => ({ ...toPerson(row), today: status.get(row.id)! });
  const all = teammates.map(withStatus);
  return {
    departments,
    manager: manager ? withStatus(manager) : null,
    peers: peers.map(withStatus),
    reports: reports.map(withStatus),
    counts: {
      all: all.length,
      late: all.filter((p) => p.today.late).length,
      onTime: all.filter((p) => p.today.onTime).length,
      remote: all.filter((p) => p.today.remote).length,
      onLeave: all.filter((p) => p.today.onLeave).length,
    },
    offThisWeek: await offThisWeek([me.id, ...teammates.map((t) => t.id)]),
  };
}

// ── Home ────────────────────────────────────────────────────────────────────

const CELEBRATION_DAYS = 7;

// Birthdays and work anniversaries in the next 7 days, company-wide. Day and
// month only — the birth year is never sent.
async function celebrations() {
  const today = todayInHrTimezone();
  const window = Array.from({ length: CELEBRATION_DAYS }, (_, i) => addDays(today, i));
  const keyOf = (d: Date) => `${d.getUTCMonth()}-${d.getUTCDate()}`;
  const dayIndex = new Map(window.map((d, i) => [keyOf(d), i]));
  const rows = await prisma.employee.findMany({
    where: { AND: [activeEmployee, { OR: [{ dateOfBirth: { not: null } }, { joiningDate: { not: null } }] }] },
    select: { ...personSelect, dateOfBirth: true, joiningDate: true },
  });
  const out: { person: Person; kind: 'BIRTHDAY' | 'ANNIVERSARY'; date: string; years: number | null; order: number }[] = [];
  for (const r of rows) {
    if (r.dateOfBirth) {
      const i = dayIndex.get(keyOf(r.dateOfBirth));
      if (i !== undefined) out.push({ person: toPerson(r), kind: 'BIRTHDAY', date: isoDate(window[i]), years: null, order: i });
    }
    if (r.joiningDate) {
      const i = dayIndex.get(keyOf(r.joiningDate));
      const years = i !== undefined ? window[i].getUTCFullYear() - r.joiningDate.getUTCFullYear() : 0;
      if (i !== undefined && years >= 1) out.push({ person: toPerson(r), kind: 'ANNIVERSARY', date: isoDate(window[i]), years, order: i });
    }
  }
  return out
    .sort((a, b) => a.order - b.order || a.person.name.localeCompare(b.person.name))
    .slice(0, 30)
    .map(({ order: _order, ...rest }) => rest);
}

export async function homeFeed(actor: AuthUser) {
  const me = await prisma.employee.findUnique({ where: { userId: actor.id }, select: { id: true, user: { select: { reportingToId: true } } } });
  const circle = me
    ? await prisma.employee.findMany({
        where: {
          AND: [
            activeEmployee,
            {
              OR: [
                ...(me.user.reportingToId ? [{ userId: me.user.reportingToId }, { user: { reportingToId: me.user.reportingToId } }] : []),
                { user: { reportingToId: actor.id } },
                { userId: actor.id },
              ],
            },
          ],
        },
        select: { id: true },
      })
    : [];
  const [wish, off, holidays] = await Promise.all([celebrations(), offThisWeek(circle.map((c) => c.id)), upcomingHolidays(actor, 3)]);
  return { celebrations: wish, offThisWeek: off, upcomingHolidays: holidays };
}
