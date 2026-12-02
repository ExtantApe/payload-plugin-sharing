import { handleEndpoints, type Payload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RefuseArgs } from '../src/index.js'
import { PW, startSite, toolkit, type Site, type U } from './harness.js'

/** Item 6: the veto gets the group's kind, its live members and the row being judged. */

let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
const calls: RefuseArgs[] = []
let rule: (a: RefuseArgs) => string | null | undefined = () => null
let ann: U, ben: U, cat: U, dan: U, kid: U, parent: U
let group: { id: string | number }

const GENERAL = 'This person can’t be added to this group.'
/** The calls that read the group's members for the veto: the plugin's own query, with a group and a status filter and nothing else. */
const isMembersQuery = (a: { collection?: string; where?: { and?: Record<string, unknown>[] } }) => a.collection === 'share-members' && a.where?.and?.length === 3 && !!a.where.and[1]?.status

beforeAll(async () => {
  site = await startSite({
    sharing: {
      refuseMember: (a) => {
        calls.push(a)
        return rule(a)
      },
      canInvite: ({ actorRole }) => actorRole === 'owner',
    },
  })
  payload = site.payload
  t = toolkit(payload)
})

afterAll(async () => {
  await site?.stop()
})

beforeEach(async () => {
  rule = () => null
  await t.wipe()
  await t.resetPeople()
  const org = (await payload.create({ collection: 'organizations', data: { name: 'Made-up Co' } as never })) as unknown as U
  ann = await t.make('ann@example.com', { staff: true })
  ben = await t.make('ben@example.com', { org: org.id })
  cat = await t.make('cat@example.com', { org: org.id })
  dan = await t.make('dan@example.com', { org: org.id })
  parent = await t.make('parent@example.com')
  kid = await t.make('kid@example.com', { minor: true, guardian: parent.id })
  group = await t.newGroup(ann)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const serverInvite = (u: U, level = 'viewer', g = group) => payload.create({ collection: 'share-members' as never, data: { group: g.id, member: t.ref(u), level } as never, overrideAccess: true })
const lastCall = () => calls[calls.length - 1]!

describe('what the veto is given', () => {
  it('gets the kind and the live members, with the right membershipId, at founding, invite, accept and level change', async () => {
    // Founding (done in beforeEach): nobody is in yet, and the row doesn't exist.
    calls.length = 0
    const g2 = await t.newGroup(ann, { name: 'Second', kind: 'family' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.kind).toBe('family')
    expect(calls[0]!.kind).toBe(calls[0]!.group.kind)
    expect(calls[0]!.members).toEqual([])
    expect(calls[0]!.membershipId).toBeNull()

    // Someone joins and leaves first, so a removed row exists and must not be listed.
    await t.join(group, ann, dan, 'viewer')
    await t.change(dan, (await t.rowOf(group, dan)).id, { status: 'removed' })

    // Server-code invite: judged row isn't saved yet.
    calls.length = 0
    await serverInvite(ben)
    expect(calls).toHaveLength(1)
    const inv = calls[0]!
    expect(inv.action).toBe('invite')
    expect(inv.kind).toBe('hobby')
    expect(inv.membershipId).toBeNull()
    const annRow = await t.rowOf(group, ann)
    expect(inv.members).toEqual([{ id: annRow.id, member: { relationTo: 'users', value: ann.id }, level: 'owner', role: 'owner', status: 'active' }])

    // Accept: the judged row is in the list as invited, and membershipId names it.
    await t.invite(ann, group, { member: t.ref(cat), level: 'manager' })
    calls.length = 0
    const catRow = await t.rowOf(group, cat)
    await t.change(cat, catRow.id, { status: 'active' })
    expect(calls).toHaveLength(1)
    const acc = calls[0]!
    expect(acc.action).toBe('accept')
    expect(acc.membershipId).toBe(catRow.id)
    const benRow = await t.rowOf(group, ben)
    expect(acc.members).toHaveLength(3)
    expect(acc.members.find((m) => m.id === catRow.id)).toEqual({ id: catRow.id, member: { relationTo: 'users', value: cat.id }, level: 'manager', role: 'manager', status: 'invited' })
    expect(acc.members.find((m) => m.id === benRow.id)).toMatchObject({ level: 'viewer', role: 'viewer', status: 'invited' })
    expect(acc.members.some((m) => String(m.member.value) === String(dan.id))).toBe(false)

    // Level change on an active row: the row still has its old level.
    await t.change(ben, benRow.id, { status: 'active' })
    calls.length = 0
    await t.change(ann, benRow.id, { level: 'manager' })
    expect(calls).toHaveLength(1)
    const lvl = calls[0]!
    expect(lvl.action).toBe('change-level')
    expect(lvl.level).toBe('manager')
    expect(lvl.membershipId).toBe(benRow.id)
    expect(lvl.members.find((m) => m.id === benRow.id)).toMatchObject({ level: 'viewer', status: 'active' })
    expect(g2.id).toBeTruthy()
  })

  it('reads the members once for an organization and gives the same list to all four calls', async () => {
    const org = (await payload.find({ collection: 'organizations', pagination: false, overrideAccess: true })).docs[0] as unknown as U
    const spy = vi.spyOn(payload, 'find')
    calls.length = 0
    await payload.create({ collection: 'share-members' as never, data: { group: group.id, member: { relationTo: 'organizations', value: org.id }, level: 'viewer' } as never, overrideAccess: true })
    expect(calls).toHaveLength(4) // the organization, then ben, cat and dan behind it
    expect(calls[0]!.via).toBeUndefined()
    expect(calls.slice(1).every((c) => c.via?.relationTo === 'organizations')).toBe(true)
    for (const c of calls) expect(c.members).toBe(calls[0]!.members)
    expect(spy.mock.calls.filter(([a]) => isMembersQuery(a as never))).toHaveLength(1)
  })

  it('freezes the list and each entry, and a veto that tries to change them is refused', async () => {
    let seen: ReadonlyArray<unknown> = []
    rule = (a) => {
      seen = a.members
      ;(a.members as unknown as unknown[]).push({ id: 'x' })
      return null
    }
    expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    expect((await t.rows({ 'member.value': { equals: ben.id } })).totalDocs).toBe(0)
    expect(Object.isFrozen(seen)).toBe(true)
    expect(Object.isFrozen(seen[0])).toBe(true)
    expect(Object.isFrozen((seen[0] as { member: unknown }).member)).toBe(true)
    for (const tamper of [(m: Record<string, unknown>) => (m.level = 'owner'), (m: Record<string, unknown>) => ((m.member as Record<string, unknown>).value = 'x')]) {
      rule = (a) => {
        tamper(a.members[0] as never)
        return null
      }
      expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    }
    // The next call sees the original list.
    rule = (a) => {
      expect(a.members).toHaveLength(1)
      expect(a.members[0]).toMatchObject({ level: 'owner', status: 'active' })
      return null
    }
    await serverInvite(ben)
    expect((await t.rowOf(group, ben)).status).toBe('invited')
  })

  it('leaves out the left-out list, notes and who invited or removed', async () => {
    await t.invite(ann, group, { member: t.ref(cat), level: 'viewer', notes: 'a private note' })
    rule = () => null
    calls.length = 0
    await serverInvite(ben)
    for (const m of lastCall().members) {
      expect(Object.keys(m).sort()).toEqual(['id', 'level', 'member', 'role', 'status'])
    }
    const text = JSON.stringify(lastCall().members)
    for (const word of ['vetoedPeople', 'notes', 'invitedBy', 'removedBy', 'liveKey', 'a private note']) expect(text).not.toContain(word)
  })
})

describe('when the data is missing, the veto is not asked', () => {
  const models = () => (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections

  it('refuses for a group kind that is no longer configured, with no veto call', async () => {
    await models()['share-groups']!.updateOne({ _id: group.id }, { $set: { kind: 'galaxy' } })
    calls.length = 0
    expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    expect(calls).toHaveLength(0)
    expect((await t.rows({ 'member.value': { equals: ben.id } })).totalDocs).toBe(0)
  })

  it('refuses when the members query throws', async () => {
    const real = payload.find.bind(payload)
    vi.spyOn(payload, 'find').mockImplementation(((a: { collection?: string }) => {
      if (isMembersQuery(a as never)) throw new Error('boom')
      return real(a as never)
    }) as never)
    calls.length = 0
    expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    expect(calls).toHaveLength(0)
  })

  it('refuses when the query returns no list of documents', async () => {
    const real = payload.find.bind(payload)
    vi.spyOn(payload, 'find').mockImplementation((async (a: { collection?: string }) => (isMembersQuery(a as never) ? { docs: 'nope' } : real(a as never))) as never)
    calls.length = 0
    expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    expect(calls).toHaveLength(0)
  })

  it('refuses the whole list when one row has a level the plugin does not know', async () => {
    await t.join(group, ann, cat, 'viewer')
    await models()['share-members']!.updateOne({ _id: (await t.rowOf(group, cat)).id }, { $set: { level: 'bogus' } })
    calls.length = 0
    expect(await t.refused(serverInvite(ben))).toBe(GENERAL)
    expect(calls).toHaveLength(0)
  })

  it('gives a signed-in level change the same plain refusal as a veto refusal (status, body, headers)', async () => {
    await t.join(group, ann, ben, 'viewer')
    const other = await t.newGroup(ann, { name: 'Other' })
    await t.join(other, ann, ben, 'viewer')
    const token = (await payload.login({ collection: 'users', data: { email: 'ann@example.com', password: PW } })).token as string
    const patch = async (id: unknown) => {
      const res = await handleEndpoints({
        config: payload.config,
        request: new Request(`http://localhost/api/share-members/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', Authorization: `JWT ${token}` }, body: JSON.stringify({ level: 'manager' }) }),
      })
      const headers = Object.fromEntries([...res.headers.entries()].filter(([k]) => !['date', 'content-length'].includes(k)))
      return { status: res.status, body: await res.text(), headers }
    }
    // A real veto refusal in `other`.
    rule = (a) => (String(a.group.id) === String(other.id) ? 'Not available.' : null)
    const vetoRefusal = await patch((await t.rowOf(other, ben)).id)
    expect(vetoRefusal.status).toBe(403)
    // Missing data in `group`: a kind that isn't configured.
    await models()['share-groups']!.updateOne({ _id: group.id }, { $set: { kind: 'galaxy' } })
    calls.length = 0
    const missing = await patch((await t.rowOf(group, ben)).id)
    expect(calls).toHaveLength(0)
    expect(missing).toEqual(vetoRefusal)
    expect((await t.rowOf(group, ben)).level).toBe('viewer')
  })
})

describe('a minors rule written against the members', () => {
  const guardianRule = (a: RefuseArgs) => {
    const subject = a.subject as { minor?: boolean; guardian?: unknown }
    if (!subject.minor) return null
    const guardian = String((subject.guardian as { id?: unknown } | undefined)?.id ?? subject.guardian)
    const ok = a.kind === 'family' && a.members.some((m) => m.status === 'active' && m.member.relationTo === 'users' && String(m.member.value) === guardian)
    return ok ? null : 'Not available for this account.'
  }

  it('keeps a minor out of a hobby group, and out of a family group until the guardian is active in it', async () => {
    rule = guardianRule
    await t.invite(ann, group, { member: t.ref(kid), level: 'viewer' })
    expect(await t.refused(t.change(kid, (await t.rowOf(group, kid)).id, { status: 'active' }))).toBe('Not available for this account.')

    const family = await t.newGroup(ann, { name: 'Family', kind: 'family' })
    await t.invite(ann, family, { member: t.ref(kid), level: 'viewer' })
    await t.invite(ann, family, { member: t.ref(parent), level: 'viewer' })
    // The guardian is only invited, not active.
    expect(await t.refused(t.change(kid, (await t.rowOf(family, kid)).id, { status: 'active' }))).toBe('Not available for this account.')
    await t.change(parent, (await t.rowOf(family, parent)).id, { status: 'active' })
    await t.change(kid, (await t.rowOf(family, kid)).id, { status: 'active' })
    expect((await t.rowOf(family, kid)).status).toBe('active')
  })
})

describe('changes in one group at once', () => {
  it('turns one back with the changing-right-now message when a guardian leaves while a minor accepts', async () => {
    rule = () => null
    const family = await t.newGroup(ann, { name: 'Family', kind: 'family' })
    await t.join(family, ann, parent, 'viewer')
    await t.invite(ann, family, { member: t.ref(kid), level: 'viewer' })
    const parentRow = await t.rowOf(family, parent)
    const kidRow = await t.rowOf(family, kid)
    const a = await t.tx(parent)
    const b = await t.tx(kid)
    try {
      await payload.update({ collection: 'share-members' as never, id: parentRow.id as never, data: { status: 'removed' } as never, req: a.req, overrideAccess: false })
      const message = await t.refused(payload.update({ collection: 'share-members' as never, id: kidRow.id as never, data: { status: 'active' } as never, req: b.req, overrideAccess: false }))
      expect(message).toBe('This group is changing right now. Try again in a moment.')
      await a.done()
    } finally {
      await b.kill().catch(() => undefined)
    }
    expect((await t.rowOf(family, parent)).status).toBe('removed')
    expect((await t.rowOf(family, kid)).status).toBe('invited')
  })
})

describe('no veto', () => {
  it('makes no members query and no lock write', async () => {
    const quiet = await startSite({ sharing: { refuseMember: false, canInvite: ({ actorRole }) => actorRole === 'owner' }, db: 'quiet' })
    try {
      const k = toolkit(quiet.payload)
      const owner = await k.make('owner@example.com', { staff: true })
      const one = await k.make('one@example.com')
      const two = await k.make('two@example.com')
      const g = await k.newGroup(owner)
      const find = vi.spyOn(quiet.payload, 'find')
      const update = vi.spyOn(quiet.payload, 'update')
      await k.invite(owner, g, { member: k.ref(one), level: 'viewer' })
      await k.invite(owner, g, { member: k.ref(two), level: 'viewer' })
      await k.change(one, (await k.rowOf(g, one)).id, { status: 'active' })
      await k.change(two, (await k.rowOf(g, two)).id, { status: 'removed' })
      expect(JSON.stringify(find.mock.calls.filter(([a]) => isMembersQuery(a as never)).map(([a]) => (a as { where: unknown }).where))).toBe('[]')
      expect(update.mock.calls.filter(([a]) => (a as { collection?: string }).collection === 'share-groups')).toHaveLength(0)
    } finally {
      vi.restoreAllMocks()
      await quiet.stop()
    }
  })
})
