import request from 'supertest';
import { AttendanceStatus, LeaveRequestStatus, Role } from '@prisma/client';
import { createApp } from '../../src/app';
import { prisma } from '../../src/core/db/prisma';
import { isoDate, todayInHrTimezone } from '../../src/modules/hrms/_shared/time';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';

const app = createApp();

async function login(email: string, password = 'TestPass123!') {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  return res.body.data?.accessToken as string;
}

describe('HRMS people: search, My Team, Home', () => {
  let regionA: string;
  let regionB: string;
  let departmentId: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const today = todayInHrTimezone();
  const get = (who: string, url: string) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);

  beforeAll(async () => {
    await ensureRolePermissionsSeeded();
    regionA = (await createTestRegion('PPA')).id;
    regionB = (await createTestRegion('PPB')).id;
    const make = async (key: string, role: Role, regionId: string, reportsTo?: string) => {
      const { user } = await createTestUser(role, regionId, `pp-${key}`);
      if (reportsTo) await prisma.user.update({ where: { id: user.id }, data: { reportingToId: ids[reportsTo] } });
      ids[key] = user.id;
      emp[key] = (await prisma.employee.findUniqueOrThrow({ where: { userId: user.id } })).id;
      tokens[key] = await login(user.email);
    };
    await make('manager', Role.SALES_MANAGER, regionA);
    await make('exec', Role.SALES_EXECUTIVE, regionA, 'manager');
    await make('peer', Role.SALES_EXECUTIVE, regionA, 'manager');
    await make('far', Role.SALES_EXECUTIVE, regionB);
    departmentId = (await prisma.department.create({ data: { code: `PP${Date.now().toString(36)}`.toUpperCase(), name: 'People test dept' } })).id;
    await prisma.departmentMember.create({ data: { departmentId, userId: ids.exec } });
    await prisma.departmentMember.create({ data: { departmentId, userId: ids.peer } });
    // Private data that must never leave the people endpoints.
    await prisma.employee.update({ where: { id: emp.peer }, data: { phone: '9876543210', dateOfBirth: new Date(Date.UTC(1995, today.getUTCMonth(), today.getUTCDate())) } });
    await prisma.employee.update({ where: { id: emp.far }, data: { joiningDate: new Date(Date.UTC(today.getUTCFullYear() - 2, today.getUTCMonth(), today.getUTCDate())) } });
  });

  afterAll(async () => {
    const userIds = Object.values(ids);
    await prisma.leaveRequest.deleteMany({ where: { employeeId: { in: Object.values(emp) } } });
    await prisma.departmentMember.deleteMany({ where: { departmentId } });
    await prisma.department.delete({ where: { id: departmentId } });
    await prisma.activityLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { reportingToId: null } });
    await prisma.user.deleteMany({ where: { regionId: { in: [regionA, regionB] } } });
    await prisma.region.deleteMany({ where: { id: { in: [regionA, regionB] } } });
    await prisma.$disconnect();
  });

  it('finds colleagues company-wide, work profile only', async () => {
    const res = await get('exec', '/hrms/people?q=pp-far');
    expect(res.status).toBe(200);
    expect(res.body.data.items.map((p: { userId: string }) => p.userId)).toEqual([ids.far]);
    const peer = (await get('exec', '/hrms/people?q=pp-peer')).body.data.items[0];
    expect(Object.keys(peer).sort()).toEqual(['department', 'designation', 'email', 'employeeId', 'name', 'region', 'role', 'userId', 'workLocation'].sort());
    expect(JSON.stringify(peer)).not.toContain('9876543210');
  });

  it('filters by department (membership) and branch, and pages', async () => {
    const byDept = await get('exec', `/hrms/people?departmentId=${departmentId}`);
    expect(byDept.body.data.items.map((p: { name: string }) => p.name).sort()).toEqual(['pp-exec', 'pp-peer']);
    const byRegion = await get('exec', `/hrms/people?regionId=${regionB}`);
    expect(byRegion.body.data.items.map((p: { userId: string }) => p.userId)).toEqual([ids.far]);
    const paged = await get('exec', `/hrms/people?departmentId=${departmentId}&pageSize=1&page=2`);
    expect(paged.body.data).toMatchObject({ total: 2, totalPages: 2 });
    expect(paged.body.data.items).toHaveLength(1);
  });

  it("My Team: manager, peers, department headcount and today's status", async () => {
    await prisma.attendanceDay.create({
      data: { employeeId: emp.peer, workDate: today, status: AttendanceStatus.LATE, firstInAt: new Date(), lateMinutes: 25 },
    });
    const res = await get('exec', '/hrms/people/me/team');
    expect(res.status).toBe(200);
    expect(res.body.data.manager).toMatchObject({ userId: ids.manager, today: { inAt: null } });
    expect(res.body.data.peers.map((p: { userId: string }) => p.userId)).toEqual([ids.peer]);
    expect(res.body.data.peers[0].today).toMatchObject({ late: true, onTime: false });
    expect(res.body.data.departments).toEqual([expect.objectContaining({ id: departmentId, people: 2 })]);
    expect(res.body.data.counts).toMatchObject({ all: 2, late: 1, onTime: 0 });
    const managerView = await get('manager', '/hrms/people/me/team');
    expect(managerView.body.data.reports.map((p: { userId: string }) => p.userId).sort()).toEqual([ids.exec, ids.peer].sort());
  });

  it('Home: birthdays without the year, anniversaries with years, team off this week', async () => {
    const leaveType = await prisma.leaveType.findFirstOrThrow({ where: { code: 'CL' } });
    await prisma.leaveRequest.create({
      data: {
        employeeId: emp.peer, leaveTypeId: leaveType.id, fromDate: today, toDate: today, days: 1,
        dayBreakdown: [{ date: isoDate(today), weight: 1, session: 'FULL' }], reason: 'test', status: LeaveRequestStatus.APPROVED,
      },
    });
    const res = await get('exec', '/hrms/home');
    expect(res.status).toBe(200);
    const mine = res.body.data.celebrations.filter((c: { person: { userId: string } }) => [ids.peer, ids.far].includes(c.person.userId));
    expect(mine).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'BIRTHDAY', date: isoDate(today), years: null, person: expect.objectContaining({ userId: ids.peer }) }),
        expect.objectContaining({ kind: 'ANNIVERSARY', date: isoDate(today), years: 2, person: expect.objectContaining({ userId: ids.far }) }),
      ]),
    );
    expect(JSON.stringify(res.body.data)).not.toContain('1995');
    expect(res.body.data.offThisWeek.map((o: { person: { userId: string } }) => o.person.userId)).toEqual([ids.peer]);
    expect(JSON.stringify(res.body.data.offThisWeek)).not.toContain('Casual');
    // Someone outside the team circle doesn't see the peer's leave.
    const far = await get('far', '/hrms/home');
    expect(far.body.data.offThisWeek).toEqual([]);
  });

  it('recent activity: your own leave events, and decisions you made', async () => {
    const leaveType = await prisma.leaveType.findFirstOrThrow({ where: { code: 'CL' } });
    const decidedAt = new Date();
    await prisma.leaveRequest.create({
      data: {
        employeeId: emp.exec, leaveTypeId: leaveType.id, fromDate: today, toDate: today, days: 1,
        dayBreakdown: [{ date: isoDate(today), weight: 1, session: 'FULL' }], reason: 'test',
        status: LeaveRequestStatus.APPROVED, managerApproverId: ids.manager, managerDecidedById: ids.manager, managerDecidedAt: decidedAt,
      },
    });
    const mine = await get('exec', '/hrms/home/activity?limit=10');
    expect(mine.status).toBe(200);
    const kinds = mine.body.data.map((a: { kind: string }) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(['LEAVE_APPLIED', 'LEAVE_APPROVED']));
    expect(mine.body.data.find((a: { kind: string }) => a.kind === 'LEAVE_APPROVED').title).toBe('Casual Leave approved');
    const managers = await get('manager', '/hrms/home/activity');
    expect(managers.body.data[0]).toMatchObject({ kind: 'LEAVE_DECIDED_BY_ME', title: "You approved pp-exec's Casual Leave", target: { type: 'leaveRequest' } });
    // Someone else's activity never shows up.
    const far = await get('far', '/hrms/home/activity');
    expect(far.body.data).toEqual([]);
  });
});
