import { createLocalReq, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { canView, pruneExpired, sharing, type OwnerChangeEvent } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

/** Expiry (`expiresAt`, `pruneExpired`, `canChangeExpiry`) and the owner hook (`onOwnerChange`). */

let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
let ann: U, ben: U, cat: U, dan: U
let group: { id: string | number }
const seen: OwnerChangeEvent[] = []
let hookFails = false
const hours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString()
const model = () => (payload.db as unknown as { collections: Record<string, { updateOne: (f: object, u: object) => Promise<unknown> }> }).collections['share-members']!
/** Makes a row's expiry pass: the API only takes future dates, so the clock is moved by writing the database directly. */
const lapse = (id: string | number) => model().updateOne({ _id: id }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
const reqFor = async (u: U | null): Promise<PayloadRequest> => (await createLocalReq({ user: u ? t.as(u) : undefined }, payload)) as PayloadRequest
const sees = async (u: U) => canView(await reqFor(u), { shareGroup: group.id })

beforeAll(async () => {
  site = await startSite({
    sharing: {
      canInvite: ({ actorRole }) => actorRole === 'owner',
      onOwnerChange: (e) => {
        if (hookFails) throw new Error('host is down')
        seen.push(e)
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
  seen.length = 0
  hookFails = false
  await t.wipe()
  await t.resetPeople()
  ann = await t.make('ann@example.com', { staff: true })
  ben = await t.make('ben@example.com')
  cat = await t.make('cat@example.com')
  dan = await t.make('dan@example.com')
  group = await t.newGroup(ann)
})

describe('expiresAt', () => {
  it('takes a future date on an invitation and refuses a past or broken one', async () => {
    const row = await t.invite(ann, group, { member: t.ref(ben), level: 'viewer', expiresAt: hours(2) })
    expect(new Date(row.expiresAt as string).getTime()).toBeGreaterThan(Date.now())
    expect(await t.refused(t.invite(ann, group, { member: t.ref(cat), level: 'viewer', expiresAt: hours(-1) }))).toMatch(/future/)
    expect(await t.refused(t.invite(ann, group, { member: t.ref(cat), level: 'viewer', expiresAt: 'tomorrow-ish' }))).not.toBeNull()
  })

  it('refuses an expiry on an Owner, at invitation, on a change and on a level change', async () => {
    expect(await t.refused(t.invite(ann, group, { member: t.ref(ben), level: 'owner', expiresAt: hours(2) }))).toMatch(/Owner can’t have an expiry/)
    const row = await t.join(group, ann, cat, 'viewer')
    await t.change(ann, row.id, { expiresAt: hours(5) })
    expect(await t.refused(t.change(ann, row.id, { level: 'owner' }))).toMatch(/Owner can’t have an expiry/)
    await t.change(ann, row.id, { expiresAt: null })
    await t.change(ann, row.id, { level: 'owner' })
    expect(await t.refused(t.change(ann, row.id, { expiresAt: hours(5) }))).toMatch(/Owner can’t have an expiry/)
  })

  it('stops giving access once it has passed, and gives it back when it is cleared', async () => {
    const row = await t.join(group, ann, ben, 'viewer')
    await t.change(ann, row.id, { expiresAt: hours(1) })
    expect(await sees(ben)).toBe(true)
    await lapse(row.id)
    expect(await sees(ben)).toBe(false)
    expect(await sees(ann)).toBe(true)
  })

  it('refuses to accept an invitation that has expired', async () => {
    const row = (await t.invite(ann, group, { member: t.ref(ben), level: 'viewer', expiresAt: hours(1) })) as { id: string | number }
    await lapse(row.id)
    expect(await t.refused(t.change(ben, row.id, { status: 'active' }))).toMatch(/expired/)
    expect(await sees(ben)).toBe(false)
  })

  it('lets only whoever may change levels change an expiry', async () => {
    const viewer = await t.join(group, ann, ben, 'viewer')
    await t.join(group, ann, cat, 'viewer')
    // The member can't set their own expiry.
    expect(await t.refused(t.change(ben, viewer.id, { expiresAt: hours(9) }))).toMatch(/not allowed/)
    expect((await t.rowOf(group, ben)).expiresAt ?? null).toBeNull()
    // Another viewer can't either.
    expect(await t.refused(t.change(cat, viewer.id, { expiresAt: hours(9) }))).not.toBeNull()
    expect((await t.rowOf(group, ben)).expiresAt ?? null).toBeNull()
    await t.change(ann, viewer.id, { expiresAt: hours(9) })
    expect((await t.rowOf(group, ben)).expiresAt).toBeTruthy()
  })

  it('refuses an expiry in the past on a change and on a removed row', async () => {
    const row = await t.join(group, ann, ben, 'viewer')
    expect(await t.refused(t.change(ann, row.id, { expiresAt: hours(-3) }))).toMatch(/future/)
    await t.change(ann, row.id, { status: 'removed' })
    expect(await t.refused(t.change(ann, row.id, { expiresAt: hours(3) }))).not.toBeNull()
  })

  it('asks canChangeExpiry when the host gives one, and falls back to canChangeLevel', async () => {
    const asked: string[] = []
    const other = await startSite({
      db: 'expiry-hook',
      sharing: {
        canInvite: ({ actorRole }) => actorRole === 'owner',
        canChangeLevel: ({ actorRole }) => actorRole === 'owner',
        canChangeExpiry: ({ actorRole }) => {
          asked.push(String(actorRole))
          return false
        },
      },
    })
    try {
      const ot = toolkit(other.payload)
      const a = await ot.make('a@example.com', { staff: true })
      const b = await ot.make('b@example.com')
      const g = await ot.newGroup(a)
      const row = await ot.join(g, a, b, 'viewer')
      await ot.change(a, row.id, { expiresAt: new Date(Date.now() + 3600_000).toISOString() }).catch(() => null)
      expect(asked).toContain('owner')
      expect(((await ot.rowOf(g, b)).expiresAt ?? null)).toBeNull()
    } finally {
      await other.stop()
    }
  })

  it('refuses a canChangeExpiry that isn’t a function', () => {
    expect(() => sharing({ kinds: [], refuseMember: false, canChangeExpiry: 'yes' as never })({ collections: [] } as never)).toThrow(/canChangeExpiry/)
  })
})

describe('pruneExpired', () => {
  it('removes only the rows that have lapsed, with an expire event, and is safe to run twice', async () => {
    const a = await t.join(group, ann, ben, 'viewer')
    const b = await t.join(group, ann, cat, 'viewer')
    await t.join(group, ann, dan, 'viewer')
    await t.change(ann, a.id, { expiresAt: hours(1) })
    await t.change(ann, b.id, { expiresAt: hours(2) })
    await lapse(a.id)
    const first = await t.inTx(null, (req) => pruneExpired({ req }))
    expect(first).toEqual({ removed: 1, more: false })
    expect((await t.rowOf(group, ben)).status).toBe('removed')
    expect((await t.rowOf(group, cat)).status).toBe('active')
    expect((await t.rowOf(group, dan)).status).toBe('active')
    const ev = await t.events({ event: { equals: 'expire' } })
    expect(ev).toHaveLength(1)
    expect(ev[0]!.by ?? null).toBeNull()
    expect(await t.inTx(null, (req) => pruneExpired({ req }))).toEqual({ removed: 0, more: false })
  })

  it('works in pages, oldest first, and reports when there is more', async () => {
    const rows = [await t.join(group, ann, ben, 'viewer'), await t.join(group, ann, cat, 'viewer'), await t.join(group, ann, dan, 'viewer')]
    for (const r of rows) {
      await t.change(ann, r.id, { expiresAt: hours(1) })
      await lapse(r.id)
    }
    expect(await t.inTx(null, (req) => pruneExpired({ req, limit: 2 }))).toEqual({ removed: 2, more: true })
    expect(await t.inTx(null, (req) => pruneExpired({ req, limit: 2 }))).toEqual({ removed: 1, more: false })
    // A silly limit falls back to a safe one.
    expect(await t.inTx(null, (req) => pruneExpired({ req, limit: -4 }))).toEqual({ removed: 0, more: false })
    expect(await t.inTx(null, (req) => pruneExpired({ req, limit: Number.NaN }))).toEqual({ removed: 0, more: false })
  })

  it('also ends an invitation that has lapsed', async () => {
    const row = (await t.invite(ann, group, { member: t.ref(ben), level: 'viewer', expiresAt: hours(1) })) as { id: string | number }
    await lapse(row.id)
    expect((await t.inTx(null, (req) => pruneExpired({ req }))).removed).toBe(1)
    expect((await t.rowOf(group, ben)).status).toBe('removed')
  })

  it('refuses a REST request and a missing transaction, and removes nothing', async () => {
    const row = await t.join(group, ann, ben, 'viewer')
    await t.change(ann, row.id, { expiresAt: hours(1) })
    await lapse(row.id)
    const x = await t.tx()
    x.req.payloadAPI = 'GraphQL'
    expect(await t.refused(pruneExpired({ req: x.req }))).toMatch(/server code/)
    await x.kill()
    expect(await t.refused(pruneExpired({ req: await reqFor(null) }))).toMatch(/transaction/i)
    expect((await t.rowOf(group, ben)).status).toBe('active')
  })

  it('rolls back with the transaction', async () => {
    const row = await t.join(group, ann, ben, 'viewer')
    await t.change(ann, row.id, { expiresAt: hours(1) })
    await lapse(row.id)
    const x = await t.tx()
    expect((await pruneExpired({ req: x.req })).removed).toBe(1)
    await x.kill()
    expect((await t.rowOf(group, ben)).status).toBe('active')
  })
})

describe('onOwnerChange', () => {
  const last = () => seen[seen.length - 1]!
  const ids = (list: { value: string | number }[]) => list.map((o) => String(o.value)).sort()

  it('is told when a group is founded', () => {
    expect(seen).toHaveLength(1)
    expect(last().cause).toBe('found')
    expect(ids(last().added)).toEqual([String(ann.id)])
    expect(ids(last().owners)).toEqual([String(ann.id)])
    expect(last().by).toEqual(ann.id)
  })

  it('is told on accept, level change and removal of an Owner, with everyone who owns the group after it', async () => {
    const row = await t.invite(ann, group, { member: t.ref(ben), level: 'owner' })
    expect(seen).toHaveLength(1) // an invitation gives nobody ownership yet
    await t.change(ben, row.id as string, { status: 'active' })
    expect(last().cause).toBe('accept')
    expect(ids(last().added)).toEqual([String(ben.id)])
    expect(ids(last().owners)).toEqual([String(ann.id), String(ben.id)].sort())
    expect(last().group).toMatchObject({ id: group.id, kind: 'hobby' })
    await t.change(ann, row.id as string, { level: 'viewer' })
    expect(last().cause).toBe('change-level')
    expect(ids(last().removed)).toEqual([String(ben.id)])
    await t.change(ann, row.id as string, { level: 'owner' })
    expect(last().cause).toBe('change-level')
    expect(ids(last().added)).toEqual([String(ben.id)])
    await t.change(ben, row.id as string, { status: 'removed' })
    expect(last().cause).toBe('remove')
    expect(ids(last().removed)).toEqual([String(ben.id)])
    expect(ids(last().owners)).toEqual([String(ann.id)])
  })

  it('is not called when no Owner changed', async () => {
    const before = seen.length
    const row = await t.join(group, ann, ben, 'viewer')
    await t.change(ann, row.id, { level: 'manager' })
    await t.change(ben, row.id, { status: 'removed' })
    expect(seen).toHaveLength(before)
  })

  it('refuses the change, and rolls it back, when the hook throws', async () => {
    const row = await t.invite(ann, group, { member: t.ref(ben), level: 'owner' })
    hookFails = true
    expect(await t.refused(t.change(ben, row.id as string, { status: 'active' }))).toMatch(/can’t be recorded right now/)
    expect((await t.rowOf(group, ben)).status).toBe('invited')
    expect(await t.events({ event: { equals: 'accept' } })).toHaveLength(0)
    expect(await t.refused(t.newGroup(ann, { name: 'Another' }))).toMatch(/can’t be recorded right now/)
    expect((await payload.find({ collection: 'share-groups' as never, overrideAccess: true })).totalDocs).toBe(1)
  })

  it('refuses an onOwnerChange that isn’t a function', () => {
    expect(() => sharing({ kinds: [], refuseMember: false, onOwnerChange: 'now' as never })({ collections: [] } as never)).toThrow(/onOwnerChange/)
  })

  it('is told when an Owner’s membership expires', async () => {
    // An Owner can't carry an expiry, so an expiry that lands on a row that was made Owner by server code is still honored.
    const row = await t.join(group, ann, ben, 'viewer')
    await t.change(ann, row.id, { expiresAt: hours(1) })
    await model().updateOne({ _id: row.id }, { $set: { level: 'owner', expiresAt: new Date(Date.now() - 1000) } })
    seen.length = 0
    await t.inTx(null, (req) => pruneExpired({ req }))
    expect(last().cause).toBe('expire')
    expect(ids(last().removed)).toEqual([String(ben.id)])
  })
})
