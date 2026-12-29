import request from 'supertest';
import { LeaveRequestStatus, Role } from '@prisma/client';
import { createApp } from '../../src/app';
import { prisma } from '../../src/core/db/prisma';
import { storage } from '../../src/core/storage';
import { PERMISSIONS, ROLE_DEFAULT_PERMISSIONS } from '../../src/config/permissions';
import { resolveShift } from '../../src/modules/hrms/attendance/common';
import { nextDecision } from '../../src/modules/hrms/leave/calc';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';

const app = createApp();

async function login(email: string, password = 'TestPass123!') {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  return res.body.data?.accessToken as string;
}

// Employee Master (client FRD): reporting hierarchy, resume & salary, HR inputs,
// masters, the new roles and onboarding with the new fields. Runs on the local
// dev DB: creates and removes only its own rows.
describe('HRMS employee master', () => {
  const stamp = Date.now().toString(36);
  let regionA: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const employeeIds: Record<string, string> = {};
  let shiftId: string;
  let bankId: string;
  let groupId: string;
  const extraGroupIds: string[] = [];
  const unitIds: string[] = [];

  beforeAll(async () => {
    await ensureRolePermissionsSeeded();
    regionA = (await createTestRegion('EMA')).id;
    const make = async (key: string, role: Role, reportingToId?: string) => {
      const { user } = await createTestUser(role, regionA, `em-${key}`);
      if (reportingToId) await prisma.user.update({ where: { id: user.id }, data: { reportingToId } });
      ids[key] = user.id;
      employeeIds[key] = (await prisma.employee.findUniqueOrThrow({ where: { userId: user.id } })).id;
      tokens[key] = await login(user.email);
    };
    await make('superAdmin', Role.SUPER_ADMIN);
    await make('hrAdmin', Role.HR_ADMIN);
    await make('manager', Role.SALES_MANAGER);
    await make('altMgr', Role.SALES_MANAGER);
    await make('coord', Role.COORDINATOR);
    await make('accts', Role.ACCOUNTS);
    await make('exec', Role.SALES_EXECUTIVE, ids.manager);
    await make('peer', Role.SALES_EXECUTIVE);
    await make('siteTeam', Role.SITE_TEAM, ids.manager);

    shiftId = (await prisma.shift.create({ data: { name: `EM test ${stamp}`, startMinute: 570, endMinute: 1110, weeklyOffs: [0, 6] } })).id;
  });

  afterAll(async () => {
    const regionUsers = await prisma.user.findMany({ where: { regionId: regionA }, select: { id: true } });
    const userIds = regionUsers.map((u) => u.id);
    const documents = await prisma.hrDocument.findMany({ where: { employee: { userId: { in: userIds } } } });
    for (const document of documents) await storage.delete(document.storageKey).catch(() => undefined);
    const photos = await prisma.employee.findMany({ where: { userId: { in: userIds }, photoStorageKey: { not: null } }, select: { photoStorageKey: true } });
    for (const p of photos) await storage.delete(p.photoStorageKey!).catch(() => undefined);
    // History tables are append-only; the purge flag lets a test remove its own rows.
    await prisma.$transaction([
      prisma.$executeRawUnsafe("SET LOCAL iris.allow_history_purge = 'on'"),
      prisma.employeeSalaryRevision.deleteMany({ where: { employee: { userId: { in: userIds } } } }),
      prisma.employeeReviewNote.deleteMany({ where: { employee: { userId: { in: userIds } } } }),
      prisma.travelRate.deleteMany({ where: { actorId: { in: userIds } } }),
    ]);
    await prisma.activityLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { reportingToId: null } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.employeeGroup.deleteMany({ where: { id: { in: [groupId, ...extraGroupIds].filter(Boolean) } } });
    if (bankId) await prisma.bank.deleteMany({ where: { id: bankId } });
    await prisma.unit.deleteMany({ where: { id: { in: unitIds } } });
    await prisma.shift.delete({ where: { id: shiftId } });
    await prisma.region.delete({ where: { id: regionA } });
    await prisma.$disconnect();
  });

  const get = (who: string, url: string) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  const send = (who: string, method: 'patch' | 'put' | 'post' | 'delete', url: string, body: object = {}) =>
    request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).send(body);
  const userIdsIn = (res: request.Response) => (res.body.data.items as { userId: string }[]).map((e) => e.userId);

  describe('new roles', () => {
    it('ship sensible defaults', () => {
      const site = ROLE_DEFAULT_PERMISSIONS[Role.SITE_TEAM];
      expect(site.some((key) => key.startsWith('sales.'))).toBe(false);
      expect(ROLE_DEFAULT_PERMISSIONS[Role.COORDINATOR]).toContain(PERMISSIONS.HR_EMPLOYEE_REVIEW);
      expect(ROLE_DEFAULT_PERMISSIONS[Role.ACCOUNTS]).toEqual(
        expect.arrayContaining([PERMISSIONS.FINANCE_TRAVEL_RATE_MANAGE, PERMISSIONS.HR_EMPLOYEE_SENSITIVE_VIEW]),
      );
      expect(ROLE_DEFAULT_PERMISSIONS[Role.HR_ADMIN]).toEqual(
        expect.arrayContaining([PERMISSIONS.HR_EMPLOYEE_RESUME_VIEW, PERMISSIONS.HR_EMPLOYEE_RESUME_MANAGE, PERMISSIONS.ADMIN_MASTER_MANAGE]),
      );
    });

    it('site team sees their own HR record but no sales', async () => {
      expect((await get('siteTeam', '/hrms/employees/me')).status).toBe(200);
      expect((await get('siteTeam', '/leads')).status).toBe(403);
    });
  });

  describe('masters', () => {
    it('banks: create, refuse duplicates, refuse non-admins', async () => {
      const res = await send('hrAdmin', 'post', '/masters/banks', { name: `Test Bank ${stamp}` });
      expect(res.status).toBe(201);
      bankId = res.body.data.id;
      expect((await send('hrAdmin', 'post', '/masters/banks', { name: `test bank ${stamp}` })).status).toBe(409);
      expect((await send('exec', 'post', '/masters/banks', { name: `Other ${stamp}` })).status).toBe(403);
      // Everyone can read the list (for pickers).
      const list = await get('exec', '/masters/banks');
      expect(list.status).toBe(200);
      expect((list.body.data as { id: string }[]).map((b) => b.id)).toContain(bankId);
    });

    it('units: rename, deactivate and delete an unused one', async () => {
      const created = await send('hrAdmin', 'post', '/masters/units', { name: `tu${stamp}` });
      expect(created.status).toBe(201);
      const id = created.body.data.id as string;
      unitIds.push(id);
      const renamed = await send('hrAdmin', 'patch', `/masters/units/${id}`, { name: `tu2${stamp}`, active: false });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data).toMatchObject({ name: `tu2${stamp}`, active: false });
      const active = await get('exec', '/masters/units');
      expect((active.body.data as { id: string }[]).map((u) => u.id)).not.toContain(id);
      expect((await send('hrAdmin', 'delete', `/masters/units/${id}`)).status).toBe(200);
      expect(await prisma.unit.findUnique({ where: { id } })).toBeNull();
    });

    it('employee groups: members, and no delete while it has members', async () => {
      const res = await send('hrAdmin', 'post', '/masters/employee-groups', { name: `Field team ${stamp}` });
      expect(res.status).toBe(201);
      groupId = res.body.data.id;
      const members = await send('hrAdmin', 'put', `/masters/employee-groups/${groupId}/members`, { employeeIds: [employeeIds.exec] });
      expect(members.status).toBe(200);
      const inUse = await send('hrAdmin', 'delete', `/masters/employee-groups/${groupId}`);
      expect(inUse.status).toBe(409);

      const filtered = await get('hrAdmin', `/hrms/employees?groupId=${groupId}&pageSize=200`);
      expect(userIdsIn(filtered)).toEqual([ids.exec]);

      const spare = await send('hrAdmin', 'post', '/masters/employee-groups', { name: `Spare ${stamp}` });
      extraGroupIds.push(spare.body.data.id);
      expect((await send('hrAdmin', 'delete', `/masters/employee-groups/${spare.body.data.id}`)).status).toBe(200);
    });

    it('travel rates: accounts adds a new rate; HR cannot; old rates stay', async () => {
      expect((await send('hrAdmin', 'post', '/masters/travel-rates', { vehicleType: 'TWO_WHEELER', ratePerKm: 4.5, effectiveFrom: '2026-12-15' })).status).toBe(403);
      const res = await send('accts', 'post', '/masters/travel-rates', { vehicleType: 'TWO_WHEELER', ratePerKm: 4.5, effectiveFrom: '2026-12-15' });
      expect(res.status).toBe(201);
      expect(res.body.data.current.TWO_WHEELER.ratePerKm).toBe(4.5);
      const mine = await prisma.travelRate.findFirstOrThrow({ where: { actorId: ids.accts } });
      await expect(prisma.travelRate.update({ where: { id: mine.id }, data: { note: 'edited' } })).rejects.toThrow(/append-only/);
    });
  });

  describe('reporting hierarchy', () => {
    it('HR sets name parts and the three extra hierarchy people, with history', async () => {
      const res = await send('hrAdmin', 'patch', `/hrms/employees/${ids.exec}`, {
        firstName: 'Ravi',
        lastName: 'Kumar',
        maritalStatus: 'MARRIED',
        alternateManagerId: ids.altMgr,
        coordinatorId: ids.coord,
        accountsManagerId: ids.accts,
      });
      expect(res.status).toBe(200);
      expect(res.body.data.user).toMatchObject({ firstName: 'Ravi', lastName: 'Kumar', name: 'Ravi Kumar' });
      expect(res.body.data.alternateManager.id).toBe(ids.altMgr);
      expect(res.body.data.coordinator.id).toBe(ids.coord);
      expect(res.body.data.accountsManager.id).toBe(ids.accts);

      const history = await get('hrAdmin', `/hrms/employees/${ids.exec}/history`);
      const types = (history.body.data as { eventType: string }[]).map((e) => e.eventType);
      expect(types).toEqual(expect.arrayContaining(['ALT_MANAGER_CHANGE', 'COORDINATOR_CHANGE', 'ACCOUNTS_MANAGER_CHANGE']));
    });

    it('refuses an unknown hierarchy person', async () => {
      expect((await send('hrAdmin', 'patch', `/hrms/employees/${ids.exec}`, { coordinatorId: 'nope' })).status).toBe(400);
    });

    it('filters the directory by hierarchy person', async () => {
      const res = await get('hrAdmin', `/hrms/employees?hierarchyUserId=${ids.coord}&pageSize=200`);
      expect(res.status).toBe(200);
      expect(userIdsIn(res)).toEqual([ids.exec]);
    });

    it('alternate manager and coordinator can see the person; a peer cannot', async () => {
      expect((await get('altMgr', `/hrms/employees/${ids.exec}`)).status).toBe(200);
      expect((await get('coord', `/hrms/employees/${ids.exec}`)).status).toBe(200);
      expect((await get('peer', `/hrms/employees/${ids.exec}`)).status).toBe(404);
    });

    it('accounts manager reads bank details picked from the Bank master', async () => {
      const put = await send('hrAdmin', 'put', `/hrms/employees/${ids.exec}/statutory`, {
        bankId,
        accountHolderName: 'Ravi Kumar',
        bankAccount: '123456789012',
        ifsc: 'HDFC0001234',
      });
      expect(put.status).toBe(200);
      const res = await get('accts', `/hrms/employees/${ids.exec}/statutory`);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ bankId, bankName: `Test Bank ${stamp}`, accountHolderName: 'Ravi Kumar' });
      expect((await get('peer', `/hrms/employees/${ids.exec}/statutory`)).status).not.toBe(200);
    });

    it('a bank in use cannot be deleted', async () => {
      const res = await send('hrAdmin', 'delete', `/masters/banks/${bankId}`);
      expect(res.status).toBe(409);
    });

    it('alternate manager may act on the manager step only', () => {
      const base = { managerApproverId: ids.manager, alternateManagerId: ids.altMgr, actorIsHr: false, approve: true };
      expect(nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: ids.altMgr, requiresHr: true }).status).toBe(LeaveRequestStatus.PENDING_HR);
      expect(nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: ids.altMgr, requiresHr: false }).status).toBe(LeaveRequestStatus.APPROVED);
      expect(() => nextDecision({ ...base, status: LeaveRequestStatus.PENDING_HR, actorId: ids.altMgr, requiresHr: true })).toThrow();
      // Requests that skip the manager step (no manager at apply time) stay HR-only.
      expect(() => nextDecision({ ...base, managerApproverId: null, status: LeaveRequestStatus.PENDING_MANAGER, actorId: ids.altMgr, requiresHr: true })).toThrow();
      expect(() => nextDecision({ ...base, status: LeaveRequestStatus.PENDING_MANAGER, actorId: ids.peer, requiresHr: true })).toThrow();
    });
  });

  describe('weekly-off override', () => {
    it('replaces the shift weekly offs only while set', async () => {
      await prisma.shiftAssignment.create({ data: { employeeId: employeeIds.exec, shiftId, effectiveFrom: new Date('2026-01-01'), createdById: ids.hrAdmin } });
      const day = new Date('2026-12-10');
      expect((await resolveShift(prisma, employeeIds.exec, regionA, day))?.weeklyOffs).toEqual([0, 6]);

      expect((await send('hrAdmin', 'patch', `/hrms/employees/${ids.exec}`, { weeklyOffsOverride: [5, 5, 2] })).status).toBe(200);
      expect((await resolveShift(prisma, employeeIds.exec, regionA, day))?.weeklyOffs).toEqual([2, 5]);

      expect((await send('hrAdmin', 'patch', `/hrms/employees/${ids.exec}`, { weeklyOffsOverride: [] })).status).toBe(200);
      expect((await resolveShift(prisma, employeeIds.exec, regionA, day))?.weeklyOffs).toEqual([0, 6]);
    });
  });

  describe('photo and documents', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

    it('the person uploads, views and removes their own photo', async () => {
      const put = await request(app)
        .put(`/api/v1/hrms/employees/${ids.exec}/photo`)
        .set('Authorization', `Bearer ${tokens.exec}`)
        .attach('photo', png, { filename: 'me.png', contentType: 'image/png' });
      expect(put.status).toBe(200);
      const got = await get('manager', `/hrms/employees/${ids.exec}/photo`);
      expect(got.status).toBe(200);
      expect(got.headers['content-type']).toMatch(/image\/png/);
      expect((await get('peer', `/hrms/employees/${ids.exec}/photo`)).status).toBe(404);
      expect((await send('peer', 'delete', `/hrms/employees/${ids.exec}/photo`)).status).not.toBe(200);

      expect((await send('exec', 'delete', `/hrms/employees/${ids.exec}/photo`)).status).toBe(204);
      expect((await get('exec', `/hrms/employees/${ids.exec}/photo`)).status).toBe(404);
    });

    it('refuses a non-image photo', async () => {
      const res = await request(app)
        .put(`/api/v1/hrms/employees/${ids.exec}/photo`)
        .set('Authorization', `Bearer ${tokens.exec}`)
        .attach('photo', Buffer.from('%PDF-1.4'), { filename: 'me.pdf', contentType: 'application/pdf' });
      expect(res.status).toBe(400);
    });

    it('the person uploads their Aadhaar and opens it through a short-lived link', async () => {
      const upload = await request(app)
        .post(`/api/v1/hrms/employees/${ids.exec}/documents`)
        .set('Authorization', `Bearer ${tokens.exec}`)
        .field('category', 'AADHAAR')
        .field('title', 'Aadhaar card')
        .attach('file', Buffer.from('%PDF-1.4 aadhaar'), { filename: 'aadhaar.pdf', contentType: 'application/pdf' });
      expect(upload.status).toBe(201);
      const documentId = upload.body.data.id as string;

      const link = await send('exec', 'post', `/hrms/employees/${ids.exec}/documents/${documentId}/link`);
      expect(link.status).toBe(200);
      expect(link.body.data.path).toMatch(/^\/files\/dl\?t=/);
      const file = await request(app).get(`/api/v1${link.body.data.path}`);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toMatch(/application\/pdf/);
      expect(Buffer.from(file.body).toString()).toBe('%PDF-1.4 aadhaar');

      expect((await send('peer', 'post', `/hrms/employees/${ids.exec}/documents/${documentId}/link`)).status).not.toBe(200);
    });
  });

  describe('resume and salary (HR only)', () => {
    it('HR saves the resume; others cannot read it', async () => {
      const res = await send('hrAdmin', 'put', `/hrms/employees/${ids.exec}/resume`, {
        technicalExpertise: ['CCTV', 'Networking', 'CCTV'],
        qualifications: [{ degree: 'B.Tech', institute: 'DTU', yearOfPassing: 2018, grade: 'A' }],
        experiences: [{ company: 'Acme Security', designation: 'Technician', fromDate: '2019-01-01', toDate: '2021-01-01' }],
        references: [{ name: 'Suresh Rao', relation: 'Former manager', phone: '9876543210' }],
      });
      expect(res.status).toBe(200);
      expect(res.body.data.technicalExpertise).toEqual(['CCTV', 'Networking']);
      expect(res.body.data.experience.previousMonths).toBe(24);
      expect(res.body.data.qualifications).toHaveLength(1);

      expect((await get('exec', `/hrms/employees/${ids.exec}/resume`)).status).toBe(403);
      expect((await get('manager', `/hrms/employees/${ids.exec}/resume`)).status).toBe(403);
      expect((await get('superAdmin', `/hrms/employees/${ids.exec}/resume`)).status).toBe(200);
    });

    it('nobody edits their own resume or salary', async () => {
      expect((await send('hrAdmin', 'put', `/hrms/employees/${ids.hrAdmin}/resume`, { technicalExpertise: [], qualifications: [], experiences: [], references: [] })).status).toBe(403);
      expect((await send('hrAdmin', 'post', `/hrms/employees/${ids.hrAdmin}/salary-revisions`, { effectiveFrom: '2026-12-01', ctcAnnual: 900000 })).status).toBe(403);
    });

    it('salary revisions are encrypted, append-only, and the latest in effect is current', async () => {
      const components = [
        { name: 'Basic', kind: 'EARNING', monthly: 20000 },
        { name: 'HRA', kind: 'EARNING', monthly: 10000 },
        { name: 'PF', kind: 'DEDUCTION', monthly: 1800 },
      ];
      const first = await send('hrAdmin', 'post', `/hrms/employees/${ids.exec}/salary-revisions`, { effectiveFrom: '2026-06-01', ctcAnnual: 400000, components: [] });
      expect(first.status).toBe(201);
      const second = await send('hrAdmin', 'post', `/hrms/employees/${ids.exec}/salary-revisions`, { effectiveFrom: '2026-12-01', ctcAnnual: 480000, components });
      expect(second.status).toBe(201);
      expect(second.body.data.salary.revisions).toHaveLength(2);
      expect(second.body.data.salary.current).toMatchObject({ ctcAnnual: 480000, monthlyGross: 30000, monthlyNet: 28200 });

      const tooMuch = await send('hrAdmin', 'post', `/hrms/employees/${ids.exec}/salary-revisions`, {
        effectiveFrom: '2026-12-01',
        ctcAnnual: 100000,
        components: [{ name: 'Basic', kind: 'EARNING', monthly: 20000 }],
      });
      expect(tooMuch.status).toBe(400);

      const rows = await prisma.employeeSalaryRevision.findMany({ where: { employeeId: employeeIds.exec } });
      for (const row of rows) {
        expect(row.ctcAnnualEnc).not.toMatch(/400000|480000/);
        expect(row.componentsEnc ?? '').not.toMatch(/Basic/);
      }
      await expect(prisma.employeeSalaryRevision.update({ where: { id: rows[0].id }, data: { note: 'edited' } })).rejects.toThrow(/append-only/);
      await expect(prisma.employeeSalaryRevision.deleteMany({ where: { id: rows[0].id } })).rejects.toThrow(/append-only/);
    });
  });

  describe('HR inputs (monthly, never edited)', () => {
    const futureMonth = () => {
      const d = new Date();
      const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 1));
      return next.toISOString().slice(0, 7);
    };

    it('HR and both managers add notes, tagged by who wrote them', async () => {
      const hr = await send('hrAdmin', 'post', `/hrms/employees/${ids.exec}/review-notes`, { period: '2026-11', category: 'PERFORMANCE', rating: 4, note: 'Closed all site tickets on time' });
      expect(hr.status).toBe(201);
      expect(hr.body.data).toMatchObject({ authorKind: 'HR', period: '2026-11' });
      const alt = await send('altMgr', 'post', `/hrms/employees/${ids.exec}/review-notes`, { period: '2026-11', category: 'BEHAVIOUR', note: 'Helpful with the new joiners' });
      expect(alt.status).toBe(201);
      expect(alt.body.data.authorKind).toBe('MANAGER');
      expect((await send('manager', 'post', `/hrms/employees/${ids.exec}/review-notes`, { period: '2026-12', category: 'GENERAL', note: 'Good month overall' })).status).toBe(201);

      const list = await get('manager', `/hrms/employees/${ids.exec}/review-notes`);
      expect(list.status).toBe(200);
      expect(list.body.data.notes).toHaveLength(3);
    });

    it('is hidden from the person and closed to peers', async () => {
      expect([403, 404]).toContain((await get('exec', `/hrms/employees/${ids.exec}/review-notes`)).status);
      expect([403, 404]).toContain((await send('exec', 'post', `/hrms/employees/${ids.exec}/review-notes`, { period: '2026-11', category: 'GENERAL', note: 'I am great' })).status);
      // Even someone holding the review permission never sees their own.
      expect((await get('manager', `/hrms/employees/${ids.manager}/review-notes`)).status).toBe(404);
      expect((await get('peer', `/hrms/employees/${ids.exec}/review-notes`)).status).toBe(403);
    });

    it('refuses a future month', async () => {
      const res = await send('hrAdmin', 'post', `/hrms/employees/${ids.exec}/review-notes`, { period: futureMonth(), category: 'GENERAL', note: 'Too early' });
      expect(res.status).toBe(400);
    });

    it('the database refuses edits and deletes', async () => {
      const note = await prisma.employeeReviewNote.findFirstOrThrow({ where: { employeeId: employeeIds.exec } });
      await expect(prisma.employeeReviewNote.update({ where: { id: note.id }, data: { note: 'rewritten' } })).rejects.toThrow(/append-only/);
      await expect(prisma.employeeReviewNote.deleteMany({ where: { id: note.id } })).rejects.toThrow(/append-only/);
    });

    it('lists people HR still owes inputs for', async () => {
      const res = await get('hrAdmin', '/hrms/review-notes/missing?period=2026-11');
      expect(res.status).toBe(200);
      const missing = (res.body.data.people as { userId: string }[]).map((p) => p.userId);
      expect(missing).toContain(ids.peer);
      expect(missing).not.toContain(ids.exec);
      expect(missing).not.toContain(ids.hrAdmin);
      expect((await get('manager', '/hrms/review-notes/missing')).status).toBe(403);
    });
  });

  describe('onboarding with the new fields', () => {
    it('creates the person with hierarchy, shift, weekly off, group and encrypted bank details', async () => {
      const email = `em-joiner-${stamp}@test.local`;
      const res = await send('hrAdmin', 'post', '/hrms/onboarding', {
        firstName: 'Asha',
        lastName: 'Verma',
        email,
        password: 'Welcome123!',
        role: Role.SITE_TEAM,
        regionId: regionA,
        joiningDate: '2026-12-01',
        reportingToId: ids.manager,
        alternateManagerId: ids.altMgr,
        coordinatorId: ids.coord,
        accountsManagerId: ids.accts,
        shiftId,
        weeklyOffsOverride: [0],
        groupIds: [groupId],
        maritalStatus: 'SINGLE',
        currentAddress: 'House 12, Sector 4',
        currentCity: 'Gurugram',
        currentState: 'Haryana',
        currentPincode: '122001',
        bankId,
        accountHolderName: 'Asha Verma',
        bankAccount: '998877665544',
        ifsc: 'HDFC0001234',
        pan: 'ABCDE1234F',
      });
      expect(res.status).toBe(201);
      const employee = res.body.data;
      expect(employee.user).toMatchObject({ firstName: 'Asha', lastName: 'Verma', name: 'Asha Verma', role: 'SITE_TEAM' });
      expect(employee).toMatchObject({ maritalStatus: 'SINGLE', currentCity: 'Gurugram', currentState: 'Haryana', currentPincode: '122001', weeklyOffsOverride: [0] });
      expect(employee.alternateManager.id).toBe(ids.altMgr);
      expect(employee.groupMemberships.map((m: { group: { id: string } }) => m.group.id)).toEqual([groupId]);

      expect(await prisma.shiftAssignment.count({ where: { employeeId: employee.id, shiftId } })).toBe(1);
      const statutory = await prisma.employeeStatutory.findUniqueOrThrow({ where: { employeeId: employee.id } });
      expect(statutory.bankId).toBe(bankId);
      expect(statutory.bankAccountEnc).toBeTruthy();
      expect(statutory.bankAccountEnc).not.toContain('998877665544');

      const audit = await prisma.activityLog.findFirst({ where: { entityId: employee.id, actorId: ids.hrAdmin }, orderBy: { createdAt: 'desc' } });
      expect(JSON.stringify(audit)).not.toContain('998877665544');
    });

    it('refuses an account number without its IFSC', async () => {
      const res = await send('hrAdmin', 'post', '/hrms/onboarding', {
        firstName: 'Half',
        email: `em-half-${stamp}@test.local`,
        password: 'Welcome123!',
        role: Role.SITE_TEAM,
        regionId: regionA,
        joiningDate: '2026-12-01',
        bankAccount: '998877665544',
      });
      expect(res.status).toBe(422);
    });
  });
});
