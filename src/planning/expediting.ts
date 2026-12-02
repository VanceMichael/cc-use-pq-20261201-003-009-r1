import { BusinessError, identifier, peakDemand, requireCondition, requireItem,
  textCompare, type Reservation } from '../domain.js'
import { liveClaims, type Agenda, type Closure, type ResourceClaim, type ScheduledEvent } from './agenda.js'
import {
  acceptedDraw, amend, claimsFor, confirm, confirmOpen, confirmationRoles, draft, expired, fail, openCandidates,
  prepare, sameResource, type Candidate, type CandidateSpec, type ConfirmationRole,
} from './expedite.js'
import { transferTickets, type Ticket } from '../visitors/tickets.js'
import { invalidateBookings, type FreightBooking } from '../operations/freight.js'
import { activeHolds, newGate, type Gate } from '../visitors/gate.js'
import { freshFitout, type Fitout } from '../turnover/fitout.js'
import { linkHandoffs, roleIs, type Handoff } from '../turnover/handoff.js'
import { type Action, VenueState } from '../service-state.js'
import type { WriteView } from '../storage/ledger.js'

export type { Candidate, CandidateSpec, Department } from './expedite.js'

// Only a fully confirmed candidate is a public proposal; internal drafts stay internal.
export function assessedFor(db: { list: (bucket: 'candidates') => Map<string, Candidate> },
  eventId: string, revision: number): Candidate | undefined {
  return [...db.list('candidates').values()].filter(item => item.eventId === eventId &&
    item.revision === revision && confirmOpen(item))
    .sort((a, b) => b.createdAt - a.createdAt || textCompare(b.id, a.id))[0]
}

export function openFor(db: { list: (bucket: 'candidates') => Map<string, Candidate> }, eventId: string,
  revision: number): Candidate | undefined {
  return [...db.list('candidates').values()].filter(item => item.eventId === eventId &&
    item.revision === revision && openCandidates(item))
    .sort((a, b) => b.createdAt - a.createdAt || textCompare(b.id, a.id))[0]
}

export function eventCandidates(db: { list: (bucket: 'candidates') => Map<string, Candidate> },
  eventId: string): Candidate[] {
  return [...db.list('candidates').values()].filter(item => item.eventId === eventId)
    .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
}

// An ordinary revision or cancellation replaces the live timetable, so any candidate prepared
// against the previous revision stops being a usable proposal and its holds are released.
export function supersedeCandidates(service: VenueState, db: WriteView, eventId: string, minute: number,
  reason: string): void {
  const event = service.event(db, eventId)
  for (const current of [...db.list<Candidate>('candidates').values()]) {
    if (current.eventId !== eventId || !openCandidates(current)) continue
    const updated = fail(current, 'SUPERSEDED', reason, minute)
    service.send(db, event, 'revision-failed', minute, reason, {
      candidateId: current.id, candidateVersion: current.version, deadline: current.deadline,
      eventRevision: current.revision + 1, publicHours: current.proposal.publicHours,
    })
    db.emit('expedite.failed', eventId, { candidateId: current.id, version: current.version,
      previousState: current.state, releasedClaims: current.claims.length, failure: updated.failure })
    db.set('candidates', current.id, updated)
  }
}

export class ExpediteDesk {
  constructor(private readonly service: VenueState) {}

  private candidate(db: WriteView, id: string): Candidate {
    return requireItem(db.list<Candidate>('candidates'), identifier(id), 'Candidate')
  }

  private save(db: WriteView, candidate: Candidate, topic: string, extra: object = {}) {
    db.emit(topic, candidate.eventId, { candidateId: candidate.id, version: candidate.version,
      state: candidate.state, effective: false, ...extra })
    return db.set('candidates', candidate.id, candidate)
  }

  // Candidate holds may not displace an accepted event, but they do reserve future windows so two
  // candidates cannot silently compete for the same resources.
  private guard(db: WriteView, eventId: string, claims: readonly ResourceClaim[], minute: number) {
    const agenda: Agenda = this.service.agenda
    const competing: ResourceClaim[] = [...db.list<Candidate>('candidates').values()]
      .filter(item => item.eventId !== eventId && openCandidates(item) && !expired(item, minute))
      .flatMap(item => liveClaims(item.claims, minute))
    const accepted = this.service.events(db).filter(event => event.state === 'scheduled' && event.id !== eventId)
    for (const claim of claims) {
      const capacity = (claim.resource === 'crew' ? agenda.site.crewPools : agenda.site.powerBuses)
        .find(item => item.id === claim.pool)?.capacity
      requireCondition(capacity !== undefined, 'UNKNOWN_ITEM', 'Resource pool is missing')
      const uses: Reservation[] = accepted
        .map(event => acceptedDraw(agenda, event, claim))
        .filter(draw => sameResource(draw, claim))
        .map(draw => ({ ...draw.interval, key: draw.holder, demand: draw.demand }))
      for (const hold of competing) {
        if (sameResource(hold, claim)) {
          uses.push({ ...claim.interval, key: hold.holder, demand: hold.demand })
        }
      }
      uses.push({ ...claim.interval, key: claim.holder, demand: claim.demand })
      const peak = peakDemand(uses, claim.interval)
      if (peak > capacity) {
        throw new BusinessError('CANDIDATE_PROTECTION', 'Preparation would crowd out an accepted booking',
          { resource: claim.resource, pool: claim.pool, peak, capacity })
      }
    }
  }

  private hold(candidate: Candidate, minute: number): Candidate {
    return { ...candidate, claims: claimsFor(this.service.agenda, candidate.proposal, candidate.id, minute) }
  }

  start(action: Action, id: string, eventId: string, spec: CandidateSpec) {
    return this.service.run(action, 'expedite-start', { candidateId: id, eventId, ...spec }, db => {
      const old = this.service.event(db, eventId)
      this.service.requireOrganizer(action.actor, old)
      requireCondition(!db.get<Candidate>('candidates', identifier(id)), 'CANDIDATE_EXISTS',
        'Candidate identifier already exists')
      requireCondition(openFor(db, old.id, old.revision) === undefined, 'CANDIDATE_OPEN',
        'An open candidate already exists for this revision')
      const candidate = prepare(draft(id, old.id, action.actor.id, spec), old, this.service.agenda, action.minute)
      const held = this.hold(candidate, action.minute)
      this.guard(db, old.id, held.claims, action.minute)
      return this.save(db, held, 'expedite.prepared', { deadline: null })
    })
  }

  change(action: Action, id: string, spec: CandidateSpec) {
    return this.service.run(action, 'expedite-change', { candidateId: id, ...spec }, db => {
      const current = this.candidate(db, id)
      const old = this.service.event(db, current.eventId)
      this.service.requireOrganizer(action.actor, old)
      requireCondition(openCandidates(current), 'CANDIDATE_NOT_OPEN', 'The candidate already reached a final state')
      requireCondition(current.revision === old.revision, 'STALE_EVENT',
        'The candidate was prepared against an older event revision', { revision: old.revision })
      requireCondition(spec.revision === current.revision, 'STALE_EVENT',
        'The change names a different event revision', { expected: current.revision, revision: spec.revision })
      const updated = amend(current, draft(current.id, current.eventId, current.createdBy,
        { ...spec, revision: current.revision }), old, this.service.agenda, action.minute, spec.waitMinutes)
      const held = this.hold(updated, action.minute)
      this.guard(db, old.id, held.claims, action.minute)
      return this.save(db, held, 'expedite.changed', { droppedConfirmations: current.confirmations.length })
    })
  }

  confirm(action: Action, id: string, version: number) {
    return this.service.run(action, 'expedite-confirm', { candidateId: id, version }, db => {
      const current = this.candidate(db, id)
      const event = this.service.event(db, current.eventId)
      requireCondition(current.revision === event.revision, 'STALE_EVENT',
        'The candidate was prepared against an older event revision', { revision: event.revision })
      const actor = action.actor
      const department = (confirmationRoles as readonly string[]).includes(actor.role)
        ? actor.role as ConfirmationRole : null
      requireCondition(department, 'ROLE_REQUIRED', 'This role does not confirm a candidate')
      if (actor.role === 'organizer') this.service.requireOrganizer(actor, event)
      const updated = confirm(current, version, actor.id, department, action.minute)
      if (updated.state !== 'confirmed' || current.state === 'confirmed') {
        return this.save(db, updated, 'expedite.confirmation-recorded', { department })
      }
      const held = this.hold(updated, action.minute)
      this.guard(db, event.id, held.claims, action.minute)
      // The provisional timetable reaches internal desks and the public feed marked ineffective,
      // so everyone sees what is being assessed while the old version still governs.
      this.service.send(db, event, 'revision-proposed', action.minute, updated.note, {
        candidateId: updated.id, candidateVersion: updated.version, deadline: held.deadline,
        eventRevision: event.revision + 1, publicHours: updated.proposal.publicHours,
      })
      return this.save(db, held, 'expedite.confirmed',
        { deadline: held.deadline, confirmations: held.confirmations.map(item => item.department) })
    })
  }

  // A candidate can be dropped explicitly, or it reaches the end of its waiting window.
  private end(db: WriteView, eventId: string, current: Candidate, message: string, minute: number,
    code: string) {
    const event = this.service.event(db, eventId)
    const updated = fail({ ...current }, code, message, minute)
    // The current revision stays in force; the ineffective proposal is followed by a notice that
    // the switch did not happen. Holds lapse with the candidate.
    this.service.send(db, event, 'revision-failed', minute, message, {
      candidateId: current.id, candidateVersion: current.version, deadline: current.deadline,
      eventRevision: event.revision + 1, publicHours: current.proposal.publicHours,
    })
    db.emit('expedite.failed', event.id, { candidateId: current.id, version: current.version,
      previousState: current.state, releasedClaims: current.claims.length, failure: updated.failure })
    return db.set('candidates', current.id, updated)
  }

  fail(action: Action, id: string, reason: string) {
    return this.service.run(action, 'expedite-fail', { candidateId: id, reason }, db => {
      const current = this.candidate(db, id)
      this.service.requireOrganizer(action.actor, this.service.event(db, current.eventId))
      return this.end(db, current.eventId, current, reason, action.minute, 'CANDIDATE_FAILED')
    })
  }

  expire(action: Action) {
    roleIs(action.actor, 'facilities', 'logistics', 'organizer')
    return this.service.run(action, 'expedite-expire', {}, db => {
      const ids: string[] = []
      for (const current of db.list<Candidate>('candidates').values()) {
        if (!expired(current, action.minute)) continue
        this.end(db, current.eventId, current, 'Confirmation window elapsed', action.minute, 'CANDIDATE_EXPIRED')
        ids.push(current.id)
      }
      return { expired: ids.sort(textCompare) }
    })
  }

  activate(action: Action, id: string) {
    return this.service.run(action, 'expedite-activate', { candidateId: id }, db => {
      const current = this.candidate(db, id)
      const old = this.service.event(db, current.eventId)
      this.service.requireOrganizer(action.actor, old)
      requireCondition(current.state === 'confirmed', 'CANDIDATE_NOT_CONFIRMED',
        'Only a confirmed candidate can replace the current schedule')
      requireCondition(confirmOpen(current), 'CONFIRMATION_STALE',
        'The candidate content is no longer confirmed as a whole')
      requireCondition(!expired(current, action.minute), 'CANDIDATE_EXPIRED',
        'The candidate waited past its confirmation window', { deadline: current.deadline })
      requireCondition(current.revision === old.revision && old.state === 'scheduled', 'STALE_EVENT',
        'The confirmed candidate no longer matches the current schedule revision',
        { expected: current.revision, revision: old.revision })
      const gate = this.service.gate(db, old)
      requireCondition(gate.stage === 'locked' && gate.openedAt === null, 'EVENT_UNDER_WAY',
        'Admission gate already changed for this event')
      requireCondition(activeHolds(gate, action.minute).length === 0, 'GATE_HOLD',
        'An active safety hold prevents the switch')
      requireCondition(this.service.handoff(db, old).stage === 'waiting', 'EVENT_UNDER_WAY',
        'Turnover already started for the current version')
      requireCondition(db.get<Fitout>('fitouts', old.id)?.stage === 'waiting', 'EVENT_UNDER_WAY',
        'Fit-out already started for the current version')
      const freight = db.list<FreightBooking>('freight')
      // A vehicle that has physically entered belongs to the old promise and is never voided.
      const inside = [...freight.values()].filter(item => item.eventId === old.id && item.state === 'inside')
      if (inside.length) {
        throw new BusinessError('VEHICLE_ALREADY_INSIDE',
          'A vehicle has already entered under the old schedule',
          { bookings: inside.map(item => item.id).sort(textCompare) })
      }
      const tickets = db.list<Ticket>('tickets')
      const scanned = [...tickets.values()].filter(ticket => ticket.eventId === old.id &&
        ticket.state !== 'issued' && ticket.state !== 'void')
      requireCondition(scanned.length === 0, 'TICKET_ALREADY_USED',
        'Scanned tickets prevent moving the event', { tickets: scanned.map(item => item.id).sort(textCompare) })

      const closures = [...db.list<Closure>('closures').values()]
      const proposal = this.service.agenda.reserve(current.proposal, this.service.events(db), closures)
      const event: ScheduledEvent = { ...proposal, revision: old.revision + 1, state: 'scheduled' }
      const ticketIds = transferTickets(tickets, old, event)
      const voidSlots = invalidateBookings(freight, old.id, 'Emergency reschedule')
      db.setAll('tickets', ticketIds.map(key => requireItem(tickets, key, 'Ticket')))
      db.setAll('freight', voidSlots.map(key => requireItem(freight, key, 'Booking')))

      // Gate, fit-out and predecessor links are rebuilt together with the revision so no surface
      // keeps presenting the superseded timetable.
      db.set('events', event.id, event)
      db.set('gates', event.id, newGate(event) satisfies Gate)
      db.set('fitouts', event.id, freshFitout(event))
      const handoffs = db.list<Handoff>('handoffs')
      const before = new Map(handoffs)
      linkHandoffs(handoffs, this.service.events(db))
      for (const [key, record] of handoffs) {
        if (before.get(key) !== record) db.set('handoffs', key, record)
      }

      const activated: Candidate = { ...current, state: 'activated', claims: [], activatedAt: action.minute }
      db.set('candidates', current.id, activated)
      for (const other of db.list<Candidate>('candidates').values()) {
        if (other.id === current.id || other.eventId !== old.id || !openCandidates(other)) continue
        db.set('candidates', other.id, fail(other, 'SUPERSEDED',
          'Another version was activated for this event', action.minute))
      }

      this.service.send(db, event, 'revised', action.minute, current.note,
        { candidateId: current.id, candidateVersion: current.version })
      db.emit('expedite.activated', event.id, {
        candidateId: current.id, candidateVersion: current.version, previousRevision: old.revision,
        revision: event.revision, ticketIds, voidSlots, releasedClaims: current.claims.length,
      })
      return { event, previousRevision: old.revision, candidate: activated, ticketIds, voidSlots }
    })
  }
}
