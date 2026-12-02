import { clock, identifier, label, quantity, requireCondition, requireItem, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator, type Role } from '../turnover/handoff.js'

export type Audience = 'organizer' | 'logistics' | 'facilities' | 'gate' | 'public'
export type NoticeKind = 'scheduled' | 'revised' | 'cancelled' | 'released' | 'admissions-open' |
  'admissions-held' | 'admissions-restored' | 'admissions-closed' | 'revision-proposed' | 'revision-failed'

export interface Notice {
  id: string
  version: number
  eventId: string
  eventRevision: number
  kind: NoticeKind
  zoneId: string
  title: string
  minute: number
  publicStart: number
  publicEnd: number
  text: string
  targets: Audience[]
  // Only an effective notice describes the timetable that gates and the public must follow.
  effective: boolean
  candidateId: string | null
  candidateVersion: number | null
  deadline: number | null
}

export interface Newsletter {
  candidateId?: string
  candidateVersion?: number
  deadline?: number | null
  // A proposed or failed notice describes the candidate timetable, not the live one.
  eventRevision?: number
  publicHours?: { start: number; end: number }
}

export interface Delivery {
  id: string
  noticeId: string
  audience: Exclude<Audience, 'public'>
  acknowledgedAt: number | null
  acknowledgedBy: string | null
}

const targets: Record<NoticeKind, Audience[]> = {
  scheduled: ['organizer', 'logistics', 'gate', 'public'],
  revised: ['organizer', 'logistics', 'facilities', 'gate', 'public'],
  cancelled: ['organizer', 'logistics', 'facilities', 'gate', 'public'],
  released: ['logistics', 'gate'],
  'admissions-open': ['organizer', 'gate', 'public'],
  'admissions-held': ['organizer', 'gate', 'public'],
  'admissions-restored': ['organizer', 'gate', 'public'],
  'admissions-closed': ['gate', 'public'],
  'revision-proposed': ['organizer', 'logistics', 'facilities', 'gate', 'public'],
  'revision-failed': ['organizer', 'logistics', 'facilities', 'gate', 'public'],
}

const effectiveKinds: readonly NoticeKind[] = ['scheduled', 'revised', 'cancelled', 'released',
  'admissions-open', 'admissions-held', 'admissions-restored', 'admissions-closed']

export function notice(event: ScheduledEvent, version: number, kind: NoticeKind,
  minute: number, text: string, extra: Newsletter = {}): { bulletin: Notice; deliveries: Delivery[] } {
  // Bulletins are append-only: the identifier includes the transaction version so a repeated
  // dispatch can never overwrite an earlier public announcement.
  const id = 'n' + version + '-' + kind
  const audience = targets[kind]
  const publicHours = extra.publicHours ?? event.publicHours
  const bulletin: Notice = {
    id, version, eventId: event.id, eventRevision: extra.eventRevision ?? event.revision, kind,
    zoneId: event.zoneId, title: event.title, minute: clock(minute), publicStart: publicHours.start,
    publicEnd: publicHours.end, text: label(text), targets: [...audience],
    effective: effectiveKinds.includes(kind), candidateId: extra.candidateId ?? null,
    candidateVersion: extra.candidateVersion ?? null, deadline: extra.deadline ?? null,
  }
  const deliveries: Delivery[] = []
  for (const target of audience) {
    if (target !== 'public') deliveries.push({
      id: id + '-' + target, noticeId: id, audience: target, acknowledgedAt: null, acknowledgedBy: null,
    })
  }
  return { bulletin, deliveries }
}

export function acknowledge(deliveries: Map<string, Delivery>, bulletins: Map<string, Notice>, id: string,
  actor: Operator, minute: number): Delivery {
  const delivery = requireItem(deliveries, identifier(id), 'Delivery')
  const source = requireItem(bulletins, delivery.noticeId, 'Notice')
  roleIs(actor, delivery.audience satisfies Role)
  requireCondition(clock(minute) >= source.minute, 'OUT_OF_ORDER', 'Cannot acknowledge before dispatch')
  requireCondition(delivery.acknowledgedAt === null, 'ACK_ALREADY_RECORDED', 'Delivery was already acknowledged')
  return { ...delivery, acknowledgedAt: minute, acknowledgedBy: actor.id }
}

export function publicNotices(notices: Iterable<Notice>, after: number, max: number) {
  quantity(after, 'after', 0, Number.MAX_SAFE_INTEGER)
  quantity(max, 'limit', 1, 500)
  return [...notices].filter(notice => notice.targets.includes('public') && notice.version > after)
    .sort((a, b) => a.version - b.version || textCompare(a.id, b.id)).slice(0, max)
    .map(({ id, version, eventId, eventRevision, kind, zoneId, title, minute, publicStart, publicEnd, text,
      effective, candidateId, candidateVersion, deadline }) =>
      ({ id, version, eventId, eventRevision, kind, zoneId, title, minute, publicStart, publicEnd, text,
        effective, candidateId, candidateVersion, deadline }))
}

export function inbox(deliveries: Iterable<Delivery>, notices: Map<string, Notice>, actor: Operator, event?: string) {
  roleIs(actor, 'organizer', 'logistics', 'facilities', 'gate')
  if (event) identifier(event)
  return [...deliveries].filter(item => item.audience === actor.role)
    .map(delivery => ({ delivery, notice: requireItem(notices, delivery.noticeId, 'Notice') }))
    .filter(row => !event || row.notice.eventId === event)
    .sort((a, b) => a.notice.version - b.notice.version || textCompare(a.delivery.id, b.delivery.id))
}
