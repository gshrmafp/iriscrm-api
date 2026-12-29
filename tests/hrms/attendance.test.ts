import fs from 'fs';
import request from 'supertest';
import { AttendanceStatus, PunchSource, PunchType, Role, Shift } from '@prisma/client';
import { createApp } from '../../src/app';
import { prisma } from '../../src/core/db/prisma';
import { storage } from '../../src/core/storage';
import { localPathFor } from '../../src/core/storage/localDiskStorage';
import { createTestRegion, createTestUser, ensureRolePermissionsSeeded } from '../helpers';
import { formatDistance, haversineMeters, nearestFence } from '../../src/modules/hrms/_shared/geo';
import { addDays, localDateTimeToUtc, todayInHrTimezone } from '../../src/modules/hrms/_shared/time';
import { computeDay, recomputeDay } from '../../src/modules/hrms/attendance/compute';
import { workDateForIn } from '../../src/modules/hrms/attendance/punch';
import { closeOutOpenDays, finalizeDays, purgeOldSelfies, sendPunchOutReminders } from '../../src/jobs/attendance';
import { geoService } from '../../src/modules/geo/service';

const app = createApp();
const OFFICE = { latitude: 28.4595, longitude: 77.0266 };
const FAR = { latitude: 28.4595, longitude: 77.0466 }; // ~1.96 km east
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(400, 1)]);

async function login(email: string, password = 'TestPass123!') {
  const res = await request(app).post('/api/v1/auth/login').send({ email, password });
  return res.body.data?.accessToken as string;
}

const shift = (over: Partial<Shift> = {}): Shift => ({
  id: 'shift_test',
  name: 'Test',
  startMinute: 570,
  endMinute: 1110,
  graceMinutes: 15,
  halfDayMinutes: 240,
  fullDayMinutes: 480,
  weeklyOffs: [0],
  autoCheckoutAfterMinutes: 240,
  reminderBeforeEndMinutes: 0,
  isOrgDefault: false,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

describe('attendance — pure rules', () => {
  const wednesday = new Date('2026-12-02T00:00:00Z');
  const sunday = new Date('2026-12-06T00:00:00Z');
  const at = (date: Date, minute: number) => localDateTimeToUtc(date, minute);
  const p = (type: PunchType, date: Date, minute: number, source: PunchSource = PunchSource.MOBILE) => ({ type, source, punchedAt: at(date, minute) });

  it('formats distances in m below a kilometre and km above', () => {
    expect(formatDistance(84)).toBe('84 m');
    expect(formatDistance(417, true)).toBe('420 m');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(32830, true)).toBe('32.8 km');
    expect(formatDistance(150_000)).toBe('150 km');
    expect(formatDistance(12_411_400, true)).toBe('12,411 km');
  });

  it('measures distance and picks the fence the point is inside', () => {
    const d = haversineMeters(OFFICE, FAR);
    expect(d).toBeGreaterThan(1940);
    expect(d).toBeLessThan(1975);
    const fences = [
      { id: 'a', name: 'A', radiusM: 100, ...FAR },
      { id: 'b', name: 'B', radiusM: 200, ...OFFICE },
    ];
    expect(nearestFence(OFFICE, fences)?.fence.id).toBe('b');
    expect(nearestFence({ latitude: 28.46, longitude: 77.04 }, fences)?.inside).toBe(false);
  });

  it('converts IST wall time to UTC', () => {
    expect(at(wednesday, 570).toISOString()).toBe('2026-12-02T04:00:00.000Z'); // 09:30 IST
    expect(at(wednesday, 1440 + 360).toISOString()).toBe('2026-12-03T00:30:00.000Z'); // 06:00 next day
  });

  it('on time → PRESENT, after grace → LATE, short days → HALF_DAY / ABSENT', () => {
    const s = shift();
    expect(computeDay({ workDate: wednesday, shift: s, punches: [p('IN', wednesday, 580), p('OUT', wednesday, 1120)] })).toMatchObject({
      status: AttendanceStatus.PRESENT,
      workedMinutes: 540,
      lateMinutes: 0,
    });
    expect(computeDay({ workDate: wednesday, shift: s, punches: [p('IN', wednesday, 600), p('OUT', wednesday, 1110)] })).toMatchObject({
      status: AttendanceStatus.LATE,
      lateMinutes: 30,
    });
    expect(computeDay({ workDate: wednesday, shift: s, punches: [p('IN', wednesday, 570), p('OUT', wednesday, 870)] }).status).toBe(AttendanceStatus.HALF_DAY);
    expect(computeDay({ workDate: wednesday, shift: s, punches: [p('IN', wednesday, 570), p('OUT', wednesday, 670)] }).status).toBe(AttendanceStatus.ABSENT);
  });

  it('sums several pairs; a system punch-out counts 0 and means MISSED_PUNCH', () => {
    const s = shift();
    const multi = computeDay({
      workDate: wednesday,
      shift: s,
      punches: [p('IN', wednesday, 570), p('OUT', wednesday, 780), p('IN', wednesday, 840), p('OUT', wednesday, 1140)],
    });
    expect(multi).toMatchObject({ workedMinutes: 510, status: AttendanceStatus.PRESENT });
    const missed = computeDay({ workDate: wednesday, shift: s, punches: [p('IN', wednesday, 570), p('OUT', wednesday, 1350, PunchSource.SYSTEM)] });
    expect(missed).toMatchObject({ status: AttendanceStatus.MISSED_PUNCH, workedMinutes: 0, autoClosed: true });
  });

  it('weekly off: no punches → WEEKLY_OFF; punches → PRESENT, never late', () => {
    const s = shift();
    expect(computeDay({ workDate: sunday, shift: s, punches: [] }).status).toBe(AttendanceStatus.WEEKLY_OFF);
    expect(computeDay({ workDate: wednesday, shift: s, punches: [] }).status).toBe(AttendanceStatus.ABSENT);
    expect(computeDay({ workDate: sunday, shift: s, punches: [p('IN', sunday, 700), p('OUT', sunday, 900)] })).toMatchObject({
      status: AttendanceStatus.PRESENT,
      lateMinutes: 0,
    });
  });

  it('an open pair is provisional (PRESENT/LATE)', () => {
    expect(computeDay({ workDate: wednesday, shift: shift(), punches: [p('IN', wednesday, 620)] })).toMatchObject({
      status: AttendanceStatus.LATE,
      hasOpenPunch: true,
    });
  });
});

describe('attendance — API', () => {
  let regionA: string;
  let regionB: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {}; // user ids (EMP…)
  const emp: Record<string, string> = {}; // employee ids
  const stamp = Date.now().toString(36);
  const shiftIds: string[] = [];

  // Never call the real geocoder from tests.
  const reverseGeocode = jest.spyOn(geoService, 'reverseGeocode').mockResolvedValue({ address: 'Sector 44, Gurugram, Haryana, India' });

  beforeAll(async () => {
    await ensureRolePermissionsSeeded();
    regionA = (await createTestRegion('ATA')).id;
    regionB = (await createTestRegion('ATB')).id;
    const make = async (key: string, role: Role, regionId: string, reportingToId?: string) => {
      const { user } = await createTestUser(role, regionId, `at-${key}`);
      if (reportingToId) await prisma.user.update({ where: { id: user.id }, data: { reportingToId } });
      ids[key] = user.id;
      emp[key] = (await prisma.employee.findUniqueOrThrow({ where: { userId: user.id } })).id;
      tokens[key] = await login(user.email);
    };
    await make('superAdmin', Role.SUPER_ADMIN, regionA);
    await make('hrAdmin', Role.HR_ADMIN, regionA);
    await make('manager', Role.SALES_MANAGER, regionA);
    await make('exec', Role.SALES_EXECUTIVE, regionA, ids.manager);
    await make('peer', Role.SALES_EXECUTIVE, regionA);
    await make('field', Role.SALES_EXECUTIVE, regionA);
    await make('jobs', Role.SALES_EXECUTIVE, regionA);
    await make('execB', Role.SALES_EXECUTIVE, regionB);
  });

  afterAll(async () => {
    const userIds = Object.values(ids);
    const punches = await prisma.attendancePunch.findMany({ where: { employee: { userId: { in: userIds } } }, select: { selfieStorageKey: true } });
    for (const p of punches) if (p.selfieStorageKey) await storage.delete(p.selfieStorageKey);
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.activityLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { reportingToId: null } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.geofence.deleteMany({ where: { regionId: { in: [regionA, regionB] } } });
    await prisma.shift.deleteMany({ where: { id: { in: shiftIds } } });
    await prisma.region.deleteMany({ where: { id: { in: [regionA, regionB] } } });
    await prisma.$disconnect();
  });

  const get = (who: string, url: string) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  const send = (who: string, method: 'post' | 'patch' | 'put', url: string, body: object) =>
    request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).send(body);
  let keySeq = 0;
  const punchReq = (
    who: string,
    type: 'IN' | 'OUT',
    where = OFFICE,
    opts: { accuracyM?: number; isMocked?: boolean; key?: string; selfie?: Buffer | null; contentType?: string } = {},
  ) => {
    const r = request(app)
      .post('/api/v1/hrms/attendance/punch')
      .set('Authorization', `Bearer ${tokens[who]}`)
      .field('type', type)
      .field('source', 'WEB')
      .field('latitude', String(where.latitude))
      .field('longitude', String(where.longitude))
      .field('accuracyM', String(opts.accuracyM ?? 15))
      .field('isMocked', String(opts.isMocked ?? false))
      .field('idempotencyKey', opts.key ?? `${stamp}-${who}-${++keySeq}`);
    return opts.selfie === null ? r : r.attach('selfie', opts.selfie ?? JPEG, { filename: 'selfie.jpg', contentType: opts.contentType ?? 'image/jpeg' });
  };

  describe('geofences', () => {
    it('HR creates an office geofence in their branch, not in another', async () => {
      const res = await send('hrAdmin', 'post', '/hrms/geofences', { regionId: regionA, name: 'Gurugram Office', radiusM: 200, ...OFFICE });
      expect(res.status).toBe(201);
      expect(res.body.data.latitude).toBeCloseTo(OFFICE.latitude, 5);
      expect((await send('hrAdmin', 'post', '/hrms/geofences', { regionId: regionB, name: 'B', radiusM: 200, ...OFFICE })).status).toBe(403);
      expect((await send('exec', 'post', '/hrms/geofences', { regionId: regionA, name: 'X', radiusM: 200, ...OFFICE })).status).toBe(403);
      expect((await send('hrAdmin', 'post', '/hrms/geofences', { regionId: regionA, name: 'Tiny', radiusM: 10, ...OFFICE })).status).toBe(422);
    });
  });

  describe('punching', () => {
    let firstPunchId: string;

    it('me/today shows the next action and allowed geofences', async () => {
      const res = await get('exec', '/hrms/attendance/me/today');
      expect(res.status).toBe(200);
      expect(res.body.data.nextAction).toBe('IN');
      expect(res.body.data.fences.map((f: { name: string }) => f.name)).toContain('Gurugram Office');
      expect(res.body.data.maxAccuracyM).toBe(100);
    });

    it('accepts a punch-in inside the geofence, then blocks a second punch-in', async () => {
      const res = await punchReq('exec', 'IN');
      expect(res.status).toBe(201);
      expect(res.body.data.punch).toMatchObject({ type: 'IN', withinGeofence: true, hasSelfie: true });
      expect(res.body.data.day.hasOpenPunch).toBe(true);
      firstPunchId = res.body.data.punch.id;
      const again = await punchReq('exec', 'IN');
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('ALREADY_PUNCHED_IN');
    });

    it('a retry with the same idempotency key returns the original punch (one row, one file)', async () => {
      const key = `${stamp}-retry`;
      const first = await punchReq('exec', 'OUT', OFFICE, { key });
      expect(first.status).toBe(201);
      const retry = await punchReq('exec', 'OUT', OFFICE, { key });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(true);
      expect(retry.body.data.punch.id).toBe(first.body.data.punch.id);
      expect(await prisma.attendancePunch.count({ where: { employeeId: emp.exec, idempotencyKey: key } })).toBe(1);
      const outAgain = await punchReq('exec', 'OUT');
      expect(outAgain.status).toBe(409);
      expect(outAgain.body.error.code).toBe('NOT_PUNCHED_IN');
    });

    it('blocks punches outside the geofence with the distance and office name', async () => {
      const res = await punchReq('peer', 'IN', FAR);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('OUTSIDE_GEOFENCE');
      expect(res.body.error.message).toBe('You are 2.0 km from Gurugram Office. Punching is allowed within 200 m.');
      expect(res.body.error.details.radiusM).toBe(200);
    });

    it('rejects poor accuracy, mock locations and bad or missing selfies', async () => {
      const inaccurate = await punchReq('peer', 'IN', OFFICE, { accuracyM: 250 });
      expect(inaccurate.status).toBe(422);
      expect(inaccurate.body.error.code).toBe('LOCATION_TOO_INACCURATE');
      const mocked = await punchReq('peer', 'IN', OFFICE, { isMocked: true });
      expect(mocked.status).toBe(422);
      expect(mocked.body.error.code).toBe('MOCK_LOCATION_DETECTED');
      expect((await punchReq('peer', 'IN', OFFICE, { selfie: null })).status).toBe(400);
      expect((await punchReq('peer', 'IN', OFFICE, { selfie: PNG, contentType: 'image/jpeg' })).status).toBe(400);
      expect(await prisma.attendancePunch.count({ where: { employeeId: emp.peer } })).toBe(0);
    });

    it('two punch-ins at the same moment: exactly one succeeds', async () => {
      const [a, b] = await Promise.all([punchReq('peer', 'IN'), punchReq('peer', 'IN')]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(await prisma.attendancePunch.count({ where: { employeeId: emp.peer } })).toBe(1);
    });

    it('field staff marked "punch from anywhere" can punch outside, and it is flagged', async () => {
      const settings = await send('hrAdmin', 'patch', `/hrms/attendance/employees/${ids.field}/settings`, { punchAnywhere: true });
      expect(settings.status).toBe(200);
      expect(settings.body.data.punchAnywhere).toBe(true);
      const res = await punchReq('field', 'IN', FAR);
      expect(res.status).toBe(201);
      expect(res.body.data.punch).toMatchObject({ withinGeofence: false, bypassAnywhere: true });
      expect(res.body.data.punch.distanceM).toBeGreaterThan(1900);
    });

    it('explains when no geofence is set up for the branch', async () => {
      const res = await punchReq('execB', 'IN');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('NO_GEOFENCE_CONFIGURED');
    });

    it('stores a readable address after the punch, without holding it up', async () => {
      const punch = await prisma.attendancePunch.findUniqueOrThrow({ where: { id: firstPunchId } });
      expect(punch.address).toBe('Sector 44, Gurugram, Haryana, India');
      // A failing lookup must not fail the punch.
      reverseGeocode.mockRejectedValueOnce(new Error('nominatim down'));
      const res = await punchReq('manager', 'IN');
      expect(res.status).toBe(201);
      await new Promise((r) => setTimeout(r, 50));
      expect((await prisma.attendancePunch.findUniqueOrThrow({ where: { id: res.body.data.punch.id } })).address).toBeNull();
      expect((await punchReq('manager', 'OUT')).status).toBe(201);
    });

    it('me/punches lists only my own punches, for at most 62 days', async () => {
      const today = todayInHrTimezone().toISOString().slice(0, 10);
      const mine = await get('exec', `/hrms/attendance/me/punches?from=${today}&to=${today}`);
      expect(mine.status).toBe(200);
      expect(mine.body.data.length).toBeGreaterThan(0);
      expect(new Set(mine.body.data.map((p: { employeeId: string }) => p.employeeId))).toEqual(new Set([emp.exec]));
      expect(mine.body.data[0]).toHaveProperty('address');
      const tooLong = await get('exec', `/hrms/attendance/me/punches?from=2026-01-01&to=${today}`);
      expect(tooLong.status).toBe(400);
    });

    it('selfies are visible to the employee and their manager, not to peers', async () => {
      expect((await get('exec', `/hrms/attendance/punches/${firstPunchId}/selfie`)).status).toBe(200);
      expect((await get('manager', `/hrms/attendance/punches/${firstPunchId}/selfie`)).status).toBe(200);
      expect((await get('peer', `/hrms/attendance/punches/${firstPunchId}/selfie`)).status).toBe(403);
    });
  });

  describe('team views', () => {
    it('the board and day lists are scoped', async () => {
      const board = await get('manager', '/hrms/attendance/board');
      expect(board.status).toBe(200);
      const people = board.body.data.rows.map((r: { employee: { userId: string } }) => r.employee.userId);
      expect(people).toContain(ids.exec);
      expect(people).not.toContain(ids.peer);
      expect((await get('exec', '/hrms/attendance/board')).status).toBe(403);
      expect((await get('manager', `/hrms/attendance/employees/${ids.execB}/days`)).status).toBe(404);
      const hrBoard = await get('hrAdmin', '/hrms/attendance/board');
      expect(hrBoard.body.data.rows.map((r: { employee: { userId: string } }) => r.employee.userId)).not.toContain(ids.execB);
    });

    it('exports CSV for the chosen range', async () => {
      const today = todayInHrTimezone().toISOString().slice(0, 10);
      const res = await get('hrAdmin', `/hrms/attendance/export.csv?from=${today}&to=${today}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.text.split('\n')[0]).toContain('Employee code');
      expect(res.text).toContain(ids.exec);
    });
  });

  describe('regularization', () => {
    const yesterday = addDays(todayInHrTimezone(), -1);
    const body = (reason = 'Forgot to punch, was at the client site') => ({
      workDate: yesterday.toISOString().slice(0, 10),
      requestedInAt: localDateTimeToUtc(yesterday, 570).toISOString(),
      requestedOutAt: localDateTimeToUtc(yesterday, 1110).toISOString(),
      reason,
    });
    let requestId: string;

    it('goes to the reporting manager; only one pending per day', async () => {
      const res = await send('exec', 'post', '/hrms/regularizations', body());
      expect(res.status).toBe(201);
      expect(res.body.data.approverUserId).toBe(ids.manager);
      requestId = res.body.data.id;
      expect((await send('exec', 'post', '/hrms/regularizations', body())).status).toBe(409);
    });

    it('only the approver (or HR) decides, never the employee', async () => {
      expect((await send('exec', 'post', `/hrms/regularizations/${requestId}/approve`, {})).status).toBe(403);
      expect((await send('peer', 'post', `/hrms/regularizations/${requestId}/approve`, {})).status).toBe(403);
      const inbox = await get('manager', '/hrms/regularizations/inbox');
      expect(inbox.body.data.map((r: { id: string }) => r.id)).toContain(requestId);
      const approved = await send('manager', 'post', `/hrms/regularizations/${requestId}/approve`, { remark: 'OK' });
      expect(approved.status).toBe(200);
      const day = await prisma.attendanceDay.findUniqueOrThrow({ where: { employeeId_workDate: { employeeId: emp.exec, workDate: yesterday } } });
      expect(day).toMatchObject({ status: AttendanceStatus.REGULARIZED, workedMinutes: 540 });
    });

    it('without a manager the request goes to HR', async () => {
      const res = await send('peer', 'post', '/hrms/regularizations', body('Phone battery died'));
      expect(res.status).toBe(201);
      expect(res.body.data.approverUserId).toBeNull();
      const inbox = await get('hrAdmin', '/hrms/regularizations/inbox');
      expect(inbox.body.data.map((r: { id: string }) => r.id)).toContain(res.body.data.id);
      expect((await send('hrAdmin', 'post', `/hrms/regularizations/${res.body.data.id}/reject`, { remark: 'Please punch next time' })).status).toBe(200);
      expect((await get('peer', '/hrms/regularizations/mine')).body.data[0]).toMatchObject({ status: 'REJECTED', decidedByName: expect.any(String) });
    });
  });

  describe('shifts', () => {
    it('an overnight punch at 02:00 belongs to the previous work date', async () => {
      const created = await send('hrAdmin', 'post', '/hrms/shifts', { name: `Night ${stamp}`, startMinute: 1320, endMinute: 360 });
      expect(created.status).toBe(201);
      shiftIds.push(created.body.data.id);
      const today = todayInHrTimezone();
      const assigned = await send('hrAdmin', 'post', '/hrms/shifts/assignments', {
        employeeIds: [ids.jobs],
        shiftId: created.body.data.id,
        effectiveFrom: addDays(today, -7).toISOString().slice(0, 10),
      });
      expect(assigned.status).toBe(200);
      expect(await workDateForIn(prisma, emp.jobs, regionA, localDateTimeToUtc(today, 120))).toEqual(addDays(today, -1));
      expect(await workDateForIn(prisma, emp.jobs, regionA, localDateTimeToUtc(today, 720))).toEqual(today);
      // Back to the day shift for the job tests below.
      await prisma.shiftAssignment.deleteMany({ where: { employeeId: emp.jobs } });
    });
  });

  describe('jobs', () => {
    const today = todayInHrTimezone();
    const twoDaysAgo = addDays(today, -2);

    it('close-out adds a system punch-out for a forgotten punch (MISSED_PUNCH), once', async () => {
      await prisma.attendancePunch.create({
        data: { employeeId: emp.jobs, type: 'IN', source: 'MOBILE', punchedAt: localDateTimeToUtc(twoDaysAgo, 570), workDate: twoDaysAgo, idempotencyKey: `${stamp}-job-in` },
      });
      await recomputeDay(prisma, emp.jobs, twoDaysAgo);
      const first = await closeOutOpenDays(new Date(), { employeeIds: [emp.jobs] });
      expect(first.closed).toBe(1);
      const day = await prisma.attendanceDay.findUniqueOrThrow({ where: { employeeId_workDate: { employeeId: emp.jobs, workDate: twoDaysAgo } } });
      expect(day).toMatchObject({ status: AttendanceStatus.MISSED_PUNCH, autoClosed: true, hasOpenPunch: false });
      expect((await closeOutOpenDays(new Date(), { employeeIds: [emp.jobs] })).closed).toBe(0);
    });

    it('finalize marks days nobody punched as ABSENT or WEEKLY_OFF', async () => {
      const res = await finalizeDays(new Date(), 1, { employeeIds: [emp.jobs] });
      expect(res.created).toBe(1);
      const day = await prisma.attendanceDay.findUniqueOrThrow({ where: { employeeId_workDate: { employeeId: emp.jobs, workDate: addDays(today, -1) } } });
      expect([AttendanceStatus.ABSENT, AttendanceStatus.WEEKLY_OFF]).toContain(day.status);
      expect((await finalizeDays(new Date(), 1, { employeeIds: [emp.jobs] })).created).toBe(0);
    });

    it('sends the punch-out reminder once at shift end', async () => {
      await prisma.attendancePunch.create({
        data: { employeeId: emp.jobs, type: 'IN', source: 'MOBILE', punchedAt: localDateTimeToUtc(today, 560), workDate: today, idempotencyKey: `${stamp}-job-today` },
      });
      const day = await recomputeDay(prisma, emp.jobs, today);
      const atShiftEnd = new Date(day.shiftEndAt!.getTime() + 5 * 60_000);
      expect((await sendPunchOutReminders(atShiftEnd, { employeeIds: [emp.jobs] })).sent).toBe(1);
      expect((await sendPunchOutReminders(atShiftEnd, { employeeIds: [emp.jobs] })).sent).toBe(0);
    });

    it('purges selfies past retention but keeps the punch', async () => {
      const punch = await prisma.attendancePunch.findFirstOrThrow({ where: { employeeId: emp.exec, selfieStorageKey: { not: null } } });
      const file = localPathFor(punch.selfieStorageKey!);
      expect(fs.existsSync(file)).toBe(true);
      await prisma.attendancePunch.update({ where: { id: punch.id }, data: { createdAt: addDays(new Date(), -100) } });
      expect((await purgeOldSelfies(new Date(), 500, { employeeIds: [emp.exec] })).purged).toBe(1);
      const after = await prisma.attendancePunch.findUniqueOrThrow({ where: { id: punch.id } });
      expect(after.selfieStorageKey).toBeNull();
      expect(after.selfiePurgedAt).not.toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    });
  });
});
