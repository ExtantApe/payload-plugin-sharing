import { randomBytes } from 'node:crypto'

import { createLocalReq, type Payload, type PayloadRequest } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { sharing, sharingEraser, type OwnerChangeEvent } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

/** The erasure helper: it replaces a deleted user with a stand-in, in the same transaction, and refuses what it can't do safely. */

const eraser = sharingEraser()
const PH = randomBytes(12).toString('hex')
let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
let ann: U, ben: U, cat: U, zed: U
let group: { id: string | number }
const events: OwnerChangeEvent[] = []
const erase = (req: PayloadRequest, who: U | string, requestId = 'req-1') => eraser.erase({ req, member: { relationTo: 'users', value: typeof who === 'string' ? who : who.id }, requestId })
const dropUser = (req: PayloadRequest, u: U) => payload.delete({ collection: 'users', id: u.id, overrideAccess: true, req })
const serverInvite = (u: U, level = 'viewer', g = group) => payload.create({ collection: 'share-members' as never, data: { group: g.id, member: t.ref(u), level } as never, overrideAccess: true }) as unknown as Promise<{ id: string | number }>
const model = (slug: string) => (payload.db as unknown as { collections: Record<string, { create: (d: object) => Promise<unknown>; updateOne: (f: object, u: object) => Promise<unknown> }> }).collections[slug]!
const eraseAndDrop = (u: U, requestId = 'req-1') =>
  t.inTx(null, async (req) => {
    await dropUser(req, u)
    return erase(req, u, requestId)
  })
const everything = async () => (await Promise.all(['share-groups', 'share-members', 'share-member-events', 'share-erasures'].map((c) => t.raw(c)))).flat().join('\n')

beforeAll(async () => {
  site = await startSite({
    sharing: {
      canInvite: ({ actorRole }) => actorRole === 'owner',
      onOwnerChange: (e) => {
        events.push(e)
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
  events.length = 0
  await t.wipe()
  await t.resetPeople()
  await model('users').create({ _id: PH, email: 'removed-person@example.invalid' })
  ann = await t.make('ann@example.com', { staff: true })
  ben = await t.make('ben@example.com')
  cat = await t.make('cat@example.com')
  zed = await t.make('zed@example.com')
  group = await t.newGroup(ann)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('configuration', () => {
  it('refuses anything but the made eraser and a placeholder in the users collection', () => {
    const run = (erasure: unknown) => sharing({ kinds: [], refuseMember: false, erasure: erasure as never })({ collections: [] } as never)
    expect(() => run({ eraser: { erase: async () => ({}) }, placeholder: { relationTo: 'users', value: '1' } })).toThrow(/erasure/)
    expect(() => run({ eraser, placeholder: { relationTo: 'organizations', value: '1' } })).toThrow(/erasure/)
    expect(() => run({ eraser, placeholder: { relationTo: 'users', value: '' } })).toThrow(/erasure/)
    expect(() => run({ eraser })).toThrow(/erasure/)
    expect(() => run(null)).toThrow(/erasure/)
    expect(() => run('yes')).toThrow(/erasure/)
    expect(() => run(false)).not.toThrow()
    expect(() => run(undefined)).not.toThrow()
  })

  it('refuses to start with versions on for a sharing collection', async () => {
    const config = await sharing({ kinds: [], refuseMember: false, allowWithoutTransactions: true, erasure: { eraser, placeholder: { relationTo: 'users', value: '1' } } })({ collections: [] } as never)
    const onInit = (config as { onInit: (p: never) => Promise<void> }).onInit
    const bad = { config: { collections: [{ slug: 'share-members', fields: [], versions: { drafts: false } }] } }
    await expect(onInit(bad as never)).rejects.toThrow(/versions/)
  })

  it('refuses a site that is not set up for erasure', async () => {
    const plain = await startSite({ db: 'plain' })
    try {
      const pt = toolkit(plain.payload)
      const u = await pt.make('plain@example.com')
      expect(await pt.refused(pt.inTx(null, (req) => erase(req, u)))).toMatch(/isn’t set up/)
    } finally {
      await plain.stop()
    }
  })

  it('refuses another eraser than the one the plugin was given', async () => {
    const other = sharingEraser()
    const err = await t.refused(t.inTx(null, (req) => other.erase({ req, member: { relationTo: 'users', value: ben.id }, requestId: 'x' })))
    expect(err).toMatch(/isn’t set up/)
  })
})

describe('refusals', () => {
  it('refuses a REST or GraphQL request', async () => {
    const x = await t.tx()
    x.req.payloadAPI = 'REST'
    expect(await t.refused(erase(x.req, ben))).toMatch(/server code/)
    await x.kill()
  })

  it('refuses without a transaction', async () => {
    const req = await createLocalReq({}, payload)
    const err = await t.refused(erase(req, ben))
    expect(err).toMatch(/transaction/i)
  })

  it('refuses a bad requestId, a bad user and the placeholder', async () => {
    for (const id of ['', 'has space', 'a@b.example', 'x'.repeat(201), 'ünï']) expect(await t.refused(t.inTx(null, (req) => erase(req, ben, id)))).toMatch(/valid requestId/)
    expect(await t.refused(t.inTx(null, (req) => eraser.erase({ req, member: { relationTo: 'organizations', value: ben.id }, requestId: 'r' })))).toMatch(/valid requestId/)
    expect(await t.refused(t.inTx(null, (req) => eraser.erase({ req, member: null as never, requestId: 'r' })))).toMatch(/valid requestId/)
    expect(await t.refused(t.inTx(null, (req) => erase(req, PH, 'r')))).toMatch(/placeholder can’t be erased/)
  })

  it('refuses when the placeholder does not exist', async () => {
    await payload.delete({ collection: 'users', id: PH, overrideAccess: true })
    await dropUser(await createLocalReq({}, payload), ben)
    expect(await t.refused(t.inTx(null, (req) => erase(req, ben)))).toMatch(/placeholder doesn’t exist/)
  })

  it('refuses while the user still exists', async () => {
    expect(await t.refused(t.inTx(null, (req) => erase(req, ben)))).toMatch(/Delete the user first/)
  })

  it('refuses for the last Owner of a group and changes nothing', async () => {
    const err = await t.refused(eraseAndDrop(ann))
    expect(err).toMatch(/last Owner of groups/)
    expect((await payload.find({ collection: 'users', where: { id: { equals: ann.id } }, overrideAccess: true })).totalDocs).toBe(1)
    expect((await t.rowOf(group, ann)).status).toBe('active')
    expect((await payload.find({ collection: 'share-erasures' as never, overrideAccess: true })).totalDocs).toBe(0)
  })

  it('refuses the whole call when a read fails', async () => {
    const x = await t.tx()
    await dropUser(x.req, ben)
    vi.spyOn(payload.db, 'findOne').mockRejectedValueOnce(new Error('boom'))
    expect(await t.refused(erase(x.req, ben))).toMatch(/couldn’t check this user/)
    await x.kill()
  })

  it('keeps the placeholder out of groups, memberships and access', async () => {
    const phUser = { id: PH }
    const g = await t.refused(payload.create({ collection: 'share-groups' as never, data: { name: 'X', kind: 'hobby', owner: { relationTo: 'users', value: PH } } as never, overrideAccess: true }))
    expect(g).toMatch(/kind of owner/)
    expect(await t.refused(serverInvite(phUser))).toMatch(/can’t be added/)
  })
})

describe('what it changes', () => {
  it('ends the memberships, replaces the person everywhere and tells the owner hook', async () => {
    const catRow = await t.join(group, ann, cat, 'owner')
    const benRow = await t.join(group, cat, ben, 'viewer')
    await t.change(cat, benRow.id, { status: 'removed' })
    await t.join(group, cat, zed, 'viewer')
    const res = await eraseAndDrop(cat)
    expect(res.repeated).toBe(false)
    expect(res.ended).toBe(1)
    expect(res.memberships).toBeGreaterThanOrEqual(3)
    const row = (await payload.findByID({ collection: 'share-members' as never, id: catRow.id, depth: 0, overrideAccess: true })) as unknown as Record<string, any>
    expect(row.status).toBe('removed')
    expect(String(row.member.value)).toBe(PH)
    expect(row.notes ?? null).toBeNull()
    const zedRow = (await t.rowOf(group, zed)) as Record<string, any>
    expect(String(zedRow.invitedBy?.id ?? zedRow.invitedBy)).toBe(PH)
    const benNow = (await t.rowOf(group, ben)) as Record<string, any>
    expect(String(benNow.removedBy?.id ?? benNow.removedBy)).toBe(PH)
    expect(await everything()).not.toContain(String(cat.id))
    const erased = (await t.events({ event: { equals: 'erase' } })) as Record<string, any>[]
    expect(erased.length).toBeGreaterThanOrEqual(1)
    expect(events.at(-1)).toMatchObject({ cause: 'erase', removed: [{ relationTo: 'users', value: PH }], by: null })
    expect(events.at(-1)!.owners.map((o) => String(o.value))).toEqual([String(ann.id)])
  })

  it('replaces the group owner when the erased user founded the group', async () => {
    const mine = await t.newGroup(ann, { name: 'Founded by ann' })
    await t.join(mine, ann, cat, 'owner')
    await t.change(ann, (await t.rowOf(mine, ann)).id, { level: 'viewer' })
    await eraseAndDrop(ann).catch(() => null)
    // ann is still the last Owner of the first group, so nothing happened. Hand that one over, then erase.
    await t.join(group, ann, ben, 'owner')
    await t.change(ann, (await t.rowOf(group, ann)).id, { status: 'removed' })
    await eraseAndDrop(ann)
    const g = (await payload.findByID({ collection: 'share-groups' as never, id: mine.id, depth: 0, overrideAccess: true })) as unknown as { owner: { value: unknown } }
    expect(String(g.owner.value)).toBe(PH)
    expect(await everything()).not.toContain(String(ann.id))
  })

  it('replaces the person in the left-out lists of organizations', async () => {
    const org = (await payload.create({ collection: 'organizations', data: { name: 'Made-up Co' } as never })) as unknown as U
    const row = await payload.create({ collection: 'share-members' as never, data: { group: group.id, member: { relationTo: 'organizations', value: org.id }, level: 'viewer' } as never, overrideAccess: true })
    await model('share-members').updateOne({ _id: row.id }, { $set: { vetoedPeople: [String(cat.id), String(ben.id)] } })
    await eraseAndDrop(cat)
    const raw = (await t.raw('share-members')).find((r) => r.includes('"organizations"'))!
    expect(raw).toContain(PH)
    expect(raw).toContain(String(ben.id))
    expect(raw).not.toContain(String(cat.id))
  })

  it('does nothing twice: the same requestId returns the first result', async () => {
    await t.join(group, ann, cat, 'viewer')
    const first = await eraseAndDrop(cat)
    const before = await everything()
    const again = await t.inTx(null, (req) => erase(req, cat))
    expect(again.repeated).toBe(true)
    expect(again.erasureId).toEqual(first.erasureId)
    expect(await everything()).toBe(before)
    expect((await payload.find({ collection: 'share-erasures' as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('is all or nothing: a rolled-back transaction leaves everything as it was', async () => {
    await t.join(group, ann, cat, 'viewer')
    const before = await everything()
    const x = await t.tx()
    await dropUser(x.req, cat)
    await erase(x.req, cat)
    await x.kill()
    expect(await everything()).toBe(before)
    expect((await payload.find({ collection: 'users', where: { id: { equals: cat.id } }, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('keeps the erasure record free of names: only a request id, a one-way hash and counts', async () => {
    await t.join(group, ann, cat, 'viewer')
    await eraseAndDrop(cat, 'ticket-42')
    const [rec] = await t.raw('share-erasures')
    const keys = Object.keys(JSON.parse(rec!)).sort()
    expect(keys).toEqual(['__v', '_id', 'createdAt', 'ended', 'events', 'memberships', 'requestId', 'updatedAt', 'userHash'].filter((k) => keys.includes(k)))
    expect(rec).not.toContain(String(cat.id))
    expect(rec).not.toContain(PH)
    expect(rec).not.toContain(String(ann.id))
  })
})

describe('the erasure record is closed', () => {
  it('cannot be read, made, changed or deleted through the API, even by server code that skips access', async () => {
    await t.join(group, ann, cat, 'viewer')
    const done = await eraseAndDrop(cat)
    const as = { user: t.as(ann), overrideAccess: false as const }
    expect(await t.refused(payload.find({ collection: 'share-erasures' as never, ...as }))).not.toBeNull()
    expect(await t.refused(payload.create({ collection: 'share-erasures' as never, data: { requestId: 'z' } as never, ...as }))).not.toBeNull()
    expect(await t.refused(payload.create({ collection: 'share-erasures' as never, data: { requestId: 'z' } as never, overrideAccess: true }))).not.toBeNull()
    expect(await t.refused(payload.update({ collection: 'share-erasures' as never, id: done.erasureId, data: { requestId: 'z' } as never, overrideAccess: true }))).not.toBeNull()
    expect(await t.refused(payload.delete({ collection: 'share-erasures' as never, id: done.erasureId, overrideAccess: true }))).not.toBeNull()
    expect((await payload.find({ collection: 'share-erasures' as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('has a unique requestId in the database', async () => {
    await model('share-erasures').create({ requestId: 'dup', memberships: 0, ended: 0, events: 0 })
    await expect(model('share-erasures').create({ requestId: 'dup', memberships: 0, ended: 0, events: 0 })).rejects.toThrow(/duplicate/i)
  })
})
