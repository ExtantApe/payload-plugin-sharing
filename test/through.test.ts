import { createLocalReq, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { canEdit, canView, sharedWhere, shareGroupField, type HelperOptions } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

/** Records that get their group from a parent record: one hop, checked against the live config, and closed on anything odd. */

let site: Site
let payload: Payload
let t: ReturnType<typeof toolkit>
let ann: U, ben: U, cat: U, zed: U
let group: { id: string | number }
let album: { id: string | number }
let photo: { id: string | number; [k: string]: unknown }
const through = { collection: 'photos', field: 'album' }

const reqFor = async (u: U | null): Promise<PayloadRequest> => (await createLocalReq({ user: u ? t.as(u) : undefined }, payload)) as PayloadRequest

beforeAll(async () => {
  site = await startSite({
    collections: [
      { slug: 'albums', fields: [{ name: 'title', type: 'text' }, shareGroupField()], access: { read: () => true, create: () => true, update: () => true } },
      {
        slug: 'photos',
        fields: [
          { name: 'title', type: 'text' },
          { name: 'album', type: 'relationship', relationTo: 'albums' },
          { name: 'many', type: 'relationship', relationTo: 'albums', hasMany: true },
          { name: 'either', type: 'relationship', relationTo: ['albums', 'organizations'] },
          { name: 'plain', type: 'relationship', relationTo: 'organizations' },
        ],
        access: { read: ({ req }) => sharedWhere(req, { through }) },
      },
    ],
    sharing: { canInvite: ({ actorRole }) => actorRole === 'owner' },
  })
  payload = site.payload
  t = toolkit(payload)
})
afterAll(async () => {
  await site?.stop()
})
beforeEach(async () => {
  await t.wipe()
  await t.resetPeople()
  ann = await t.make('ann@example.com', { staff: true })
  ben = await t.make('ben@example.com')
  cat = await t.make('cat@example.com')
  zed = await t.make('zed@example.com')
  group = await t.newGroup(ann)
  await t.join(group, ann, ben, 'viewer')
  await t.join(group, ann, cat, 'manager')
  album = (await payload.create({ collection: 'albums', data: { title: 'Pond', shareGroup: group.id } as never, overrideAccess: true })) as unknown as { id: string | number }
  photo = (await payload.create({ collection: 'photos', data: { title: 'Heron', album: album.id } as never, overrideAccess: true })) as never
})

const view = async (u: U | null, doc: unknown = photo, options: HelperOptions = { through }) => canView(await reqFor(u), doc, options)
const edit = async (u: U | null, doc: unknown = photo, options: HelperOptions = { through }) => canEdit(await reqFor(u), doc, options)

describe('through, the parent decides', () => {
  it('lets members view and managers edit a record whose parent is in their group', async () => {
    expect(await view(ben)).toBe(true)
    expect(await edit(ben)).toBe(false)
    expect(await view(cat)).toBe(true)
    expect(await edit(cat)).toBe(true)
    expect(await view(ann)).toBe(true)
    expect(await edit(ann)).toBe(true)
  })

  it('gives nothing to a stranger or a signed-out request', async () => {
    expect(await view(zed)).toBe(false)
    expect(await edit(zed)).toBe(false)
    expect(await view(null)).toBe(false)
  })

  it('reads the parent from the database, so a populated or id-only link gives the same answer', async () => {
    expect(await view(ben, { album: { id: album.id, shareGroup: [] } })).toBe(true)
    expect(await view(ben, { album: album.id })).toBe(true)
  })

  it('refuses a record with no parent, a missing parent or a parent in no group', async () => {
    expect(await view(ben, { title: 'loose' })).toBe(false)
    expect(await view(ben, { album: '000000000000000000000000' })).toBe(false)
    const bare = (await payload.create({ collection: 'albums', data: { title: 'Nobody' } as never, overrideAccess: true })) as unknown as { id: string }
    expect(await view(ben, { album: bare.id })).toBe(false)
  })

  it('stops giving access when the member leaves', async () => {
    const row = await t.rowOf(group, ben)
    await t.change(ben, row.id, { status: 'removed' })
    expect(await view(ben)).toBe(false)
  })

  it('closes on a setup the plugin can’t trust', async () => {
    const bad: Record<string, HelperOptions> = {
      'nested through': { through: { ...through, through: { collection: 'x', field: 'y' } } as never },
      'a field with many parents': { through: { collection: 'photos', field: 'many' } },
      'a field with two kinds of parent': { through: { collection: 'photos', field: 'either' } },
      'a parent that holds no group field': { through: { collection: 'photos', field: 'plain' } },
      'an unknown collection': { through: { collection: 'nope', field: 'album' } },
      'an unknown field': { through: { collection: 'photos', field: 'nope' } },
      'a through that isn’t an object': { through: 'photos' as never },
      'a different group field than the parent has': { through, field: 'other' },
    }
    for (const [name, options] of Object.entries(bad)) {
      expect(await view(ben, photo, options), name).toBe(false)
      expect(await edit(cat, photo, options), name).toBe(false)
      expect(await sharedWhere(await reqFor(ben), options), name).toBe(false)
    }
  })

  it('has the same rule in a query: a member reads the photos of their albums and no others', async () => {
    const other = await t.newGroup(ann, { name: 'Other' })
    const album2 = (await payload.create({ collection: 'albums', data: { title: 'Other', shareGroup: other.id } as never, overrideAccess: true })) as unknown as { id: string }
    await payload.create({ collection: 'photos', data: { title: 'Hidden', album: album2.id } as never, overrideAccess: true })
    const mine = await payload.find({ collection: 'photos', user: t.as(ben), overrideAccess: false })
    expect(mine.docs.map((d) => d.title)).toEqual(['Heron'])
    expect(await t.refused(payload.find({ collection: 'photos', user: t.as(zed), overrideAccess: false }))).toMatch(/not allowed/)
    expect(await t.refused(payload.find({ collection: 'photos', overrideAccess: false }))).toMatch(/not allowed/)
    expect(await sharedWhere(await reqFor(ben), { through })).toEqual({ 'album.shareGroup': { in: [group.id] } })
  })
})
