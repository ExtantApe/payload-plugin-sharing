import { randomBytes } from 'node:crypto'

import { createLocalReq, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { groupIdsFor, recheckAllOrganizations, recheckOrganization, sharingBatch, sharingEraser, type RefuseArgs } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

/** Fixes after the security review of 0.3.0: expired members, one bad organization, reused erasure ids, revived rows, the cache. */

const eraser = sharingEraser()
const PH = randomBytes(12).toString('hex')
let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
let peopleAsked = 0
let rule: (a: RefuseArgs) => string | null = () => null
const model = (slug: string) => (payload.db as unknown as { collections: Record<string, any> }).collections[slug]!
const lapse = (id: string | number) => model('share-members').updateOne({ _id: id }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
const reqFor = async (u: U | null) => (await createLocalReq({ user: u ? t.as(u) : undefined }, payload)) as PayloadRequest
const later = () => new Date(Date.now() + 3600_000).toISOString()
const hasAccess = async (u: U, g: { id: string | number }) => (await groupIdsFor(await reqFor(u))).map(String).includes(String(g.id))
const guardianRule = (a: RefuseArgs) => {
  const subject = a.subject as { minor?: boolean; guardian?: unknown }
  if (!subject.minor) return null
  const guardian = String((subject.guardian as { id?: unknown } | undefined)?.id ?? subject.guardian)
  const ok = a.kind === 'family' && a.members.some((m) => m.status === 'active' && m.member.relationTo === 'users' && String(m.member.value) === guardian)
  return ok ? null : 'Not available for this account.'
}

beforeAll(async () => {
  site = await startSite({
    sharing: {
      canInvite: ({ actorRole }) => actorRole === 'owner',
      refuseMember: (a) => rule(a),
      peopleOf: async ({ req, organization }) => {
        peopleAsked++
        const found = await req.payload.find({ collection: 'users', where: { org: { equals: organization.value } }, pagination: false, overrideAccess: true, req })
        return found.docs.map((d) => ({ relationTo: 'users', value: d.id }))
      },
      erasure: { eraser, placeholder: { relationTo: 'users', value: PH } },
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
  await model('users').create({ _id: PH, email: 'removed-person@example.invalid' })
})

describe('the minors veto and expired members', () => {
  it('an expired guardian does not satisfy the veto', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const parent = await t.make('parent@example.com')
    const kid = await t.make('kid@example.com', { minor: true, guardian: parent.id })
    rule = guardianRule
    const g = await t.newGroup(ann, { kind: 'family' })
    await t.invite(ann, g, { member: t.ref(parent), level: 'viewer', expiresAt: later() })
    const pr = await t.rowOf(g, parent)
    await t.change(parent, pr.id, { status: 'active' })
    await t.invite(ann, g, { member: t.ref(kid), level: 'viewer' })
    await lapse(pr.id)
    expect(await hasAccess(parent, g)).toBe(false)
    const kr = await t.rowOf(g, kid)
    expect(await t.refused(t.change(kid, kr.id, { status: 'active' }))).not.toBeNull()
    expect(await hasAccess(kid, g)).toBe(false)
  })

  it('a guardian who has not expired still satisfies it', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const parent = await t.make('parent@example.com')
    const kid = await t.make('kid@example.com', { minor: true, guardian: parent.id })
    rule = guardianRule
    const g = await t.newGroup(ann, { kind: 'family' })
    await t.invite(ann, g, { member: t.ref(parent), level: 'viewer', expiresAt: later() })
    await t.change(parent, (await t.rowOf(g, parent)).id, { status: 'active' })
    await t.invite(ann, g, { member: t.ref(kid), level: 'viewer' })
    await t.change(kid, (await t.rowOf(g, kid)).id, { status: 'active' })
    expect(await hasAccess(kid, g)).toBe(true)
  })

  it('the members list the veto sees leaves out expired rows', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const ben = await t.make('ben@example.com')
    const cat = await t.make('cat@example.com')
    const g = await t.newGroup(ann)
    await t.invite(ann, g, { member: t.ref(ben), level: 'viewer', expiresAt: later() })
    await t.change(ben, (await t.rowOf(g, ben)).id, { status: 'active' })
    await lapse((await t.rowOf(g, ben)).id)
    let seen: string[] = []
    rule = (a) => {
      seen = a.members.map((m) => String(m.member.value))
      return null
    }
    await t.invite(ann, g, { member: t.ref(cat), level: 'viewer' })
    await t.change(cat, (await t.rowOf(g, cat)).id, { status: 'active' })
    expect(seen).not.toContain(String(ben.id))
  })
})

describe('extending an expired row', () => {
  const setup = async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const kid = await t.make('kid@example.com', { minor: true })
    const g = await t.newGroup(ann, { kind: 'hobby' })
    await t.invite(ann, g, { member: t.ref(kid), level: 'viewer', expiresAt: later() })
    const kr = await t.rowOf(g, kid)
    await t.change(kid, kr.id, { status: 'active' })
    await lapse(kr.id)
    return { ann, kid, g, kr }
  }

  it('asks the veto again, and a refusal keeps the access gone', async () => {
    const { ann, kid, g, kr } = await setup()
    expect(await hasAccess(kid, g)).toBe(false)
    let asked = 0
    rule = (a) => {
      asked++
      return (a.subject as { minor?: boolean }).minor ? 'No minors.' : null
    }
    expect(await t.refused(t.change(ann, kr.id, { expiresAt: later() }))).not.toBeNull()
    expect(asked).toBeGreaterThan(0)
    expect(await hasAccess(kid, g)).toBe(false)
  })

  it('clearing the expiry of an expired row asks too', async () => {
    const { ann, kid, g, kr } = await setup()
    rule = (a) => ((a.subject as { minor?: boolean }).minor ? 'No minors.' : null)
    expect(await t.refused(t.change(ann, kr.id, { expiresAt: null }))).not.toBeNull()
    expect(await hasAccess(kid, g)).toBe(false)
  })

  it('goes ahead when the veto allows it', async () => {
    const { ann, kid, g, kr } = await setup()
    await t.change(ann, kr.id, { expiresAt: later() })
    expect(await hasAccess(kid, g)).toBe(true)
  })

  it('does not ask for a row that has not expired', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const kid = await t.make('kid@example.com', { minor: true })
    const g = await t.newGroup(ann)
    await t.invite(ann, g, { member: t.ref(kid), level: 'viewer', expiresAt: later() })
    const kr = await t.rowOf(g, kid)
    await t.change(kid, kr.id, { status: 'active' })
    let asked = 0
    rule = () => {
      asked++
      return 'No.'
    }
    await t.change(ann, kr.id, { expiresAt: new Date(Date.now() + 7200_000).toISOString() })
    expect(asked).toBe(0)
  })
})

describe('rechecking every organization', () => {
  it('a deleted organization is skipped and the ones after it are still checked', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const gone = (await payload.create({ collection: 'organizations', data: { name: 'Gone Co' } as never })) as unknown as U
    const live = (await payload.create({ collection: 'organizations', data: { name: 'Live Co' } as never })) as unknown as U
    const kid = await t.make('kid@example.com', { minor: true, org: live.id })
    const g = await t.newGroup(ann)
    // Ids sort as text, so the deleted one is checked first only if its id sorts first. Either way both are covered below.
    for (const o of [gone, live]) {
      const row = (await payload.create({ collection: 'share-members' as never, data: { group: g.id, member: { relationTo: 'organizations', value: o.id }, level: 'viewer' } as never, overrideAccess: true })) as unknown as { id: string }
      await payload.update({ collection: 'share-members' as never, id: row.id, data: { status: 'active' } as never, overrideAccess: true })
    }
    await payload.delete({ collection: 'organizations', id: gone.id, overrideAccess: true })
    rule = (a) => ((a.subject as { minor?: boolean }).minor ? 'No minors.' : null)
    expect(await hasAccess(kid, g)).toBe(true)
    const result = await t.inTx(null, (req) => recheckAllOrganizations({ req, limit: 1 }))
    const next = await t.inTx(null, (req) => recheckAllOrganizations({ req, after: result.next ?? undefined, limit: 5 }))
    const both = [result, next]
    expect(both.reduce((n, r) => n + r.checked, 0)).toBe(2)
    expect(both.flatMap((r) => r.skipped).map((x) => String(x.organization.value))).toEqual([String(gone.id)])
    expect(both.flatMap((r) => r.skipped).every((x) => typeof x.reason === 'string' && !x.reason.includes('kid@'))).toBe(true)
    expect(await hasAccess(kid, g)).toBe(false)
  })

  it('one call with a skipped organization still reaches the live one and moves on', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const gone = (await payload.create({ collection: 'organizations', data: { name: 'Gone Co' } as never })) as unknown as U
    const live = (await payload.create({ collection: 'organizations', data: { name: 'Live Co' } as never })) as unknown as U
    const kid = await t.make('kid@example.com', { minor: true, org: live.id })
    const g = await t.newGroup(ann)
    for (const o of [gone, live]) {
      const row = (await payload.create({ collection: 'share-members' as never, data: { group: g.id, member: { relationTo: 'organizations', value: o.id }, level: 'viewer' } as never, overrideAccess: true })) as unknown as { id: string }
      await payload.update({ collection: 'share-members' as never, id: row.id, data: { status: 'active' } as never, overrideAccess: true })
    }
    await payload.delete({ collection: 'organizations', id: gone.id, overrideAccess: true })
    rule = (a) => ((a.subject as { minor?: boolean }).minor ? 'No minors.' : null)
    const result = await t.inTx(null, (req) => recheckAllOrganizations({ req }))
    expect(result.next).toBeNull()
    expect(result.skipped).toHaveLength(1)
    expect(await hasAccess(kid, g)).toBe(false)
  })

  it('the single recheck still throws for an organization it cannot judge', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const gone = (await payload.create({ collection: 'organizations', data: { name: 'Gone Co' } as never })) as unknown as U
    const g = await t.newGroup(ann)
    const row = (await payload.create({ collection: 'share-members' as never, data: { group: g.id, member: { relationTo: 'organizations', value: gone.id }, level: 'viewer' } as never, overrideAccess: true })) as unknown as { id: string }
    await payload.update({ collection: 'share-members' as never, id: row.id, data: { status: 'active' } as never, overrideAccess: true })
    await payload.delete({ collection: 'organizations', id: gone.id, overrideAccess: true })
    rule = () => {
      throw new Error('gone')
    }
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: { relationTo: 'organizations', value: gone.id } })))).not.toBeNull()
  })
})

describe('erasure with a reused requestId', () => {
  it('refuses a different user and changes nothing for them', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const ben = await t.make('ben@example.com')
    const cat = await t.make('cat@example.com')
    const g = await t.newGroup(ann)
    await t.join(g, ann, ben, 'viewer')
    await t.join(g, ann, cat, 'viewer')
    await t.inTx(null, async (req) => {
      await payload.delete({ collection: 'users', id: ben.id, overrideAccess: true, req })
      return eraser.erase({ req, member: t.ref(ben), requestId: 'job-1' })
    })
    const err = await t.refused(
      t.inTx(null, async (req) => {
        await payload.delete({ collection: 'users', id: cat.id, overrideAccess: true, req })
        return eraser.erase({ req, member: t.ref(cat), requestId: 'job-1' })
      }),
    )
    expect(err).toMatch(/different user/)
    // The refusal rolled the transaction back, so the user and their row are still there.
    expect(await t.rowOf(g, cat)).toBeTruthy()
    const second = await t.inTx(null, async (req) => {
      await payload.delete({ collection: 'users', id: cat.id, overrideAccess: true, req })
      return eraser.erase({ req, member: t.ref(cat), requestId: 'job-2' })
    })
    expect(second.repeated).toBe(false)
  })

  it('still accepts a repeat for the same user', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const ben = await t.make('ben@example.com')
    const g = await t.newGroup(ann)
    await t.join(g, ann, ben, 'viewer')
    const first = await t.inTx(null, async (req) => {
      await payload.delete({ collection: 'users', id: ben.id, overrideAccess: true, req })
      return eraser.erase({ req, member: t.ref(ben), requestId: 'job-1' })
    })
    const again = await t.inTx(null, (req) => eraser.erase({ req, member: t.ref(ben), requestId: 'job-1' }))
    expect(again.repeated).toBe(true)
    expect(again.erasureId).toBe(first.erasureId)
  })

  it('keeps no readable id in the record', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const ben = await t.make('ben@example.com')
    const g = await t.newGroup(ann)
    await t.join(g, ann, ben, 'viewer')
    await t.inTx(null, async (req) => {
      await payload.delete({ collection: 'users', id: ben.id, overrideAccess: true, req })
      return eraser.erase({ req, member: t.ref(ben), requestId: 'job-1' })
    })
    const text = (await t.raw('share-erasures')).join('\n')
    expect(text).not.toContain(String(ben.id))
    expect(text).toContain('userHash')
  })
})

describe('the request cache', () => {
  it('a rolled-back batch leaves nothing in the cache', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const ben = await t.make('ben@example.com')
    const g = await t.newGroup(ann)
    await t.invite(ann, g, { member: t.ref(ben), level: 'viewer' })
    const br = await t.rowOf(g, ben)
    const req = await reqFor(ben)
    let inside = false
    const err = await t.refused(
      sharingBatch(req, async (r) => {
        await payload.update({ collection: 'share-members' as never, id: br.id, data: { status: 'active' } as never, user: t.as(ben), overrideAccess: false, req: r })
        inside = (await groupIdsFor(r)).map(String).includes(String(g.id))
        throw new Error('host step failed')
      }),
    )
    expect(err).toBe('host step failed')
    expect(inside).toBe(true)
    expect((await groupIdsFor(req)).map(String).includes(String(g.id))).toBe(false)
    expect((await t.rowOf(g, ben)).status).toBe('invited')
  })

  it('the list of people behind an organization is asked again after ten seconds', async () => {
    const ann = await t.make('ann@example.com', { staff: true })
    const org = (await payload.create({ collection: 'organizations', data: { name: 'Pond Co' } as never })) as unknown as U
    const ben = await t.make('ben@example.com', { org: org.id })
    const g = await t.newGroup(ann)
    const row = (await payload.create({ collection: 'share-members' as never, data: { group: g.id, member: { relationTo: 'organizations', value: org.id }, level: 'viewer' } as never, overrideAccess: true })) as unknown as { id: string }
    await payload.update({ collection: 'share-members' as never, id: row.id, data: { status: 'active' } as never, overrideAccess: true })
    const req = await reqFor(ben)
    peopleAsked = 0
    await groupIdsFor(req)
    await groupIdsFor(req)
    expect(peopleAsked).toBe(1)
    const real = Date.now()
    const spy = vi.spyOn(Date, 'now').mockReturnValue(real + 11_000)
    try {
      await groupIdsFor(req)
    } finally {
      spy.mockRestore()
    }
    expect(peopleAsked).toBe(2)
  })
})
