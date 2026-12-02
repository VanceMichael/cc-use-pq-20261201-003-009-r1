import { clock, identifier, label, requireCondition, textCompare } from '../domain.js'
import type { Agenda, EventProposal, ResourceClaim, ScheduledEvent } from './agenda.js'

export const reasons = ['public-change', 'department-request', 'safety', 'external'] as const
export type Reason = typeof reasons[number]
export const departments = ['logistics', 'facilities', 'gate'] as const
export type Department = typeof departments[number]
export const confirmationRoles = ['organizer', ...departments] as const
export type ConfirmationRole = typeof confirmationRoles[number]

export interface Confirmation {
  department: ConfirmationRole
  actor: string
  minute: number
}

export interface CandidateDraft {
  id: string
  eventId: string
  revision: number
  proposal: EventProposal
  reason: Reason
  note: string
  departments: Department[]
  waitMinutes: number
  createdBy: string
}

export interface Candidate extends CandidateDraft {
  version: number
  state: 'preparing' | 'confirmed' | 'activated' | 'failed' | 'withdrawn'
  createdAt: number
  confirmations: Confirmation[]
  confirmedAt: number | null
  confirmedVersion: number | null
  deadline: number | null
  claims: ResourceClaim[]
  failure: { code: string; message: string; minute: number } | null
  activatedAt: number | null
}

export interface CandidateSpec {
  proposal: EventProposal
  revision: number
  reason: Reason
  note: string
  departments: Department[]
  waitMinutes: number
}

export function draft(id: string, eventId: string, actor: string, spec: CandidateSpec): CandidateDraft {
  return {
    id: identifier(id), eventId: identifier(eventId), revision: spec.revision, proposal: spec.proposal,
    reason: spec.reason, note: label(spec.note), departments: [...spec.departments].sort() as Department[],
    waitMinutes: spec.waitMinutes, createdBy: identifier(actor),
  }
}

const timetable = (proposal: EventProposal) => JSON.stringify([
  proposal.setup, proposal.publicHours, proposal.teardown, proposal.audienceLimit, proposal.crew, proposal.watts,
])

function validate(value: CandidateDraft, old: ScheduledEvent, agenda: Agenda): EventProposal {
  const proposal = agenda.proposal(value.proposal)
  requireCondition(proposal.id === old.id && old.state === 'scheduled', 'BAD_EVENT', 'Event is not scheduled')
  requireCondition(value.revision === old.revision, 'STALE_EVENT',
    'The candidate was prepared against an older event revision', { revision: old.revision })
  requireCondition(proposal.organizerId === old.organizerId, 'OWNER_LOCKED', 'Organizer cannot be reassigned')
  requireCondition(proposal.zoneId === old.zoneId, 'ZONE_CHANGE', 'An expedited revision cannot change the zone')
  requireCondition(proposal.title === old.title && proposal.kind === old.kind && proposal.zoneId === old.zoneId,
    'EVENT_MISMATCH', 'Expedited content must describe the same activity')
  requireCondition(reasons.includes(value.reason), 'BAD_REASON', 'Unknown reason')
  requireCondition(Number.isSafeInteger(value.waitMinutes) && value.waitMinutes >= 0 && value.waitMinutes <= 10080,
    'BAD_QUANTITY', 'waitMinutes is out of range')
  requireCondition(value.departments.length > 0 && value.departments.every(item => departments.includes(item)),
    'BAD_DEPARTMENTS', 'At least one participating department is required')
  requireCondition(new Set(value.departments).size === value.departments.length,
    'DUPLICATE_INPUT', 'Duplicate participating department')
  requireCondition(timetable(proposal) !== timetable(old), 'NOT_A_CHANGE', 'The candidate repeats the current timetable')
  return proposal
}

export function claimsFor(agenda: Agenda, proposal: EventProposal, holder: string,
  minute: number): ResourceClaim[] {
  const zone = agenda.zone(proposal.zoneId)
  const claims: ResourceClaim[] = [
    { holder, eventId: proposal.id, resource: 'crew', phase: 'setup', pool: zone.crewPool,
      interval: proposal.setup, demand: proposal.crew },
    { holder, eventId: proposal.id, resource: 'crew', phase: 'teardown', pool: zone.crewPool,
      interval: proposal.teardown, demand: proposal.crew },
    { holder, eventId: proposal.id, resource: 'power', phase: 'public', pool: zone.powerBus,
      interval: { start: proposal.setup.start, end: proposal.publicHours.end }, demand: proposal.watts },
  ]
  return claims.filter(claim => claim.interval.start > clock(minute))
}

// The accepted counterpart of a claim uses the accepted event's own phase, not the candidate's.
export function acceptedDraw(agenda: Agenda, event: ScheduledEvent, claim: ResourceClaim): ResourceClaim {
  const zone = agenda.zone(event.zoneId)
  if (claim.resource === 'crew') {
    const interval = claim.phase === 'teardown' ? event.teardown : event.setup
    return { ...claim, holder: event.id, eventId: event.id, pool: zone.crewPool, interval, demand: event.crew }
  }
  return { ...claim, holder: event.id, eventId: event.id, pool: zone.powerBus,
    interval: { start: event.setup.start, end: event.publicHours.end }, demand: event.watts }
}

export function sameResource(a: ResourceClaim, b: ResourceClaim): boolean {
  return a.resource === b.resource && a.pool === b.pool && a.phase === b.phase
}

// Preparation evaluates a complete internal version without touching the live timetable.
export function prepare(value: CandidateDraft, old: ScheduledEvent, agenda: Agenda, minute: number): Candidate {
  clock(minute)
  const proposal = validate(value, old, agenda)
  return {
    ...value, proposal, version: 1, state: 'preparing', createdAt: minute, confirmations: [],
    confirmedAt: null, confirmedVersion: null, deadline: null, claims: [], failure: null, activatedAt: null,
  }
}

// Any change of time or participating department produces a new candidate version; confirmations
// gathered for the previous version are discarded instead of silently counting for the new one.
export function amend(candidate: Candidate, value: CandidateDraft, old: ScheduledEvent, agenda: Agenda,
  minute: number, waitMinutes: number): Candidate {
  clock(minute)
  requireCondition(candidate.state === 'preparing' || candidate.state === 'confirmed',
    'CANDIDATE_NOT_OPEN', 'The candidate already reached a final state')
  const proposal = validate({ ...value, id: candidate.id, eventId: candidate.eventId,
    revision: candidate.revision }, old, agenda)
  return {
    ...candidate, proposal, note: value.note, reason: value.reason, departments: value.departments,
    waitMinutes, version: candidate.version + 1, state: 'preparing', confirmations: [],
    confirmedAt: null, confirmedVersion: null, deadline: null, claims: [],
  }
}

export function confirm(candidate: Candidate, version: number, actor: string, role: ConfirmationRole,
  minute: number): Candidate {
  clock(minute)
  requireCondition(candidate.version === version, 'CONFIRMATION_STALE',
    'Confirmation refers to an older candidate version', { version: candidate.version })
  requireCondition(candidate.state === 'preparing' || candidate.state === 'confirmed',
    'CANDIDATE_NOT_OPEN', 'The candidate already reached a final state')
  requireCondition((confirmationRoles as readonly string[]).includes(role), 'ROLE_REQUIRED',
    'This role does not confirm a candidate')
  requireCondition(role === 'organizer' || candidate.departments.includes(role), 'ROLE_REQUIRED',
    'This department does not participate in the candidate')
  if (candidate.confirmations.some(item => item.department === role)) return candidate
  const confirmations = [...candidate.confirmations, { department: role, actor, minute }]
    .sort((a, b) => textCompare(a.department, b.department) || textCompare(a.actor, b.actor))
  const required = ['organizer', ...candidate.departments]
  const complete = required.every(department => confirmations.some(item => item.department === department))
  if (!complete) return { ...candidate, confirmations }
  return {
    ...candidate, confirmations, state: 'confirmed', confirmedAt: minute, confirmedVersion: candidate.version,
    deadline: minute + candidate.waitMinutes,
  }
}

export function confirmOpen(candidate: Candidate): boolean {
  return candidate.state === 'confirmed' && candidate.confirmedVersion === candidate.version
}

// A confirmed candidate lapses when its confirmation window runs out; its holds lapse with it.
export function expired(candidate: Pick<Candidate, 'state' | 'deadline'>, minute: number): boolean {
  return candidate.state === 'confirmed' && candidate.deadline !== null && clock(minute) > candidate.deadline
}

// Failure clears the candidate's provisional holds so the next attempt starts from real capacity.
export function fail(candidate: Candidate, code: string, message: string, minute: number): Candidate {
  requireCondition(candidate.state === 'preparing' || candidate.state === 'confirmed',
    'CANDIDATE_NOT_OPEN', 'The candidate already reached a final state')
  return { ...candidate, state: 'failed', claims: [], failure: { code, message, minute: clock(minute) } }
}

export function openCandidates(candidate: Candidate): boolean {
  return candidate.state === 'preparing' || candidate.state === 'confirmed'
}
