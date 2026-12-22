import { z } from 'zod';
import { LeaveRequestStatus, PunchSource, PunchType } from '@prisma/client';
import { prisma } from '../../../core/db/prisma';
import { AuthUser } from '../../../core/middleware/types';
import { DAY_MS } from '../_shared/time';
import { dateLabel } from '../leave/requests';

// "Recent activity" on Home: the caller's own last 30 days, newest first,
// built from the records themselves (punches, leave, leads, follow-ups,
// meetings, opportunities) so it needs no separate log.

export const activityQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(15) });

export type ActivityKind =
  | 'CLOCK_IN'
  | 'CLOCK_OUT'
  | 'LEAVE_APPLIED'
  | 'LEAVE_APPROVED'
  | 'LEAVE_REJECTED'
  | 'LEAVE_CANCELLED'
  | 'LEAVE_DECIDED_BY_ME'
  | 'LEAD_CREATED'
  | 'FOLLOW_UP_SCHEDULED'
  | 'FOLLOW_UP_DONE'
  | 'MEETING_LOGGED'
  | 'OPPORTUNITY_CREATED';

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  title: string;
  subtitle: string | null;
  at: Date;
  target: { type: 'lead' | 'leaveRequest' | 'attendance'; id: string } | null;
}

const WINDOW_DAYS = 30;
const leadName = (l: { companyName: string | null; contactName: string | null } | null) => l?.companyName || l?.contactName || 'a lead';
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });

export async function recentActivity(actor: AuthUser, limit: number): Promise<ActivityItem[]> {
  const since = new Date(Date.now() - WINDOW_DAYS * DAY_MS);
  const take = limit;
  const lead = { select: { companyName: true, contactName: true } } as const;
  const [punches, myLeave, decided, leads, followUps, followUpsDone, meetings, opportunities] = await Promise.all([
    prisma.attendancePunch.findMany({
      where: { employee: { userId: actor.id }, punchedAt: { gte: since } },
      select: { id: true, type: true, source: true, punchedAt: true, address: true, nearestGeofence: { select: { name: true } }, bypassAnywhere: true },
      orderBy: { punchedAt: 'desc' },
      take,
    }),
    prisma.leaveRequest.findMany({
      where: { employee: { userId: actor.id }, updatedAt: { gte: since } },
      select: {
        id: true, status: true, createdAt: true, fromDate: true, toDate: true, fromSession: true, toSession: true,
        managerDecidedAt: true, hrDecidedAt: true, cancelledAt: true, leaveType: { select: { name: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take,
    }),
    prisma.leaveRequest.findMany({
      where: { OR: [{ managerDecidedById: actor.id, managerDecidedAt: { gte: since } }, { hrDecidedById: actor.id, hrDecidedAt: { gte: since } }] },
      select: {
        id: true, status: true, fromDate: true, toDate: true, fromSession: true, toSession: true, managerDecidedById: true, managerDecidedAt: true, hrDecidedById: true, hrDecidedAt: true,
        leaveType: { select: { name: true } }, employee: { select: { user: { select: { name: true } } } },
      },
      take,
    }),
    prisma.lead.findMany({ where: { createdBy: actor.id, createdAt: { gte: since } }, select: { id: true, companyName: true, contactName: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take }),
    prisma.leadFollowUp.findMany({ where: { createdBy: actor.id, createdAt: { gte: since } }, select: { id: true, leadId: true, note: true, channel: true, nextActionAt: true, createdAt: true, lead }, orderBy: { createdAt: 'desc' }, take }),
    prisma.leadFollowUp.findMany({ where: { createdBy: actor.id, completedAt: { gte: since } }, select: { id: true, leadId: true, note: true, completedAt: true, lead }, orderBy: { completedAt: 'desc' }, take }),
    prisma.leadMeeting.findMany({ where: { createdBy: actor.id, createdAt: { gte: since } }, select: { id: true, leadId: true, note: true, createdAt: true, lead }, orderBy: { createdAt: 'desc' }, take }),
    prisma.opportunity.findMany({ where: { createdBy: actor.id, createdAt: { gte: since } }, select: { id: true, leadId: true, value: true, createdAt: true, lead }, orderBy: { createdAt: 'desc' }, take }),
  ]);

  const items: ActivityItem[] = [];
  for (const p of punches) {
    const where = p.nearestGeofence?.name ?? p.address?.split(',').slice(0, 2).join(',') ?? null;
    items.push({
      id: `punch-${p.id}`,
      kind: p.type === PunchType.IN ? 'CLOCK_IN' : 'CLOCK_OUT',
      title: p.type === PunchType.IN ? 'Clocked in' : p.source === PunchSource.SYSTEM ? 'Clocked out automatically' : 'Clocked out',
      subtitle: p.source === PunchSource.SYSTEM ? 'You forgot to clock out' : [p.bypassAnywhere ? 'Remote' : null, where].filter(Boolean).join(' · ') || null,
      at: p.punchedAt,
      target: { type: 'attendance', id: p.id },
    });
  }
  for (const r of myLeave) {
    const label = dateLabel(r);
    const target = { type: 'leaveRequest' as const, id: r.id };
    if (r.createdAt >= since) items.push({ id: `leave-${r.id}-applied`, kind: 'LEAVE_APPLIED', title: `Applied for ${r.leaveType.name}`, subtitle: label, at: r.createdAt, target });
    const decidedAt = r.hrDecidedAt ?? r.managerDecidedAt;
    if (r.status === LeaveRequestStatus.APPROVED && decidedAt) items.push({ id: `leave-${r.id}-ok`, kind: 'LEAVE_APPROVED', title: `${r.leaveType.name} approved`, subtitle: label, at: decidedAt, target });
    if (r.status === LeaveRequestStatus.REJECTED && decidedAt) items.push({ id: `leave-${r.id}-no`, kind: 'LEAVE_REJECTED', title: `${r.leaveType.name} rejected`, subtitle: label, at: decidedAt, target });
    if (r.status === LeaveRequestStatus.CANCELLED && r.cancelledAt) items.push({ id: `leave-${r.id}-x`, kind: 'LEAVE_CANCELLED', title: `${r.leaveType.name} cancelled`, subtitle: label, at: r.cancelledAt, target });
  }
  for (const r of decided) {
    const asHr = r.hrDecidedById === actor.id && r.hrDecidedAt;
    const at = (asHr ? r.hrDecidedAt : r.managerDecidedAt)!;
    const verb = r.status === LeaveRequestStatus.REJECTED ? 'rejected' : 'approved';
    items.push({
      id: `decided-${r.id}`,
      kind: 'LEAVE_DECIDED_BY_ME',
      title: `You ${verb} ${r.employee.user.name}'s ${r.leaveType.name}`,
      subtitle: dateLabel(r),
      at,
      target: { type: 'leaveRequest', id: r.id },
    });
  }
  for (const l of leads) items.push({ id: `lead-${l.id}`, kind: 'LEAD_CREATED', title: `Created lead · ${leadName(l)}`, subtitle: null, at: l.createdAt, target: { type: 'lead', id: l.id } });
  for (const f of followUps) {
    items.push({
      id: `fu-${f.id}`,
      kind: 'FOLLOW_UP_SCHEDULED',
      title: `Follow-up (${f.channel}) · ${leadName(f.lead)}`,
      subtitle: f.note || null,
      at: f.createdAt,
      target: { type: 'lead', id: f.leadId },
    });
  }
  for (const f of followUpsDone) {
    items.push({ id: `fu-done-${f.id}`, kind: 'FOLLOW_UP_DONE', title: `Follow-up done · ${leadName(f.lead)}`, subtitle: f.note || null, at: f.completedAt!, target: { type: 'lead', id: f.leadId } });
  }
  for (const m of meetings) items.push({ id: `mtg-${m.id}`, kind: 'MEETING_LOGGED', title: `Logged a meeting · ${leadName(m.lead)}`, subtitle: m.note || null, at: m.createdAt, target: { type: 'lead', id: m.leadId } });
  for (const o of opportunities) {
    items.push({ id: `opp-${o.id}`, kind: 'OPPORTUNITY_CREATED', title: `Opportunity · ${leadName(o.lead)}`, subtitle: inr.format(Number(o.value)), at: o.createdAt, target: { type: 'lead', id: o.leadId } });
  }
  return items.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
}
