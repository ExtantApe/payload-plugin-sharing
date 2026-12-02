import { createHmac } from 'node:crypto'

import type { CollectionConfig, PayloadRequest } from 'payload'

import { checkIncoming, noTransaction, refuse } from './groups.js'
import { clearMemberships, idOf, refOf, sameRef, settings } from './helpers.js'
import { ERASURES, EVENTS, GROUPS, MEMBERS, type EraseArgs, type EraseResult, type MemberRef, type ResolvedSharing, type SharingEraser, type SharingOptions } from './types.js'
import { ownerChanged } from './owners.js'

/** Every eraser `sharingEraser()` made. Only a member of this set can be configured. */
const made = new WeakSet<object>()
export const isMadeEraser = (value: unknown): value is SharingEraser => typeof value === 'object' && value !== null && made.has(value)

/**
 * Makes the one object that can erase a user. Give it to the plugin's `erasure.eraser` option and call `erase` on it from the
 * host's own erasure job. There is no route, endpoint or mutation for it, so code that doesn't hold the object can't erase.
 */
export function sharingEraser(): SharingEraser {
  const eraser: SharingEraser = { erase: (args) => erase(eraser, args) }
  made.add(eraser)
  return Object.freeze(eraser)
}

const denied = (message: string) => refuse(message)
const REQUEST_ID = /^[A-Za-z0-9_:-]{1,200}$/

type Row = Record<string, unknown> & { id: string | number }
type Db = {
  find: (a: Record<string, unknown>) => Promise<{ docs: Row[] }>
  findOne: (a: Record<string, unknown>) => Promise<Row | null>
  updateOne: (a: Record<string, unknown>) => Promise<unknown>
  create: (a: Record<string, unknown>) => Promise<Row>
}

async function erase(self: SharingEraser, args: EraseArgs): Promise<EraseResult> {
  const { req } = args
  let s: ResolvedSharing
  try {
    s = settings(req)
  } catch {
    throw denied('Erasure isn’t set up for this site.')
  }
  // 1. Only the object the plugin was given can erase.
  if (!s.erasure || s.erasure.eraser !== self) throw denied('Erasure isn’t set up for this site.')
  // 2. Server code only: a REST or GraphQL request, and anything its hooks call with that request, is refused.
  if (req.payloadAPI !== 'local') throw denied('Erasure runs only from server code.')
  // 3. A transaction is always needed here, whatever `allowWithoutTransactions` says.
  if (!(await req.transactionID)) throw noTransaction()
  // 4. A user and a valid requestId.
  const user = refOf(args.member)
  const requestId = args.requestId
  if (!user || user.relationTo !== s.users || typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw denied('Erasure needs a user and a valid requestId.')
  const P = s.erasure.placeholder
  // 5. The placeholder can't be erased.
  if (sameRef(P, user)) throw denied('The placeholder can’t be erased.')

  const db = req.payload.db as unknown as Db
  const U = String(user.value)
  const live = ['invited', 'active']
  // 6 to 8, with every read inside one try so a failed read refuses the whole call (9).
  let placeholderFound = false
  let userFound = true
  let lastOwner: (string | number)[] = []
  let liveGroups: (string | number)[] = []
  try {
    placeholderFound = !!(await db.findOne({ collection: P.relationTo, where: { id: { equals: P.value } }, req }))
    userFound = !!(await db.findOne({ collection: user.relationTo, where: { id: { equals: user.value } }, req }))
    if (placeholderFound && !userFound) {
      lastOwner = await soleOwnerGroups(req, s, db, user, P)
      liveGroups = await groupsWithLiveRows(db, req, s, user, live)
    }
  } catch {
    throw denied('Erasure couldn’t check this user, so nothing was changed.')
  }
  if (!placeholderFound) throw denied('The erasure placeholder doesn’t exist.')
  if (userFound) throw denied('Delete the user first, in the same transaction.')
  if (lastOwner.length) throw denied(`This user is the last Owner of groups ${lastOwner.join(', ')}. Make someone else an Owner first, in the same transaction.`)

  // Writes. Everything below goes through the adapter, which runs no collection hooks and no access, so the append-only and
  // fixed-field rules stay as they are for every other path, and no host audit hook (whose payload would carry the identity) runs.
  const repeat = await db.findOne({ collection: ERASURES, where: { requestId: { equals: requestId } }, req })
  // A keyed hash of the user's id (never the id), so a repeat can be told apart from a reused requestId for someone else.
  const who = createHmac('sha256', String(req.payload.secret)).update(JSON.stringify([user.relationTo, U])).digest('hex')
  if (repeat) {
    if (repeat.userHash !== who) throw denied('That requestId was used for a different user, or your Payload secret has changed since it was used. Use a new one, nothing was changed.')
    return { erasureId: repeat.id, repeated: true, memberships: Number(repeat.memberships) || 0, ended: Number(repeat.ended) || 0, events: Number(repeat.events) || 0 }
  }

  // Lock each group the user is live in, then check the last-Owner rule again under the locks.
  const ordered = [...new Set(liveGroups.map(String))].sort()
  for (const id of ordered) {
    const fresh = (await req.payload.findByID({ collection: GROUPS as never, id, depth: 0, overrideAccess: true, req })) as unknown as { lock?: number }
    await req.payload.update({ collection: GROUPS as never, id, data: { lock: (fresh.lock ?? 0) + 1 } as never, overrideAccess: true, req })
  }
  const again = await soleOwnerGroups(req, s, db, user, P).catch(() => {
    throw denied('Erasure couldn’t check this user, so nothing was changed.')
  })
  if (again.length) throw denied(`This user is the last Owner of groups ${again.join(', ')}. Make someone else an Owner first, in the same transaction.`)

  const now = new Date().toISOString()
  const touched = new Set<string>()
  let ended = 0
  let events = 0
  const ownerLosses = new Map<string, MemberRef[]>()

  // A group the user founded names someone else as its first owner now: the placeholder.
  for await (const row of pages(db, req, GROUPS, { and: [{ 'owner.relationTo': { equals: user.relationTo } }, { 'owner.value': { equals: user.value } }] })) {
    await db.updateOne({ collection: GROUPS, id: row.id, data: { owner: { relationTo: P.relationTo, value: P.value } }, req })
  }

  // The user's own membership rows.
  for await (const row of pages(db, req, MEMBERS, { and: [{ 'member.relationTo': { equals: user.relationTo } }, { 'member.value': { equals: user.value } }] })) {
    const status = String(row.status)
    const data: Record<string, unknown> = { member: { relationTo: P.relationTo, value: P.value }, notes: null }
    const wasLive = live.includes(status)
    if (wasLive) {
      Object.assign(data, { status: 'removed', removedAt: now, removedBy: null, liveKey: `ended:${String(row.id)}` })
      ended++
      if (status === 'active' && row.level === s.levels.owner.value) {
        const group = String(idOf(row.group))
        ownerLosses.set(group, [...(ownerLosses.get(group) ?? []), P])
      }
    }
    await db.updateOne({ collection: MEMBERS, id: row.id, data, req })
    await db.create({
      collection: EVENTS,
      data: {
        event: 'erase',
        group: idOf(row.group),
        membership: row.id,
        memberType: P.relationTo,
        memberId: String(P.value),
        level: row.level,
        previousLevel: null,
        status: 'removed',
        previousStatus: status,
        by: null,
        createdAt: now,
        updatedAt: now,
      },
      req,
    })
    events++
    touched.add(String(row.id))
  }

  // Other people's rows that name the user as who invited or removed them.
  for (const field of ['invitedBy', 'removedBy'] as const) {
    for await (const row of pages(db, req, MEMBERS, { [field]: { equals: user.value } })) {
      await db.updateOne({ collection: MEMBERS, id: row.id, data: { [field]: P.value }, req })
      touched.add(String(row.id))
    }
  }

  // Organizations that left the user out. `vetoedPeople` is a JSON list, so it is searched in memory in pages by id.
  let after: string | number | null = null
  for (;;) {
    const found: { docs: Row[] } = await db.find({ collection: MEMBERS, where: after === null ? { vetoedPeople: { exists: true } } : { and: [{ vetoedPeople: { exists: true } }, { id: { greater_than: after } }] }, sort: 'id', limit: 100, pagination: false, req })
    if (!found.docs.length) break
    for (const row of found.docs) {
      after = row.id
      const list = Array.isArray(row.vetoedPeople) ? (row.vetoedPeople as unknown[]).map(String) : []
      if (!list.includes(U)) continue
      const next = [...new Set(list.map((v) => (v === U ? String(P.value) : v)))]
      await db.updateOne({ collection: MEMBERS, id: row.id, data: { vetoedPeople: next }, req })
      touched.add(String(row.id))
    }
  }

  // History rows about the user, and rows the user made.
  for await (const row of pages(db, req, EVENTS, { and: [{ memberType: { equals: user.relationTo } }, { memberId: { equals: U } }] })) {
    await db.updateOne({ collection: EVENTS, id: row.id, data: { memberType: P.relationTo, memberId: String(P.value) }, req })
    events++
  }
  for await (const row of pages(db, req, EVENTS, { by: { equals: user.value } })) {
    await db.updateOne({ collection: EVENTS, id: row.id, data: { by: P.value }, req })
    events++
  }

  const memberships = touched.size
  const record = await db.create({ collection: ERASURES, data: { requestId, userHash: who, memberships, ended, events, createdAt: now, updatedAt: now }, req })
  clearMemberships(req)

  // Owners who were erased leave their groups: tell the host, with the placeholder standing in.
  for (const [group, removed] of ownerLosses) await ownerChanged(req, s, group, { added: [], removed, cause: 'erase' })
  return { erasureId: record.id, repeated: false, memberships, ended, events }
}

/** Rows matching `where`, read in pages of 100. The caller's write makes each row stop matching, so the next page starts clean. */
async function* pages(db: Db, req: PayloadRequest, collection: string, where: Record<string, unknown>): AsyncGenerator<Row> {
  for (;;) {
    const found = await db.find({ collection, where, limit: 100, pagination: false, req })
    if (!found.docs.length) return
    for (const row of found.docs) yield row
  }
}

async function groupsWithLiveRows(db: Db, req: PayloadRequest, s: ResolvedSharing, user: MemberRef, live: string[]): Promise<(string | number)[]> {
  const out: (string | number)[] = []
  const found = await db.find({
    collection: MEMBERS,
    where: { and: [{ 'member.relationTo': { equals: user.relationTo } }, { 'member.value': { equals: user.value } }, { status: { in: live } }] },
    pagination: false,
    req,
  })
  for (const row of found.docs) {
    const g = idOf(row.group)
    if (g !== null) out.push(g)
  }
  return out
}

/** Groups where the user holds an active Owner row and no other active Owner row (other than the placeholder) exists. */
async function soleOwnerGroups(req: PayloadRequest, s: ResolvedSharing, db: Db, user: MemberRef, P: MemberRef): Promise<(string | number)[]> {
  const mine = await db.find({
    collection: MEMBERS,
    where: { and: [{ 'member.relationTo': { equals: user.relationTo } }, { 'member.value': { equals: user.value } }, { status: { equals: 'active' } }, { level: { equals: s.levels.owner.value } }] },
    pagination: false,
    req,
  })
  const out: (string | number)[] = []
  for (const row of mine.docs) {
    const group = idOf(row.group)
    if (group === null) continue
    const owners = await db.find({ collection: MEMBERS, where: { and: [{ group: { equals: group } }, { status: { equals: 'active' } }, { level: { equals: s.levels.owner.value } }] }, pagination: false, req })
    const others = owners.docs.filter((o) => {
      const m = refOf(o.member)
      return String(o.id) !== String(row.id) && !(m && (sameRef(m, user) || sameRef(m, P)))
    })
    if (!others.length) out.push(group)
  }
  return [...new Set(out.map(String))].sort()
}

/** The record that a request was handled. It names no one: no user, no placeholder and no one who ran it. */
export function erasuresCollection(s: ResolvedSharing, opts: SharingOptions): CollectionConfig {
  const stop = () => {
    throw refuse('Erasure records are written only by the erasure helper.')
  }
  return {
    slug: ERASURES,
    labels: { singular: 'Share erasure', plural: 'Share erasures' },
    admin: { group: opts.adminGroup ?? 'Sharing', hidden: true, defaultColumns: ['requestId', 'memberships', 'ended', 'events'], description: 'Proof that an erasure request was handled. Holds no identity.' },
    disableDuplicate: true,
    access: { create: () => false, read: () => false, update: () => false, delete: () => false },
    fields: [
      { name: 'requestId', type: 'text', required: true, unique: true, index: true },
      { name: 'userHash', type: 'text', admin: { hidden: true } },
      { name: 'memberships', type: 'number', required: true },
      { name: 'ended', type: 'number', required: true },
      { name: 'events', type: 'number', required: true },
    ],
    hooks: { beforeOperation: [checkIncoming], beforeDelete: [stop], beforeChange: [stop] },
  }
}
