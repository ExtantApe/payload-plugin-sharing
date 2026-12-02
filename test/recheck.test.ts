import { createLocalReq, type Payload, type PayloadRequest } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { canView, groupIdsFor, membershipsOf, recheckAllOrganizations, recheckOrganization, sharingBatch, type RefuseArgs } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

/** Rechecking organizations, the batch helper and the per-request membership cache. */

let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
let ann: U, ben: U, cat: U, org: U, org2: U, dee: U
let group: { id: string | number }
let rule: (a: RefuseArgs) => string | null | undefined = () => null
const orgRef = (o: U) => ({ relationTo: 'organizations', value: o.id })
const model = (slug: string) => (payload.db as unknown as { collections: Record<string, { find: (f: object) => { lean: () => Promise<Record<string, unknown>[]> } }> }).collections[slug]!
const reqFor = async (u: U | null): Promise<PayloadRequest> => (await createLocalReq({ user: u ? t.as(u) : undefined }, payload)) as PayloadRequest
const sees = async (u: U, g = group) => canView(await reqFor(u), { shareGroup: g.id })
/** An organization joined as a member and accepted by server code, so people behind it get access. */
const joinOrg = async (o: U, g = group, level = 'viewer') => {
  const row = (await payload.create({ collection: 'share-members' as never, data: { group: g.id, member: orgRef(o), level } as never, overrideAccess: true })) as unknown as { id: string | number }
  await payload.update({ collection: 'share-members' as never, id: row.id, data: { status: 'active' } as never, overrideAccess: true })
  return row
}
const leftOf = async (id: string | number) => ((await model('share-members').find({ _id: id }).lean())[0]!.vetoedPeople as unknown[]).map(String).sort()

beforeAll(async () => {
  site = await startSite({
    sharing: {
      canInvite: ({ actorRole }) => actorRole === 'owner',
      refuseMember: (a) => rule(a),
      peopleOf: async ({ req, organization }) => {
        const found = await req.payload.find({ collection: 'users', where: { org: { equals: organization.value } }, pagination: false, overrideAccess: true, req })
        return found.docs.map((d) => ({ relationTo: 'users', value: d.id }))
      },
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
  org = (await payload.create({ collection: 'organizations', data: { name: 'First Co' } as never })) as unknown as U
  org2 = (await payload.create({ collection: 'organizations', data: { name: 'Second Co' } as never })) as unknown as U
  ann = await t.make('ann@example.com', { staff: true })
  ben = await t.make('ben@example.com', { org: org.id })
  cat = await t.make('cat@example.com', { org: org.id })
  dee = await t.make('dee@example.com', { org: org2.id })
  group = await t.newGroup(ann)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const banPerson = (u: U) => (a: RefuseArgs) => (a.ref.relationTo === 'users' && String(a.ref.value) === String(u.id) ? 'No.' : null)

describe('recheckOrganization', () => {
  it('leaves out a person the veto now refuses, keeps the others, and reports it', async () => {
    const row = await joinOrg(org)
    expect(await sees(ben)).toBe(true)
    expect(await sees(cat)).toBe(true)
    rule = banPerson(cat)
    const out = await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))
    expect(out).toEqual({ rows: 1, leftOut: 1, letBackIn: 0 })
    expect(await leftOf(row.id)).toEqual([String(cat.id)])
    expect(await sees(ben)).toBe(true)
    expect(await sees(cat)).toBe(false)
  })

  it('add-only never lets anyone back in, and recompute does', async () => {
    const row = await joinOrg(org)
    rule = banPerson(cat)
    await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))
    rule = () => null
    expect(await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))).toEqual({ rows: 1, leftOut: 0, letBackIn: 0 })
    expect(await leftOf(row.id)).toEqual([String(cat.id)])
    expect(await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org), mode: 'recompute' }))).toEqual({ rows: 1, leftOut: 0, letBackIn: 1 })
    expect(await leftOf(row.id)).toEqual([])
    expect(await sees(cat)).toBe(true)
  })

  it('ends the row when the veto now refuses the organization itself', async () => {
    const row = await joinOrg(org)
    rule = (a) => (a.ref.relationTo === 'organizations' ? 'Not them.' : null)
    await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))
    expect(((await payload.findByID({ collection: 'share-members' as never, id: row.id, depth: 0, overrideAccess: true })) as unknown as { status: string }).status).toBe('removed')
    expect(await sees(ben)).toBe(false)
  })

  it('leaves a person out when their veto throws', async () => {
    const row = await joinOrg(org)
    rule = (a) => {
      if (a.ref.relationTo === 'users' && String(a.ref.value) === String(ben.id)) throw new Error('lookup failed')
      return null
    }
    await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))
    expect(await leftOf(row.id)).toEqual([String(ben.id)])
  })

  it('throws and changes nothing when the organization’s veto throws, even after a person was judged', async () => {
    const row = await joinOrg(org)
    rule = (a) => {
      if (a.ref.relationTo === 'organizations') throw new Error('down')
      return String(a.ref.value) === String(cat.id) ? 'No.' : null
    }
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) })))).not.toBeNull()
    expect(await leftOf(row.id)).toEqual([])
    expect(await sees(cat)).toBe(true)
  })

  it('throws and changes nothing when peopleOf is broken, across several groups', async () => {
    const g2 = await t.newGroup(ann, { name: 'Second' })
    const r1 = await joinOrg(org)
    const r2 = await joinOrg(org, g2)
    rule = banPerson(cat)
    const spy = vi.spyOn(payload, 'find')
    let calls = 0
    spy.mockImplementation(((args: { collection: string }) => {
      if (args.collection === 'users') {
        if (++calls === 2) throw new Error('people unavailable')
      }
      return (Object.getPrototypeOf(payload) as Payload).find.call(payload, args as never)
    }) as never)
    const err = await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) })))
    spy.mockRestore()
    expect(err).not.toBeNull()
    expect(await leftOf(r1.id)).toEqual([])
    expect(await leftOf(r2.id)).toEqual([])
  })

  it('is rolled back with its transaction', async () => {
    const row = await joinOrg(org)
    rule = banPerson(cat)
    const x = await t.tx()
    await recheckOrganization({ req: x.req, organization: orgRef(org) })
    await x.kill()
    expect(await leftOf(row.id)).toEqual([])
  })

  it('refuses without a transaction, for a user, for a stranger type and for a bad mode', async () => {
    await joinOrg(org)
    expect(await t.refused(recheckOrganization({ req: await reqFor(null), organization: orgRef(org) }))).toMatch(/transaction/i)
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: { relationTo: 'users', value: ben.id } })))).toMatch(/needs an organization/)
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: { relationTo: 'photos', value: '1' } })))).toMatch(/needs an organization/)
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: null as never })))).toMatch(/needs an organization/)
    expect(await t.refused(t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org), mode: 'cut-off' as never })))).toMatch(/two modes/)
  })

  it('lets add-only run from a request that came in over REST, and refuses recompute there', async () => {
    const row = await joinOrg(org)
    rule = banPerson(cat)
    const x = await t.tx()
    x.req.payloadAPI = 'REST'
    expect(await t.refused(recheckOrganization({ req: x.req, organization: orgRef(org), mode: 'recompute' }))).toMatch(/server code/)
    expect((await recheckOrganization({ req: x.req, organization: orgRef(org) })).leftOut).toBe(1)
    await x.done()
    expect(await leftOf(row.id)).toEqual([String(cat.id)])
  })

  it('changes nothing for an organization that holds no membership', async () => {
    expect(await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org2) }))).toEqual({ rows: 0, leftOut: 0, letBackIn: 0 })
  })

  it('works as the host’s join hook would use it: a new person behind the organization is judged at once', async () => {
    const row = await joinOrg(org)
    rule = banPerson(dee)
    await t.inTx(null, async (req) => {
      await payload.update({ collection: 'users', id: dee.id, data: { org: org.id } as never, overrideAccess: true, req })
      await recheckOrganization({ req, organization: orgRef(org) })
    })
    expect(await leftOf(row.id)).toEqual([String(dee.id)])
    expect(await sees(dee)).toBe(false)
  })

  it('does nothing on a site with no veto to ask', async () => {
    // With `refuseMember: false` there's nothing to ask, so a recheck has nothing to change.
    const plain = await startSite({ db: 'recheck-plain', sharing: { refuseMember: false, peopleOf: false } })
    try {
      const pt = toolkit(plain.payload)
      const o = (await plain.payload.create({ collection: 'organizations', data: { name: 'X' } as never })) as unknown as U
      expect(await pt.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(o) }))).toEqual({ rows: 0, leftOut: 0, letBackIn: 0 })
    } finally {
      await plain.stop()
    }
  })
})

describe('recheckAllOrganizations', () => {
  it('pages through every organization that holds a membership and returns a cursor', async () => {
    await joinOrg(org)
    await joinOrg(org2)
    rule = banPerson(dee)
    const one = await t.inTx(null, (req) => recheckAllOrganizations({ req, limit: 1 }))
    expect(one.checked).toBe(1)
    expect(one.next).not.toBeNull()
    const two = await t.inTx(null, (req) => recheckAllOrganizations({ req, limit: 1, after: one.next! }))
    expect(two.checked).toBe(1)
    expect(two.next).toBeNull()
    expect(await sees(dee)).toBe(false)
    expect(await sees(ben)).toBe(true)
  })

  it('refuses a REST request and a missing transaction', async () => {
    const x = await t.tx()
    x.req.payloadAPI = 'REST'
    expect(await t.refused(recheckAllOrganizations({ req: x.req }))).toMatch(/server code/)
    await x.kill()
    expect(await t.refused(recheckAllOrganizations({ req: await reqFor(null) }))).toMatch(/transaction/i)
  })
})

describe('sharingBatch', () => {
  it('commits what it did when the function returns, and returns its value', async () => {
    const out = await sharingBatch(await reqFor(null), async (req) => {
      await payload.update({ collection: 'users', id: ben.id, data: { staff: true } as never, overrideAccess: true, req })
      return 7
    })
    expect(out).toBe(7)
    expect(((await payload.findByID({ collection: 'users', id: ben.id, overrideAccess: true })) as unknown as { staff?: boolean }).staff).toBe(true)
  })

  it('rolls everything back when the function throws, and rethrows', async () => {
    await expect(
      sharingBatch(await reqFor(null), async (req) => {
        await payload.update({ collection: 'users', id: ben.id, data: { staff: true } as never, overrideAccess: true, req })
        throw new Error('stop here')
      }),
    ).rejects.toThrow('stop here')
    expect(((await payload.findByID({ collection: 'users', id: ben.id, overrideAccess: true })) as unknown as { staff?: boolean }).staff ?? false).toBe(false)
  })

  it('uses the caller’s transaction when there is one, and leaves it to the caller', async () => {
    const x = await t.tx()
    await sharingBatch(x.req, async (req) => {
      expect(req).toBe(x.req)
      await payload.update({ collection: 'users', id: ben.id, data: { staff: true } as never, overrideAccess: true, req })
    })
    await x.kill()
    expect(((await payload.findByID({ collection: 'users', id: ben.id, overrideAccess: true })) as unknown as { staff?: boolean }).staff ?? false).toBe(false)
  })

  it('refuses when no transaction can be opened, and runs nothing', async () => {
    vi.spyOn(payload.db, 'beginTransaction').mockResolvedValueOnce(null as never)
    const fn = vi.fn(async () => 1)
    expect(await t.refused(sharingBatch(await reqFor(null), fn))).toMatch(/transaction/i)
    expect(fn).not.toHaveBeenCalled()
  })

  it('keeps a birthday in one piece: a person turning 18 and the recheck that lets them back in, or neither', async () => {
    // The veto refuses minors. cat is a minor behind the organization and is left out. When cat turns 18, both changes go together.
    const row = await joinOrg(org)
    await payload.update({ collection: 'users', id: cat.id, data: { minor: true } as never, overrideAccess: true })
    rule = (a) => ((a.subject as { minor?: boolean }).minor ? 'Adults only.' : null)
    await t.inTx(null, (req) => recheckOrganization({ req, organization: orgRef(org) }))
    expect(await leftOf(row.id)).toEqual([String(cat.id)])
    expect(await sees(cat)).toBe(false)
    const birthday = (req: PayloadRequest) =>
      sharingBatch(req, async (r) => {
        await payload.update({ collection: 'users', id: cat.id, data: { minor: false } as never, overrideAccess: true, req: r })
        await recheckOrganization({ req: r, organization: orgRef(org), mode: 'recompute' })
      })
    // A failure part way undoes the birthday too.
    rule = (a) => {
      if (a.action === 'recheck') throw new Error('veto offline')
      return null
    }
    await expect(birthday(await reqFor(null))).rejects.toBeTruthy()
    expect(((await payload.findByID({ collection: 'users', id: cat.id, overrideAccess: true })) as unknown as { minor: boolean }).minor).toBe(true)
    expect(await sees(cat)).toBe(false)
    rule = (a) => ((a.subject as { minor?: boolean }).minor ? 'Adults only.' : null)
    await birthday(await reqFor(null))
    expect(await leftOf(row.id)).toEqual([])
    expect(await sees(cat)).toBe(true)
  })
})

describe('the membership cache', () => {
  const memberRead = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.filter((c: unknown[]) => (c[0] as { collection?: string }).collection === 'share-members').length

  it('reads memberships once for one request, however many questions are asked', async () => {
    await t.join(group, ann, ben, 'viewer')
    const req = await reqFor(ben)
    const spy = vi.spyOn(payload, 'find')
    await canView(req, { shareGroup: group.id })
    await groupIdsFor(req, 'view')
    await membershipsOf(req)
    await membershipsOf(req, { group: group.id })
    expect(memberRead(spy)).toBe(1)
  })

  it('does not share between requests or between users', async () => {
    await t.join(group, ann, ben, 'viewer')
    const spy = vi.spyOn(payload, 'find')
    await membershipsOf(await reqFor(ben))
    await membershipsOf(await reqFor(ben))
    expect(memberRead(spy)).toBe(2)
    expect(await sees(cat)).toBe(false)
    expect(await sees(ben)).toBe(true)
  })

  it('is cleared by a change made with the same request', async () => {
    const req = await reqFor(ben)
    expect(await canView(req, { shareGroup: group.id })).toBe(false)
    const x = await t.tx(ann)
    const row = await t.invite(ann, group, { member: t.ref(ben), level: 'viewer' })
    await t.change(ben, row.id as string, { status: 'active' })
    await x.kill()
    // A change through this request's own transaction clears what it remembered.
    const own = await t.tx(ben)
    expect(await canView(own.req, { shareGroup: group.id })).toBe(true)
    const [mine] = await membershipsOf(own.req)
    await payload.update({ collection: 'share-members' as never, id: mine!.id, data: { status: 'removed' } as never, overrideAccess: true, req: own.req })
    expect(await canView(own.req, { shareGroup: group.id })).toBe(false)
    await own.done()
  })

  it('does not keep a failed read, and gives nothing meanwhile', async () => {
    await t.join(group, ann, ben, 'viewer')
    const req = await reqFor(ben)
    const real = payload.find.bind(payload)
    let failed = false
    const spy = vi.spyOn(payload, 'find').mockImplementation(((args: { collection: string }) => {
      if (args.collection === 'share-members' && !failed) {
        failed = true
        return Promise.reject(new Error('database blip'))
      }
      return real(args as never)
    }) as never)
    expect(await canView(req, { shareGroup: group.id })).toBe(false)
    expect(failed).toBe(true)
    spy.mockRestore()
    expect(await canView(req, { shareGroup: group.id })).toBe(true)
  })

  it('can be turned off, and then every question reads again', async () => {
    const off = await startSite({ db: 'cache-off', sharing: { cacheMemberships: false, canInvite: ({ actorRole }) => actorRole === 'owner' } })
    try {
      const ot = toolkit(off.payload)
      const a = await ot.make('a@example.com', { staff: true })
      const g = await ot.newGroup(a)
      const req = (await createLocalReq({ user: ot.as(a) }, off.payload)) as PayloadRequest
      const spy = vi.spyOn(off.payload, 'find')
      await canView(req, { shareGroup: g.id })
      await canView(req, { shareGroup: g.id })
      expect(spy.mock.calls.filter((c: unknown[]) => (c[0] as { collection?: string }).collection === 'share-members').length).toBe(2)
    } finally {
      await off.stop()
    }
  })

  it('refuses a cacheMemberships that isn’t true or false', async () => {
    const { sharing } = await import('../src/index.js')
    expect(() => sharing({ kinds: [], refuseMember: false, cacheMemberships: 'sometimes' as never })({ collections: [] } as never)).toThrow(/cacheMemberships/)
  })
})
