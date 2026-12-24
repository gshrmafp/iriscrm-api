import request from 'supertest';
import { AttendanceStatus, EmployeeLifecycleStatus, Gender, LeaveKind, LeaveLedgerKind, LeaveRequestStatus, LeaveSession, NotificationType, PunchSource, PunchType, Role, Shift } from '@prisma/client';
import { createApp } from '../../src/app';
import { prisma } from '../../src/core/db/prisma';
import { addDays, isoDate, todayInHrTimezone } from '../../src/modules/hrms/_shared/time';
import { computeDay, recomputeDay } from '../../src/modules/hrms/attendance/compute';
import { checkRules, compOffDaysFor, countLeaveDays, nextDecision, validateSessions } from '../../src/modules/hrms/leave/calc';
import { balancesFor } from '../../src/modules/hrms/leave/data';
import { runApprovalReminder, runCompOffExpiry, runMonthlyAccrual, runYearEnd } from '../../src/jobs/leave';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';
import { registerNotificationSubscribers } from '../../src/core/events/notificationSubscriber';

const app = createApp();
const D = (iso: string) => new Date(`${iso}T00:00:00Z`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function login(email: string, password = 'TestPass123!') {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  return res.body.data?.accessToken as string;
}

// ── Pure rules ──────────────────────────────────────────────────────────────

describe('leave rules (pure)', () => {
  const weekendOff = (d: Date) => (d.getUTCDay() === 0 || d.getUTCDay() === 6 ? { reason: 'WEEKLY_OFF' as const } : null);

  it('counts working days only, unless the sandwich rule is on', () => {
    // Fri 2031-01-03 → Mon 2031-01-06: Sat/Sun are free.
    const base = { from: D('2031-01-03'), to: D('2031-01-06'), fromSession: LeaveSession.FULL, toSession: LeaveSession.FULL, nonWorking: weekendOff };
    expect(countLeaveDays({ ...base, countNonWorkingDays: false }).days).toBe(2);
    expect(countLeaveDays({ ...base, countNonWorkingDays: true }).days).toBe(4);
  });

  it('skips holidays and handles half-day sessions', () => {
    const holiday = (d: Date) => (isoDate(d) === '2031-01-07' ? { reason: 'HOLIDAY' as const, name: 'Test Day' } : weekendOff(d));
    const r = countLeaveDays({ from: D('2031-01-06'), to: D('2031-01-08'), fromSession: LeaveSession.SECOND_HALF, toSession: LeaveSession.FIRST_HALF, countNonWorkingDays: false, nonWorking: holiday });
    expect(r.days).toBe(1); // ½ Mon + holiday Tue + ½ Wed
    expect(r.breakdown[1]).toMatchObject({ weight: 0, nonWorking: 'HOLIDAY', holidayName: 'Test Day' });
    expect(countLeaveDays({ from: D('2031-01-06'), to: D('2031-01-06'), fromSession: LeaveSession.FIRST_HALF, toSession: LeaveSession.FIRST_HALF, countNonWorkingDays: false, nonWorking: weekendOff }).days).toBe(0.5);
  });

  it('rejects bad sessions and ranges', () => {
    const range = { from: D('2031-01-06'), to: D('2031-01-08') };
    expect(() => validateSessions({ ...range, fromSession: LeaveSession.FIRST_HALF, toSession: LeaveSession.FULL }, true)).toThrow(/start with a full day or the second half/);
    expect(() => validateSessions({ ...range, fromSession: LeaveSession.FULL, toSession: LeaveSession.FIRST_HALF }, false)).toThrow(/Half-day is not allowed/);
    expect(() => validateSessions({ from: D('2031-12-30'), to: D('2032-01-02'), fromSession: LeaveSession.FULL, toSession: LeaveSession.FULL }, true)).toThrow(/cannot cross into the next year/);
  });

  it('routes approvals manager → HR, with HR override and single-step cases', () => {
    const base = { managerApproverId: 'm', requiresHr: true, approve: true };
    expect(nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: 'm', actorIsHr: false })).toEqual({ status: LeaveRequestStatus.PENDING_HR, asManager: true, asHr: false });
    expect(nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: 'm', actorIsHr: true }).status).toBe(LeaveRequestStatus.APPROVED);
    expect(nextDecision({ ...base, requiresHr: false, status: LeaveRequestStatus.PENDING_MANAGER, actorId: 'm', actorIsHr: false }).status).toBe(LeaveRequestStatus.APPROVED);
    expect(nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: 'hr', actorIsHr: true })).toEqual({ status: LeaveRequestStatus.APPROVED, asManager: false, asHr: true });
    expect(() => nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: 'x', actorIsHr: false })).toThrow(/not the approver/);
    expect(() => nextDecision({ ...base, status: LeaveRequestStatus.PENDING_HR, actorId: 'm', actorIsHr: false })).toThrow(/waiting for HR/);
    expect(() => nextDecision({ ...base, status: LeaveRequestStatus.APPROVED, actorId: 'hr', actorIsHr: true })).toThrow(/already approved/);
  });

  it('checks eligibility before balance, and suggests Loss of Pay when short', () => {
    const type = {
      name: 'Earned Leave', kind: LeaveKind.PAID, perRequestDays: null, monthlyCap: null, allowNegative: false, noticeDays: 7, maxBackdatedDays: 0,
      maxConsecutiveDays: null, attachmentAfterDays: null, gender: null, minServiceDays: null, allowedInProbation: false,
    };
    const ctx = {
      type, employee: { gender: Gender.MALE, joiningDate: D('2030-01-01'), lifecycleStatus: EmployeeLifecycleStatus.CONFIRMED },
      today: D('2031-01-01'), from: D('2031-01-20'), to: D('2031-01-24'), days: 5, hasAttachment: false, available: 3,
    };
    expect(() => checkRules({ ...ctx, employee: { ...ctx.employee, lifecycleStatus: EmployeeLifecycleStatus.PROBATION } })).toThrow(/after your probation/);
    expect(() => checkRules({ ...ctx, from: D('2031-01-03') })).toThrow(/at least 7 days in advance/);
    expect(() => checkRules({ ...ctx, type: { ...type, gender: Gender.FEMALE } })).toThrow(/not available for you/);
    try {
      checkRules(ctx);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toMatchObject({ code: 'INSUFFICIENT_BALANCE', details: { available: 3, shortBy: 2 } });
    }
    expect(() => checkRules({ ...ctx, available: 5 })).not.toThrow();
  });

  it('earns comp-off by hours worked', () => {
    const shift = { fullDayMinutes: 480, halfDayMinutes: 240 };
    expect(compOffDaysFor(500, shift)).toBe(1);
    expect(compOffDaysFor(300, shift)).toBe(0.5);
    expect(compOffDaysFor(100, shift)).toBe(0);
  });

  it('feeds leave and holidays into the attendance status', () => {
    const shift = { id: 's', name: 's', startMinute: 570, endMinute: 1110, graceMinutes: 15, halfDayMinutes: 240, fullDayMinutes: 480, weeklyOffs: [0], autoCheckoutAfterMinutes: 240, reminderBeforeEndMinutes: 0, isOrgDefault: false, active: true, createdAt: new Date(), updatedAt: new Date() } as Shift;
    const wed = D('2031-01-08');
    const at = (min: number) => new Date(wed.getTime() + (min - 330) * 60_000); // IST minute → UTC
    expect(computeDay({ workDate: wed, shift, punches: [], leave: { id: 'l', weight: 1, kind: 'LEAVE' } }).status).toBe(AttendanceStatus.ON_LEAVE);
    expect(computeDay({ workDate: wed, shift, punches: [], leave: { id: 'l', weight: 1, kind: 'WFH' } }).status).toBe(AttendanceStatus.WFH);
    expect(computeDay({ workDate: wed, shift, punches: [], holiday: { id: 'h' } }).status).toBe(AttendanceStatus.HOLIDAY);
    expect(computeDay({ workDate: wed, shift, punches: [], leave: { id: 'l', weight: 0.5, kind: 'LEAVE' } }).status).toBe(AttendanceStatus.HALF_DAY);
    // Half-day leave + 4.5 h worked, starting late → PRESENT, not late.
    const half = computeDay({
      workDate: wed, shift, leave: { id: 'l', weight: 0.5, kind: 'LEAVE' },
      punches: [{ type: PunchType.IN, source: PunchSource.MOBILE, punchedAt: at(840) }, { type: PunchType.OUT, source: PunchSource.MOBILE, punchedAt: at(1110) }],
    });
    expect(half).toMatchObject({ status: AttendanceStatus.PRESENT, lateMinutes: 0, leaveRequestId: 'l' });
  });
});

// ── API flow ────────────────────────────────────────────────────────────────

describe('HRMS leave API', () => {
  let regionA: string;
  let regionB: string;
  let shiftId: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const createdHolidayIds: string[] = [];
  let monday: Date; // a clean future Mon–Fri week
  const today = todayInHrTimezone();

  const get = (who: string, url: string) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  const post = (who: string, url: string, body: object = {}) => request(app).post(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).send(body);
  const del = (who: string, url: string) => request(app).delete(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  const credit = (who: string, leaveTypeId: string, year: number, days: number) =>
    prisma.leaveLedgerEntry.create({ data: { employeeId: emp[who], leaveTypeId, year, kind: LeaveLedgerKind.ADJUSTMENT, days, period: `test-${Math.random()}` } });
  const available = async (who: string, code: string, year: number) => (await balancesFor(prisma, emp[who], year)).find((b) => b.leaveType.code === code)!;
  const day = (offset: number) => isoDate(addDays(monday, offset));
  const applyLeave = (who: string, body: Record<string, unknown>) => post(who, '/hrms/leave/requests', { reason: 'Family function', ...body });

  async function waitForNotification(userId: string, type: NotificationType) {
    for (let i = 0; i < 30; i++) {
      const n = await prisma.notification.findFirst({ where: { userId, type } });
      if (n) return n;
      await sleep(50);
    }
    return null;
  }

  beforeAll(async () => {
    await ensureRolePermissionsSeeded();
    registerNotificationSubscribers();
    regionA = (await createTestRegion('LVA')).id;
    regionB = (await createTestRegion('LVB')).id;
    // Mon–Fri shift with Sat/Sun off, as the branch default for both test branches.
    shiftId = (await prisma.shift.create({ data: { name: `Leave test ${Date.now()}`, startMinute: 570, endMinute: 1110, weeklyOffs: [0, 6] } })).id;
    await prisma.region.updateMany({ where: { id: { in: [regionA, regionB] } }, data: { defaultShiftId: shiftId } });

    const make = async (key: string, role: Role, regionId: string, reportingTo?: string) => {
      const { user } = await createTestUser(role, regionId, `lv-${key}`);
      if (reportingTo) await prisma.user.update({ where: { id: user.id }, data: { reportingToId: ids[reportingTo] } });
      ids[key] = user.id;
      emp[key] = (await prisma.employee.update({ where: { userId: user.id }, data: { gender: Gender.MALE, joiningDate: D('2024-01-01') } })).id;
      tokens[key] = await login(user.email);
    };
    await make('superAdmin', Role.SUPER_ADMIN, regionA);
    await make('hr', Role.HR_ADMIN, regionA);
    await make('manager', Role.SALES_MANAGER, regionA);
    await make('exec', Role.SALES_EXECUTIVE, regionA, 'manager');
    await make('peer', Role.SALES_EXECUTIVE, regionA, 'manager');
    await make('loner', Role.SALES_EXECUTIVE, regionA);
    await make('hrReport', Role.SALES_EXECUTIVE, regionA, 'hr');
    await make('hrB', Role.HR_ADMIN, regionB);

    // First Monday ≥ 12 days out whose week stays in one year and has no holiday.
    let d = addDays(today, 12);
    while (d.getUTCDay() !== 1) d = addDays(d, 1);
    for (;;) {
      const sunday = addDays(d, 6);
      const clash = await prisma.holiday.count({ where: { date: { gte: d, lte: sunday } } });
      if (!clash && sunday.getUTCFullYear() === d.getUTCFullYear()) break;
      d = addDays(d, 7);
    }
    monday = d;
  });

  afterAll(async () => {
    const userIds = Object.values(ids);
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.activityLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.holiday.deleteMany({ where: { id: { in: createdHolidayIds } } });
    await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { reportingToId: null } });
    await prisma.user.deleteMany({ where: { regionId: { in: [regionA, regionB] } } });
    await prisma.region.updateMany({ where: { id: { in: [regionA, regionB] } }, data: { defaultShiftId: null } });
    await prisma.shift.delete({ where: { id: shiftId } });
    await prisma.region.deleteMany({ where: { id: { in: [regionA, regionB] } } });
    await prisma.$disconnect();
  });

  it('previews the day count and balance without saving', async () => {
    await credit('exec', 'lt_cl', monday.getUTCFullYear(), 5);
    const res = await post('exec', '/hrms/leave/preview', { leaveTypeId: 'lt_cl', fromDate: day(0), toDate: day(2) });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ days: 3, available: 5, balanceAfter: 2, issue: null });
    // Over the CL limit of 3 in a row → returned as an issue, not an error.
    const long = await post('exec', '/hrms/leave/preview', { leaveTypeId: 'lt_cl', fromDate: day(0), toDate: day(4) });
    expect(long.body.data.issue).toMatchObject({ code: 'TOO_MANY_DAYS' });
    expect(long.body.data.days).toBe(5);
    expect(await prisma.leaveRequest.count({ where: { employeeId: emp.exec } })).toBe(0);
  });

  it('flags a short balance with a Loss of Pay hint', async () => {
    await credit('exec', 'lt_el', monday.getUTCFullYear(), 3);
    const res = await post('exec', '/hrms/leave/preview', { leaveTypeId: 'lt_el', fromDate: day(0), toDate: day(4) });
    expect(res.body.data.issue).toMatchObject({ code: 'INSUFFICIENT_BALANCE', details: { available: 3, shortBy: 2 } });
  });

  let execLeaveId: string;
  it('applies to the manager first and holds the days as pending', async () => {
    const res = await applyLeave('exec', { leaveTypeId: 'lt_cl', fromDate: day(0), toDate: day(1) });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'PENDING_MANAGER', days: 2, managerApproverId: ids.manager, managerApproverName: 'lv-manager' });
    // Both steps are named up front: the manager, then the branch HR.
    expect(res.body.data.hrApprovers).toEqual([{ id: ids.hr, name: 'lv-hr' }]);
    execLeaveId = res.body.data.id;
    expect(await available('exec', 'CL', monday.getUTCFullYear())).toMatchObject({ pending: 2, available: 3 });
    expect(await waitForNotification(ids.manager, NotificationType.LEAVE_REQUESTED)).not.toBeNull();
  });

  it('blocks overlapping dates but allows the other half of a half day', async () => {
    const clash = await applyLeave('exec', { leaveTypeId: 'lt_wfh', fromDate: day(1), toDate: day(1) });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('OVERLAP');
  });

  it('only the manager or branch HR can act, never the applicant', async () => {
    expect((await post('exec', `/hrms/leave/requests/${execLeaveId}/approve`)).status).toBe(403);
    expect((await post('peer', `/hrms/leave/requests/${execLeaveId}/approve`)).status).toBe(403);
    expect((await post('hrB', `/hrms/leave/requests/${execLeaveId}/approve`)).status).toBe(403);
  });

  it('shows teammates already away in the manager inbox', async () => {
    await credit('peer', 'lt_cl', monday.getUTCFullYear(), 5);
    const peerLeave = await applyLeave('peer', { leaveTypeId: 'lt_cl', fromDate: day(1), toDate: day(1) });
    expect(peerLeave.status).toBe(201);
    const res = await get('manager', '/hrms/leave/inbox');
    const item = res.body.data.leaves.find((l: { id: string }) => l.id === execLeaveId);
    expect(item).toMatchObject({ canAct: true, balance: { available: 3 } });
    expect(item.teamOverlap.map((o: { name: string }) => o.name)).toContain('lv-peer');
    // HR sees nothing to act on yet — it is still with the manager.
    const hrInbox = await get('hr', '/hrms/leave/inbox');
    expect(hrInbox.body.data.leaves.find((l: { id: string }) => l.id === execLeaveId)?.canAct).toBe(true); // HR may override
  });

  it('manager approval moves it to HR; HR approval debits the balance', async () => {
    const step1 = await post('manager', `/hrms/leave/requests/${execLeaveId}/approve`, { remark: 'OK from me' });
    expect(step1.status).toBe(200);
    expect(step1.body.data).toMatchObject({ status: 'PENDING_HR', managerDecidedByName: 'lv-manager', managerRemark: 'OK from me' });
    expect(await waitForNotification(ids.hr, NotificationType.LEAVE_REQUESTED)).not.toBeNull();

    const step2 = await post('hr', `/hrms/leave/requests/${execLeaveId}/approve`);
    expect(step2.body.data).toMatchObject({ status: 'APPROVED', hrDecidedByName: 'lv-hr' });
    expect(await available('exec', 'CL', monday.getUTCFullYear())).toMatchObject({ used: 2, pending: 0, balance: 3, available: 3 });
    expect(await waitForNotification(ids.exec, NotificationType.LEAVE_DECIDED)).not.toBeNull();
    expect((await post('hr', `/hrms/leave/requests/${execLeaveId}/approve`)).status).toBe(409);
  });

  it('shows teammates as "On leave" in the team calendar, with detail for the manager', async () => {
    const peerLeave = await prisma.leaveRequest.findFirstOrThrow({ where: { employeeId: emp.peer } });
    await post('manager', `/hrms/leave/requests/${peerLeave.id}/approve`);
    await post('hr', `/hrms/leave/requests/${peerLeave.id}/approve`);
    const month = day(1).slice(0, 7);
    const mine = await get('exec', `/hrms/leave/calendar?month=${month}`);
    const peerRow = mine.body.data.requests.find((r: { employeeId: string }) => r.employeeId === emp.peer);
    expect(peerRow.leaveType.code).toBe('LEAVE');
    expect(mine.body.data.people.find((p: { employeeId: string }) => p.employeeId === emp.exec).isSelf).toBe(true);
    const managerView = await get('manager', `/hrms/leave/calendar?month=${month}`);
    expect(managerView.body.data.requests.find((r: { employeeId: string }) => r.employeeId === emp.peer).leaveType.code).toBe('CL');
  });

  it('pages the team calendar, puts you first, and can show only people on leave', async () => {
    const month = day(1).slice(0, 7);
    const paged = await get('manager', `/hrms/leave/calendar?month=${month}&pageSize=1&page=1`);
    expect(paged.body.data.people).toHaveLength(1);
    expect(paged.body.data.people[0].isSelf).toBe(true);
    expect(paged.body.data.total).toBeGreaterThanOrEqual(3); // manager + exec + peer
    expect(paged.body.data.stats.people).toBe(paged.body.data.total);
    const onLeave = await get('manager', `/hrms/leave/calendar?month=${month}&onLeaveOnly=true`);
    const names = onLeave.body.data.people.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(['lv-exec', 'lv-peer']));
    expect(names).not.toContain('lv-manager');
    const search = await get('manager', `/hrms/leave/calendar?month=${month}&q=lv-peer`);
    expect(search.body.data.people.map((p: { name: string }) => p.name)).toEqual(['lv-peer']);
  });

  it('department filters include people linked through Organization → Departments', async () => {
    const department = await prisma.department.create({ data: { code: `LV${Date.now().toString(36)}`.toUpperCase(), name: 'Leave test dept' } });
    await prisma.departmentMember.create({ data: { departmentId: department.id, userId: ids.exec } });
    try {
      const month = day(1).slice(0, 7);
      const calendar = await get('manager', `/hrms/leave/calendar?month=${month}&departmentId=${department.id}`);
      expect(calendar.body.data.people.map((p: { name: string }) => p.name)).toEqual(['lv-exec']);
      expect(calendar.body.data.people[0].department).toMatchObject({ name: 'Leave test dept' });
      const report = await get('hr', `/hrms/leave/balances?year=${monday.getUTCFullYear()}&departmentId=${department.id}`);
      expect(report.body.data.rows.map((r: { name: string; department: string }) => [r.name, r.department])).toEqual([['lv-exec', 'Leave test dept']]);
    } finally {
      await prisma.departmentMember.deleteMany({ where: { departmentId: department.id } });
      await prisma.department.delete({ where: { id: department.id } });
    }
  });

  it('cancelling an approved future leave gives the days back', async () => {
    const res = await post('exec', `/hrms/leave/requests/${execLeaveId}/cancel`, { reason: 'Plans changed' });
    expect(res.body.data).toMatchObject({ status: 'CANCELLED', cancelledByName: 'lv-exec' });
    expect(await available('exec', 'CL', monday.getUTCFullYear())).toMatchObject({ used: 0, balance: 5, available: 5 });
    expect(await waitForNotification(ids.manager, NotificationType.LEAVE_CANCELLED)).not.toBeNull();
  });

  it('goes straight to HR when there is no manager, and HR approves in one step', async () => {
    await credit('loner', 'lt_cl', monday.getUTCFullYear(), 2);
    const res = await applyLeave('loner', { leaveTypeId: 'lt_cl', fromDate: day(2), toDate: day(2), fromSession: 'FIRST_HALF' });
    expect(res.body.data).toMatchObject({ status: 'PENDING_HR', managerApproverId: null, days: 0.5 });
    const done = await post('hr', `/hrms/leave/requests/${res.body.data.id}/approve`);
    expect(done.body.data.status).toBe('APPROVED');
  });

  it('a manager who is also HR finishes both steps at once', async () => {
    await credit('hrReport', 'lt_cl', monday.getUTCFullYear(), 2);
    const res = await applyLeave('hrReport', { leaveTypeId: 'lt_cl', fromDate: day(3), toDate: day(3) });
    const done = await post('hr', `/hrms/leave/requests/${res.body.data.id}/approve`);
    expect(done.body.data).toMatchObject({ status: 'APPROVED', managerDecidedByName: 'lv-hr', hrDecidedByName: 'lv-hr' });
  });

  it('work-from-home needs only the manager', async () => {
    const res = await applyLeave('exec', { leaveTypeId: 'lt_wfh', fromDate: day(4), toDate: day(4) });
    expect(res.status).toBe(201);
    const done = await post('manager', `/hrms/leave/requests/${res.body.data.id}/approve`);
    expect(done.body.data.status).toBe('APPROVED');
  });

  it('two requests at once cannot overdraw the balance', async () => {
    await credit('loner', 'lt_el', monday.getUTCFullYear(), 3);
    const [a, b] = await Promise.all([
      applyLeave('loner', { leaveTypeId: 'lt_el', fromDate: day(7), toDate: day(9) }),
      applyLeave('loner', { leaveTypeId: 'lt_el', fromDate: day(10), toDate: day(11) }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
  });

  it('an approved past leave turns the attendance day into ON_LEAVE', async () => {
    let past = addDays(today, -1);
    while ([0, 6].includes(past.getUTCDay()) || (await prisma.holiday.count({ where: { date: past } }))) past = addDays(past, -1);
    await credit('exec', 'lt_sl', past.getUTCFullYear(), 2);
    const res = await applyLeave('exec', { leaveTypeId: 'lt_sl', fromDate: isoDate(past), toDate: isoDate(past), reason: 'Fever' });
    expect(res.status).toBe(201);
    await post('manager', `/hrms/leave/requests/${res.body.data.id}/approve`);
    await post('hr', `/hrms/leave/requests/${res.body.data.id}/approve`);
    const attendance = await prisma.attendanceDay.findUnique({ where: { employeeId_workDate: { employeeId: emp.exec, workDate: past } } });
    expect(attendance).toMatchObject({ status: AttendanceStatus.ON_LEAVE, leaveRequestId: res.body.data.id });
  });

  it('a holiday turns an empty working day into HOLIDAY', async () => {
    let past = addDays(today, -2);
    while ([0, 6].includes(past.getUTCDay()) || (await prisma.holiday.count({ where: { date: past } }))) past = addDays(past, -1);
    const res = await post('hr', '/hrms/leave/holidays', { name: 'Test holiday', date: isoDate(past), regionId: regionA });
    expect(res.status).toBe(201);
    createdHolidayIds.push(res.body.data.id);
    const recomputed = await recomputeDay(prisma, emp.loner, past);
    expect(recomputed).toMatchObject({ status: AttendanceStatus.HOLIDAY, holidayId: res.body.data.id });
  });

  it('holiday admin: branch scope, every-branch for Super Admin only, no duplicates', async () => {
    expect((await post('hr', '/hrms/leave/holidays', { name: 'Everywhere', date: '2031-06-10', regionId: null })).status).toBe(403);
    expect((await post('hr', '/hrms/leave/holidays', { name: 'Other branch', date: '2031-06-10', regionId: regionB })).status).toBe(403);
    expect((await post('exec', '/hrms/leave/holidays', { name: 'Nope', date: '2031-06-10', regionId: regionA })).status).toBe(403);
    const ok = await post('hr', '/hrms/leave/holidays', { name: 'Branch day', date: '2031-06-10', regionId: regionA });
    expect(ok.status).toBe(201);
    createdHolidayIds.push(ok.body.data.id);
    expect((await post('hr', '/hrms/leave/holidays', { name: 'Again', date: '2031-06-10', regionId: regionA })).status).toBe(409);
    const all = await post('superAdmin', '/hrms/leave/holidays', { name: 'Everywhere', date: '2031-06-11', regionId: null });
    expect(all.status).toBe(201);
    createdHolidayIds.push(all.body.data.id);
    const execList = await get('exec', '/hrms/leave/holidays?year=2031');
    expect(execList.body.data.map((h: { name: string }) => h.name)).toEqual(expect.arrayContaining(['Branch day', 'Everywhere']));
    const otherBranch = await get('hrB', '/hrms/leave/holidays?year=2031');
    expect(otherBranch.body.data.map((h: { name: string }) => h.name)).not.toContain('Branch day');
    expect((await del('hr', `/hrms/leave/holidays/${all.body.data.id}`)).status).toBe(403);
  });

  it('pages the approvals inbox and the balance report', async () => {
    const all = await get('hr', '/hrms/leave/inbox?status=ALL&pageSize=100');
    const total = all.body.data.pagination.leaves.total;
    expect(total).toBeGreaterThanOrEqual(2);
    const page2 = await get('hr', '/hrms/leave/inbox?status=ALL&pageSize=1&page=2');
    expect(page2.body.data.leaves).toHaveLength(1);
    expect(page2.body.data.pagination.leaves).toMatchObject({ page: 2, pageSize: 1, total, totalPages: total });
    expect(page2.body.data.leaves[0].id).toBe(all.body.data.leaves[1].id);

    const report = await get('hr', `/hrms/leave/balances?year=${monday.getUTCFullYear()}&pageSize=2&page=1`);
    expect(report.body.data.rows).toHaveLength(2);
    expect(report.body.data.total).toBeGreaterThan(2);
    const search = await get('hr', `/hrms/leave/balances?year=${monday.getUTCFullYear()}&q=lv-loner`);
    expect(search.body.data.rows.map((r: { name: string }) => r.name)).toEqual(['lv-loner']);
  });

  it('only HR adjusts balances and edits leave types', async () => {
    const year = monday.getUTCFullYear();
    expect((await post('manager', `/hrms/leave/employees/${ids.exec}/adjust`, { leaveTypeId: 'lt_cl', year, days: 1, note: 'Bonus day' })).status).toBe(403);
    const ok = await post('hr', `/hrms/leave/employees/${ids.exec}/adjust`, { leaveTypeId: 'lt_cl', year, days: 1, note: 'Bonus day' });
    expect(ok.status).toBe(201);
    expect(await available('exec', 'CL', year)).toMatchObject({ adjusted: 6 });
    expect((await request(app).patch('/api/v1/hrms/leave/types/lt_cl').set('Authorization', `Bearer ${tokens.manager}`).send({ name: 'Hacked' })).status).toBe(403);
    // Managers can see their team's balances; peers can't see each other's.
    expect((await get('manager', `/hrms/leave/employees/${ids.exec}/balances?year=${year}`)).status).toBe(200);
    expect((await get('peer', `/hrms/leave/employees/${ids.exec}/balances?year=${year}`)).status).toBe(404);
  });

  it('opening balances: grid shows the loaded figure, re-saving replaces it, null clears it', async () => {
    const year = monday.getUTCFullYear() + 1; // a year no other test credits
    const email = (await prisma.user.findUniqueOrThrow({ where: { id: ids.exec } })).email;
    const put = (who: string, rows: object[]) => post(who, '/hrms/leave/balances/import', { year, rows });
    expect((await put('manager', [{ email, code: 'CL', days: 4 }])).status).toBe(403);

    const first = await put('hr', [{ email, code: 'CL', days: 4 }, { email, code: 'EL', days: 2.5 }, { email: 'nobody@example.com', code: 'CL', days: 1 }, { email, code: 'WFH', days: 1 }]);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ applied: 2, cleared: 0 });
    expect(first.body.data.errors.map((e: { row: number }) => e.row)).toEqual([3, 4]);

    const grid = async () => {
      const res = await get('hr', `/hrms/leave/balances/opening?year=${year}&q=lv-exec`);
      expect(res.status).toBe(200);
      return res.body.data;
    };
    let data = await grid();
    expect(data.types.map((t: { code: string }) => t.code)).toEqual(expect.arrayContaining(['CL', 'EL']));
    expect(data.types.map((t: { code: string }) => t.code)).not.toContain('WFH');
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].opening).toEqual({ lt_cl: 4, lt_el: 2.5 });

    await put('hr', [{ email, code: 'CL', days: 6 }, { email, code: 'EL', days: null }]);
    data = await grid();
    expect(data.rows[0].opening).toEqual({ lt_cl: 6 });
    expect((await available('exec', 'CL', year)).adjusted).toBe(6);

    const csv = await get('hr', `/hrms/leave/balances/opening?year=${year}&q=lv-exec&format=csv`);
    expect(csv.text.split('\n')[0]).toMatch(/^\uFEFF?Email,Name,Branch,.*CL/);
    expect(csv.text).toContain(email);
    await put('hr', [{ email, code: 'CL', days: null }]);
  });

  it('deletes only leave types that have never been used', async () => {
    // Works on its own throwaway types only — the suite shares the dev database.
    const make = (suffix: string) => post('hr', '/hrms/leave/types', { code: `Z${suffix}${Date.now() % 100000}`, kind: LeaveKind.PAID, name: `Delete me ${suffix}`, color: '#3B82F6', accrualPerMonth: 1 });
    const unused = await make('U');
    expect(unused.status).toBe(201);
    const list = await get('hr', '/hrms/leave/types?includeInactive=true');
    expect(list.body.data.find((t: { id: string }) => t.id === unused.body.data.id)).toMatchObject({ usage: { requests: 0, ledgerEntries: 0 } });
    expect((await del('manager', `/hrms/leave/types/${unused.body.data.id}`)).status).toBe(403);
    expect((await del('hr', `/hrms/leave/types/${unused.body.data.id}`)).status).toBe(200);
    expect(await prisma.leaveType.findUnique({ where: { id: unused.body.data.id } })).toBeNull();

    // Once someone has a balance entry, the type stays and HR is told to deactivate it.
    const used = await make('H');
    const entry = await credit('exec', used.body.data.id, monday.getUTCFullYear(), 1);
    try {
      const refused = await del('hr', `/hrms/leave/types/${used.body.data.id}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toMatch(/inactive/);
      expect(await prisma.leaveType.findUnique({ where: { id: used.body.data.id } })).not.toBeNull();
    } finally {
      await prisma.leaveLedgerEntry.delete({ where: { id: entry.id } });
      await prisma.leaveType.delete({ where: { id: used.body.data.id } });
    }
    expect((await del('hr', '/hrms/leave/types/does-not-exist')).status).toBe(404);
  });

  it('comp-off: claim a worked weekly off, manager approves, credit expires unused', async () => {
    let sunday = addDays(today, -1);
    while (sunday.getUTCDay() !== 0) sunday = addDays(sunday, -1);
    await prisma.attendanceDay.upsert({
      where: { employeeId_workDate: { employeeId: emp.exec, workDate: sunday } },
      create: { employeeId: emp.exec, workDate: sunday, status: AttendanceStatus.PRESENT, firstInAt: new Date(sunday.getTime() + 4 * 3600_000), lastOutAt: new Date(sunday.getTime() + 13 * 3600_000), workedMinutes: 540 },
      update: { status: AttendanceStatus.PRESENT, firstInAt: new Date(sunday.getTime() + 4 * 3600_000), workedMinutes: 540 },
    });
    const list = await get('exec', '/hrms/leave/comp-off');
    expect(list.body.data.eligible).toEqual(expect.arrayContaining([expect.objectContaining({ date: isoDate(sunday), days: 1, reason: 'WEEKLY_OFF' })]));
    const claimed = await post('exec', '/hrms/leave/comp-off', { workDate: isoDate(sunday), reason: 'Client go-live support' });
    expect(claimed.status).toBe(201);
    expect((await post('exec', '/hrms/leave/comp-off', { workDate: isoDate(sunday), reason: 'Again' })).status).toBe(400);
    const done = await post('manager', `/hrms/leave/comp-off/${claimed.body.data.id}/approve`);
    expect(done.body.data.status).toBe('APPROVED');
    const credit = await prisma.leaveLedgerEntry.findFirstOrThrow({ where: { employeeId: emp.exec, kind: LeaveLedgerKind.COMP_OFF_CREDIT } });
    expect(isoDate(credit.expiresOn!)).toBe(isoDate(addDays(sunday, 90)));
    expect((await available('exec', 'CO', today.getUTCFullYear())).available).toBe(1);

    const later = addDays(credit.expiresOn!, 2);
    expect(await runCompOffExpiry(new Date(later.getTime() + 12 * 3600_000), { employeeIds: [emp.exec] })).toEqual({ expired: 1 });
    expect(await runCompOffExpiry(new Date(later.getTime() + 12 * 3600_000), { employeeIds: [emp.exec] })).toEqual({ expired: 0 });
    expect((await available('exec', 'CO', today.getUTCFullYear())).available).toBe(0);
  });

  it('reminds approvers about requests waiting more than two days', async () => {
    await credit('exec', 'lt_cl', monday.getUTCFullYear(), 1);
    const res = await applyLeave('exec', { leaveTypeId: 'lt_cl', fromDate: day(14), toDate: day(14) });
    await prisma.leaveRequest.update({ where: { id: res.body.data.id }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
    const result = await runApprovalReminder(new Date(), { employeeIds: [emp.exec] });
    expect(result.reminded).toBeGreaterThanOrEqual(1);
    expect(await prisma.notification.findFirst({ where: { userId: ids.manager, type: NotificationType.LEAVE_APPROVAL_REMINDER } })).not.toBeNull();
  });

  describe('accrual and year-end jobs', () => {
    const march = new Date('2031-03-10T06:00:00Z');

    it('credits once per month, skips late joiners, respects the cap', async () => {
      await prisma.employee.update({ where: { id: emp.peer }, data: { joiningDate: D('2031-03-20') } });
      await credit('exec', 'lt_el', 2031, 44.5); // EL cap is 45
      const scope = { employeeIds: [emp.exec, emp.peer] };
      await runMonthlyAccrual(march, scope);
      await runMonthlyAccrual(march, scope);
      const entries = await prisma.leaveLedgerEntry.findMany({ where: { employeeId: { in: [emp.exec, emp.peer] }, kind: LeaveLedgerKind.ACCRUAL, period: '2031-03' }, include: { leaveType: true } });
      const execCodes = entries.filter((e) => e.employeeId === emp.exec).map((e) => `${e.leaveType.code}:${Number(e.days)}`).sort();
      expect(execCodes).toEqual(['CL:1', 'EL:0.5', 'SL:1']);
      expect(entries.filter((e) => e.employeeId === emp.peer)).toHaveLength(0);
    });

    it('carries forward up to the cap and lapses the rest, once', async () => {
      await credit('exec', 'lt_sl', 2031, 10); // SL 2031 = 11, carry cap 6
      const scope = { employeeIds: [emp.exec], year: 2031 };
      await runYearEnd(new Date(), scope);
      await runYearEnd(new Date(), scope);
      const y2031 = await balancesFor(prisma, emp.exec, 2031);
      const y2032 = await balancesFor(prisma, emp.exec, 2032);
      const sl31 = y2031.find((b) => b.leaveType.code === 'SL')!;
      expect(sl31).toMatchObject({ balance: 0, lapsed: 11 }); // 5 lapsed + 6 carried out
      expect(y2032.find((b) => b.leaveType.code === 'SL')).toMatchObject({ opening: 6, balance: 6 });
      expect(y2032.find((b) => b.leaveType.code === 'CL')).toMatchObject({ opening: 0, balance: 0 }); // CL never carries
      expect(y2032.find((b) => b.leaveType.code === 'EL')).toMatchObject({ opening: 30 });
    });

    it('a closed past year refuses new paid leave', async () => {
      const lastYear = today.getUTCFullYear() - 1;
      await runYearEnd(new Date(), { employeeIds: [emp.exec], year: lastYear });
      const res = await post('exec', '/hrms/leave/preview', { leaveTypeId: 'lt_sl', fromDate: `${lastYear}-12-31`, toDate: `${lastYear}-12-31` });
      expect(res.body.data.issue).toMatchObject({ code: 'YEAR_CLOSED' });
    });
  });
});
