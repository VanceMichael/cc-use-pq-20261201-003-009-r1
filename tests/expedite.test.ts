import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, freight, plan } from './fixture.js'

function candidate(begin: number, departments = ['logistics', 'facilities']) {
  return {
    proposal: plan('expo', begin), revision: 1, reason: 'public-change',
    note: 'Emergency move to later in the day', departments, waitMinutes: 30,
  }
}

test('a failed candidate leaves the old timetable, its trucks and the public notice in force', async t => {
  const v = await ground(t)
  const event = plan('expo', 100)
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'dock-reserve', freight('old-truck', event.id, 100, 104))
  await v.ok('org', 'ticket-issue', { id: 'guest', eventId: event.id, ticketClass: 'standard', holder: 'Guest', party: 2 })

  const prepared = await v.ok('org', 'expedite-start', { candidateId: 'c1', eventId: 'expo', ...candidate(200) })
  assert.equal(prepared.result.state, 'preparing')
  assert.equal(prepared.result.claims.length, 3) // crew setup, crew teardown and shared power
  // A mere draft is internal: the public schedule still presents only the effective revision.
  assert.equal((await v.request('/v1/public/schedule')).data.events[0].pendingRevision, null)
  // The accepted dock slot is still visible and still holds its window while the alternative is assessed.
  assert.equal((await v.request('/v1/docks/east', 'yardman')).data.upcoming[0].id, 'old-truck')
  await v.denied('CANDIDATE_OPEN', 'org', 'expedite-start', { candidateId: 'rival', eventId: 'expo', ...candidate(400) })

  const partial = await v.ok('org', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  assert.equal(partial.result.state, 'preparing')
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.denied('ROLE_REQUIRED', 'gate', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  const confirmed = await v.ok('crew', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  assert.equal(confirmed.result.state, 'confirmed')
  const waitingView = (await v.request('/v1/public/expedite')).data
  assert.deepEqual(waitingView.entries.map((row: {eventRevision: number}) => row.eventRevision), [1])
  assert.deepEqual(waitingView.proposed.map((row: {publicStart: number; effective: boolean}) =>
    [row.publicStart, row.effective]), [[210, false]])
  v.time(60)
  await v.denied('ROLE_REQUIRED', 'gate', 'expedite-expire', {})
  const ready = (await v.request('/v1/events/expo', 'crew')).data
  const confirmedCandidate = ready.candidates.find((row: {id: string}) => row.id === 'c1')
  assert.equal(confirmedCandidate.state, 'confirmed')
  assert.equal(confirmedCandidate.deadline, 80)

  v.time(120)
  const missed = await v.ok('crew', 'expedite-expire', {})
  assert.deepEqual(missed.result.expired, ['c1'])
  // The old revision still owns the hall, the gate and the issued ticket.
  const current = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(current.event.revision, 1)
  assert.equal(current.event.publicHours.start, 110)
  // The accepted booking was never withdrawn by the failed candidate; it merely passed its window.
  assert.deepEqual((await v.request('/v1/docks/east', 'yardman')).data.noShow.map((row: {id: string}) => row.id),
    ['old-truck'])
  const publicFeed = (await v.request('/v1/public/schedule')).data
  assert.equal(publicFeed.events[0].revision, 1)
  assert.equal(publicFeed.events[0].pendingRevision, null)
  const notices = (await v.request('/v1/public/notices?after=0')).data.entries
  assert.deepEqual(notices.map((row: {kind: string}) => row.kind), ['scheduled', 'revision-proposed', 'revision-failed'])
  assert.deepEqual(notices.map((row: {effective: boolean}) => row.effective), [true, false, false])
  // The ineffective proposal names the assessed timetable, while the old notice keeps 110.
  assert.deepEqual(notices.slice(1).map((row: {publicStart: number}) => row.publicStart), [210, 210])
  assert.deepEqual(notices.slice(1).map((row: {eventRevision: number}) => row.eventRevision), [2, 2])
  const publicView = (await v.request('/v1/public/expedite')).data
  assert.deepEqual(publicView.entries.map((row: {kind: string}) => row.kind), ['scheduled'])
  assert.equal(publicView.entries[0].publicStart, 110)
  assert.deepEqual(publicView.proposed, [])
})

test('a new candidate activates once, retries are inert and old trucks stay recoverable', async t => {
  const v = await ground(t)
  const event = plan('expo', 100)
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'dock-reserve', freight('stale', event.id, 100, 104))
  await v.ok('org', 'ticket-issue', { id: 'guest', eventId: event.id, ticketClass: 'standard', holder: 'Guest', party: 2 })

  const prepared = await v.ok('org', 'expedite-start', { candidateId: 'first', eventId: 'expo', ...candidate(200) })
  assert.equal(prepared.result.state, 'preparing')
  await v.ok('org', 'expedite-confirm', { candidateId: 'first', version: 1 })
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'first', version: 1 })
  const proposed = await v.ok('crew', 'expedite-confirm', { candidateId: 'first', version: 1 })
  assert.equal(proposed.result.state, 'confirmed')
  // Changing the time produces a new version; the earlier confirmations do not count.
  await v.denied('STALE_EVENT', 'org', 'expedite-change', { candidateId: 'first', ...candidate(220), revision: 9 })
  const changed = await v.ok('org', 'expedite-change', { candidateId: 'first', ...candidate(220) })
  assert.equal(changed.result.version, 2)
  assert.deepEqual(changed.result.confirmations, [])
  await v.denied('CONFIRMATION_STALE', 'crew', 'expedite-confirm', { candidateId: 'first', version: 1 })
  await v.ok('org', 'expedite-confirm', { candidateId: 'first', version: 2 })
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'first', version: 2 })
  const waiting = await v.ok('crew', 'expedite-confirm', { candidateId: 'first', version: 2 })
  assert.equal(waiting.result.state, 'confirmed')
  assert.equal(waiting.result.confirmedVersion, 2)
  assert.equal((await v.request('/v1/events/expo', 'crew')).data.event.revision, 1)

  const once = await v.ok('org', 'expedite-activate', { candidateId: 'first' }, { commandId: 'activate-once' })
  assert.equal(once.result.event.revision, 2)
  assert.equal(once.result.event.publicHours.start, 230)
  assert.deepEqual(once.result.voidSlots, ['stale'])
  assert.equal(once.replayed, false)
  const replay = await v.ok('org', 'expedite-activate', { candidateId: 'first' }, { commandId: 'activate-once' })
  assert.equal(once.replayed, false)
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.result, once.result)
  const next = await v.ok('org', 'expedite-start', { candidateId: 'third', eventId: 'expo',
    proposal: plan('expo', 300), revision: 2, reason: 'external', note: 'Second attempt',
    departments: ['gate'], waitMinutes: 30 })
  assert.equal(next.result.revision, 2)

  const publicFeed = (await v.request('/v1/public/schedule')).data
  assert.equal(publicFeed.events[0].revision, 2)
  assert.equal(publicFeed.events[0].publicHours.start, 230)
  const notices = (await v.request('/v1/public/notices')).data.entries
  assert.deepEqual(notices.map((row: {kind: string}) => row.kind),
    ['scheduled', 'revision-proposed', 'revision-proposed', 'revised'])
  assert.deepEqual(notices.map((row: {effective: boolean}) => row.effective), [true, false, false, true])
  assert.deepEqual(notices.map((row: {eventRevision: number}) => row.eventRevision), [1, 2, 2, 2])
  assert.equal(notices.at(-1).eventRevision, 2)
  const publicView = (await v.request('/v1/public/expedite')).data
  assert.deepEqual(publicView.entries.map((row: {eventRevision: number}) => row.eventRevision), [2])
  assert.deepEqual(publicView.proposed, [])
  const eventView = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(eventView.attendance.issued, 2)
  // The withdrawn slot stays queryable for reconciliation even after the version moved on.
  assert.deepEqual(eventView.freight.map((row: {id: string; state: string}) => [row.id, row.state]),
    [['stale', 'void']])
})

test('a confirmed switch does not apply to the gates and notices of the next public timetable', async t => {
  const v = await ground(t)
  const event = plan('expo', 100)
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', { id: 'guest', eventId: event.id, ticketClass: 'standard', holder: 'Guest', party: 2 })
  await v.ok('org', 'expedite-start', { candidateId: 'c1', eventId: 'expo',
    ...candidate(200), waitMinutes: 120 })
  await v.ok('crew', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('org', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  // While the switch is pending nothing physically moves: the old revision still blocks admission.
  v.time(100)
  await v.denied('FITOUT_PENDING', 'gate', 'gate-open', { eventId: 'expo' })
  await v.ok('org', 'expedite-activate', { candidateId: 'c1' })
  const view = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(view.event.revision, 2)
  assert.equal(view.gate.revision, 2)
  assert.equal(view.fitout.revision, 2)
  assert.equal(view.handoff.revision, 2)
  const proposals = (await v.request('/v1/public/notices')).data.entries
    .filter((row: {kind: string}) => row.kind === 'revision-proposed')
  assert(proposals.length === 1 && proposals[0].effective === false)
  const publicView = (await v.request('/v1/public/expedite')).data
  assert.equal(publicView.entries[0].eventRevision, 2)
  assert.equal(publicView.entries[0].publicStart, 210)
  assert.deepEqual(publicView.proposed, [])
  // The public schedule and the effective notice agree on the same version.
  const schedule = (await v.request('/v1/public/schedule')).data.events[0]
  assert.equal(schedule.publicHours.start, publicView.entries[0].publicStart)
  v.time(200)
  await v.commission(plan('expo', 200))
  v.time(210)
  await v.ok('gate', 'gate-open', { eventId: 'expo' })
  const scan = await v.ok('gate', 'gate-scan', { eventId: 'expo', ticketId: 'guest' })
  assert.equal(scan.result.ticket.eventRevision, 2)
})

test('provisional holds protect a candidate window without displacing accepted work', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('anchor', 100, 'hall', { crew: 2, watts: 50 }))
  await v.ok('org', 'schedule', plan('later', 300, 'yard', { crew: 1, watts: 40 }))
  await v.ok('org', 'schedule', plan('third', 400, 'yard', { crew: 1, watts: 40 }))
  const first = await v.ok('org', 'expedite-start', { candidateId: 'h1', eventId: 'later', revision: 1,
    proposal: plan('later', 100, 'yard', { crew: 5, watts: 40 }), reason: 'safety',
    note: 'Crowd management review', departments: ['facilities'], waitMinutes: 30 })
  assert.equal(first.result.claims.length, 3)
  // The accepted anchor event keeps its crew; a second candidate cannot lean on the same reserve.
  await v.denied('CANDIDATE_PROTECTION', 'org', 'expedite-start', { candidateId: 'h2', eventId: 'third',
    revision: 1, proposal: plan('third', 100, 'yard', { crew: 3, watts: 40 }), reason: 'safety',
    note: 'Second review', departments: ['facilities'], waitMinutes: 30 })
  await v.ok('org', 'expedite-fail', { candidateId: 'h1', reason: 'Departments declined' })
  // Releasing the hold lets an unrelated booking use the crew again.
  const retry = await v.ok('org', 'expedite-start', { candidateId: 'h2', eventId: 'third', revision: 1,
    proposal: plan('third', 100, 'yard', { crew: 3, watts: 40 }), reason: 'safety',
    note: 'Second review', departments: ['facilities'], waitMinutes: 30 })
  assert.equal(retry.result.state, 'preparing')
  const failedNotices = (await v.request('/v1/public/notices')).data.entries
    .filter((row: {kind: string}) => row.kind === 'revision-failed')
  assert.equal(failedNotices.length, 1)
  assert.equal(failedNotices[0].effective, false)
})

test('an ordinary revision supersedes an open candidate instead of leaving it activatable', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('expo', 100))
  await v.ok('org', 'expedite-start', { candidateId: 'c1', eventId: 'expo', ...candidate(200) })
  await v.ok('crew', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('org', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('org', 'revise', { proposal: plan('expo', 150), revision: 1, reason: 'Ordinary move' })
  const view = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(view.event.revision, 2)
  assert.equal(view.candidates[0].state, 'failed')
  assert.equal(view.candidates[0].failure.code, 'SUPERSEDED')
  await v.denied('CANDIDATE_NOT_CONFIRMED', 'org', 'expedite-activate', { candidateId: 'c1' })
  const fails = (await v.request('/v1/public/notices')).data.entries
    .filter((row: {kind: string}) => row.kind === 'revision-failed')
  assert.equal(fails.length, 1)
  assert.equal(fails[0].effective, false)
  // The rebuilt revision stays open for a fresh candidate.
  await v.ok('org', 'expedite-start', { candidateId: 'c2', eventId: 'expo', ...candidate(220), revision: 2 })
})

test('a failed candidate releases its hold without releasing an accepted truck slot', async t => {
  const v = await ground(t)
  const event = plan('expo', 100, 'hall', { crew: 2 })
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'schedule', plan('yard', 100, 'yard', { crew: 2 }))
  await v.ok('org', 'dock-reserve', freight('accepted', event.id, 100, 104))
  // The candidate wants seven crew for an alternative slot that is otherwise empty.
  await v.ok('org', 'expedite-start', { candidateId: 'c1', eventId: 'expo',
    ...candidate(200), proposal: plan('expo', 200, 'hall', { crew: 7 }) })
  await v.ok('crew', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('org', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  // A third event cannot claim the held crew window while the candidate is confirmed.
  await v.denied('CREW_CAPACITY', 'org', 'schedule', plan('rival', 200, 'yard', { crew: 2 }))
  await v.ok('org', 'expedite-fail', { candidateId: 'c1', reason: 'Departments declined' })
  await v.ok('org', 'schedule', plan('rival', 200, 'yard', { crew: 2 }))
  // The accepted truck slot was never touched by the candidate lifecycle.
  const bookings = (await v.request('/v1/events/expo', 'crew')).data.freight
  assert.deepEqual(bookings.map((row: {id: string; state: string}) => [row.id, row.state]),
    [['accepted', 'reserved']])
  const view = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(view.candidates[0].state, 'failed')
  assert.deepEqual(view.candidates[0].claims, [])
})

test('an accepted truck that already arrived keeps the old promise and blocks the switch', async t => {
  const v = await ground(t)
  const event = plan('expo', 100)
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'dock-reserve', freight('present', event.id, 100, 110))
  await v.ok('org', 'expedite-start', { candidateId: 'c1', eventId: 'expo',
    ...candidate(200), waitMinutes: 120 })
  await v.ok('crew', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  v.time(60)
  await v.ok('yardman', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  await v.ok('org', 'expedite-confirm', { candidateId: 'c1', version: 1 })
  v.time(100)
  await v.ok('yardman', 'dock-arrive', { bookingId: 'present', vehicle: 'present' })
  const refusal = await v.denied('VEHICLE_ALREADY_INSIDE', 'org', 'expedite-activate', { candidateId: 'c1' })
  assert.deepEqual(refusal.bookings, ['present'])
  assert.equal((await v.request('/v1/events/expo', 'crew')).data.event.revision, 1)
  assert.equal((await v.request('/v1/docks/east', 'yardman')).data.occupancy, 1)
  // The candidate hold was released with the failed attempt.
  await v.ok('yardman', 'dock-depart', { bookingId: 'present', dockId: 'east' })
  const after = (await v.request('/v1/events/expo', 'crew')).data
  assert.equal(after.candidates[0].state, 'confirmed')
  const switched = await v.ok('org', 'expedite-activate', { candidateId: 'c1' })
  assert.equal(switched.result.event.revision, 2)
  assert.deepEqual(switched.result.voidSlots, [])
})
