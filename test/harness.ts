import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, commitTransaction, createLocalReq, getPayload, initTransaction, killTransaction, type CollectionConfig, type Payload, type PayloadRequest, type Plugin } from 'payload'

import { sharing, type SharingOptions } from '../src/index.js'

/**
 * A made-up site for the tests that need their own plugin options: users (staff may make groups, some are flagged
 * `minor`, some belong to an organization, a minor can name a guardian), organizations, and the plugin with small host
 * rules over the role the asker holds. Everything lives in an in-memory MongoDB replica set that `stop` shuts down.
 */
let sites = 0
export const PW = 'correct-horse-battery'

export type U = { id: string | number }
export type Site = { payload: Payload; stop: () => Promise<void> }

export async function startSite(over: { sharing?: Partial<SharingOptions>; collections?: CollectionConfig[]; plugins?: Plugin[]; db?: string } = {}): Promise<Site> {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  let payload: Payload | undefined
  try {
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri(over.db ?? 'sharing'), ensureIndexes: true }),
      collections: [
        {
          slug: 'users',
          auth: true,
          fields: [
            { name: 'staff', type: 'checkbox' },
            { name: 'minor', type: 'checkbox' },
            { name: 'org', type: 'relationship', relationTo: 'organizations' },
            { name: 'guardian', type: 'relationship', relationTo: 'users' },
          ],
        },
        { slug: 'organizations', fields: [{ name: 'name', type: 'text' }] },
        ...(over.collections ?? []),
      ],
      plugins: [
        sharing({
          memberTypes: ['organizations'],
          kinds: [{ value: 'hobby' }, { value: 'family' }, { value: 'brand', label: 'Brand' }],
          identities: ({ user }) => {
            const org = (user as { org?: unknown }).org
            return org ? [{ relationTo: 'organizations', value: ((org as { id?: unknown }).id ?? org) as string }] : []
          },
          canCreateGroup: ({ user }) => (user as { staff?: boolean }).staff === true,
          canInvite: ({ actorRole }) => actorRole === 'owner',
          canChangeLevel: ({ actorRole }) => actorRole === 'owner',
          peopleOf: async ({ organization }) => {
            const found = await payload!.find({ collection: 'users', where: { org: { equals: organization.value } }, pagination: false, overrideAccess: true })
            return found.docs.map((d) => ({ relationTo: 'users', value: d.id }))
          },
          refuseMember: () => null,
          ...over.sharing,
        }),
        ...(over.plugins ?? []),
      ],
    })
    payload = await getPayload({ config, key: `site-${++sites}` })
  } catch (error) {
    await mongo.stop()
    throw error
  }
  return {
    payload,
    stop: async () => {
      await payload?.db?.destroy?.()
      await mongo.stop()
    },
  }
}

export function toolkit(payload: Payload) {
  const as = (user: U) => ({ ...user, collection: 'users' }) as never
  const ref = (u: U, relationTo = 'users') => ({ relationTo, value: u.id })
  const make = (email: string, extra: Record<string, unknown> = {}) => payload.create({ collection: 'users', data: { email, password: PW, ...extra } as never }) as unknown as Promise<U>
  const refused = async (p: Promise<unknown>) => {
    try {
      await p
      return null
    } catch (e) {
      return (e as Error).message
    }
  }
  const newGroup = (user: U, extra: Record<string, unknown> = {}) =>
    payload.create({ collection: 'share-groups' as never, data: { name: 'Pond keepers', kind: 'hobby', ...extra } as never, user: as(user), overrideAccess: false }) as unknown as Promise<{ id: string | number }>
  const invite = (user: U | null, group: { id: string | number }, data: Record<string, unknown>) =>
    payload.create({ collection: 'share-members' as never, data: { group: group.id, ...data } as never, user: user ? as(user) : undefined, overrideAccess: false }) as unknown as Promise<Record<string, unknown>>
  const change = (user: U | null, id: unknown, data: Record<string, unknown>) =>
    payload.update({ collection: 'share-members' as never, id: id as never, data: data as never, user: user ? as(user) : undefined, overrideAccess: false }) as unknown as Promise<Record<string, unknown>>
  const rows = (where: Record<string, unknown> = {}) => payload.find({ collection: 'share-members' as never, where: where as never, pagination: false, overrideAccess: true })
  const rowOf = async (group: { id: string | number }, u: U, relationTo = 'users') => {
    const found = await rows({ and: [{ group: { equals: group.id } }, { 'member.value': { equals: u.id } }, { 'member.relationTo': { equals: relationTo } }] })
    return found.docs[0] as unknown as { id: string | number; level: string; status: string; [k: string]: unknown }
  }
  /** Invite then accept, so a member is active at a level. */
  const join = async (group: { id: string | number }, inviter: U, u: U, level: string) => {
    await invite(inviter, group, { member: ref(u), level })
    const r = await rowOf(group, u)
    await change(u, r.id, { status: 'active' })
    return r
  }
  const events = async (where: Record<string, unknown> = {}) =>
    (await payload.find({ collection: 'share-member-events' as never, where: where as never, sort: 'createdAt', pagination: false, overrideAccess: true })).docs as unknown as Record<string, unknown>[]
  /** The plugin's collections can't be deleted through Payload, so a test empties its own database directly. */
  const wipe = async () => {
    const collections = (payload.db as unknown as { collections: Record<string, { deleteMany: (f: object) => Promise<unknown> }> }).collections
    for (const c of ['share-member-events', 'share-members', 'share-groups', 'share-erasures']) await collections[c]?.deleteMany({})
  }
  const resetPeople = async () => {
    for (const c of ['users', 'organizations']) await payload.delete({ collection: c as never, where: { id: { exists: true } }, overrideAccess: true })
  }
  /** A local request with its own transaction, as a host's job would open. `done` commits; `kill` rolls back. */
  const tx = async (user: U | null = null) => {
    const req = await createLocalReq({ user: user ? as(user) : undefined }, payload)
    await initTransaction(req)
    return { req: req as PayloadRequest, done: () => commitTransaction(req), kill: () => killTransaction(req) }
  }
  /** Runs `fn` in one transaction that commits when it returns and rolls back when it throws. */
  const inTx = async <T>(user: U | null, fn: (req: PayloadRequest) => Promise<T>): Promise<T> => {
    const t = await tx(user)
    try {
      const out = await fn(t.req)
      await t.done()
      return out
    } catch (e) {
      await t.kill()
      throw e
    }
  }
  /** Every raw document in a collection, straight from the database, as text. */
  const raw = async (slug: string) => {
    const model = (payload.db as unknown as { collections: Record<string, { find: (f: object) => { lean: () => Promise<unknown[]> } }> }).collections[slug]!
    return (await model.find({}).lean()).map((d) => JSON.stringify(d))
  }
  return { as, ref, make, refused, newGroup, invite, change, rows, rowOf, join, events, wipe, resetPeople, tx, inTx, raw }
}
