import { commitTransaction, initTransaction, killTransaction, type PayloadRequest } from 'payload'

import { expiring } from './expiring.js'
import { noTransaction, refuse } from './groups.js'
import { clearMemberships, idOf, refOf, settings } from './helpers.js'
import { internals } from './members.js'
import { MEMBERS, type MemberRef } from './types.js'

const LIVE = ['invited', 'active']

/** The refusal for server-only helpers: a REST or GraphQL request, and anything its hooks call with that request. */
const serverOnly = (req: PayloadRequest) => {
  if (req.payloadAPI !== 'local') throw refuse('This runs only from server code.')
}
const needsTransaction = async (req: PayloadRequest) => {
  if (!(await req.transactionID)) throw noTransaction()
}

/**
 * Removes live memberships whose `expiresAt` has passed, oldest first, through the ordinary update path with the same request, so each
 * gets its history row (event `expire`), its `liveKey` and the audit hooks, as any removal by server code does. Run it from a scheduled
 * job. Local only, and needs the request's transaction. Safe to run twice: removed rows are skipped.
 */
export async function pruneExpired(args: { req: PayloadRequest; limit?: number }): Promise<{ removed: number; more: boolean }> {
  const { req } = args
  const s = settings(req)
  serverOnly(req)
  await needsTransaction(req)
  const asked = args.limit === undefined ? 100 : Math.floor(Number(args.limit))
  const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, 1000) : 100
  const found = await req.payload.find({
    collection: MEMBERS as never,
    where: { and: [{ status: { in: LIVE } }, { expiresAt: { less_than_equal: new Date().toISOString() } }] },
    sort: 'expiresAt',
    limit,
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const rows = found.docs as unknown as { id: string | number }[]
  const marked = expiring.get(req) ?? new Set<string>()
  expiring.set(req, marked)
  let removed = 0
  try {
    for (const row of rows) {
      marked.add(String(row.id))
      await req.payload.update({ collection: MEMBERS as never, id: row.id, data: { status: 'removed' } as never, overrideAccess: true, req })
      removed++
    }
  } finally {
    for (const row of rows) marked.delete(String(row.id))
    clearMemberships(req)
  }
  void s
  return { removed, more: rows.length === limit }
}

/**
 * Asks the host's veto again for every invited and active row an organization holds, for each person `peopleOf` lists now. Nothing
 * is written until every row has been judged. `add-only` (the default) can only take access away, so it may run from any request,
 * even inside the host's own hook on its organization members. `recompute` also lets back in people the veto now allows, and is local only.
 * A refusal of the organization itself ends the row as removed. A broken `peopleOf` or a veto that throws for the organization changes
 * nothing and throws, so called from the host's join hook it rolls back the person joining.
 */
export async function recheckOrganization(args: { req: PayloadRequest; organization: MemberRef; mode?: 'add-only' | 'recompute' }): Promise<{ rows: number; leftOut: number; letBackIn: number }> {
  const { req } = args
  const s = settings(req)
  const mode = args.mode ?? 'add-only'
  if (mode !== 'add-only' && mode !== 'recompute') throw refuse('Recheck has two modes: add-only and recompute.')
  if (mode === 'recompute') serverOnly(req)
  await needsTransaction(req)
  const org = refOf(args.organization)
  if (!org || org.relationTo === s.users || !s.memberTypes.includes(org.relationTo)) throw refuse('Recheck needs an organization.')
  const inner = internals.get(s)
  if (!inner) throw refuse('Recheck isn’t available.')

  const found = await req.payload.find({
    collection: MEMBERS as never,
    where: { and: [{ 'member.relationTo': { equals: org.relationTo } }, { 'member.value': { equals: org.value } }, { status: { in: LIVE } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const rows = found.docs as unknown as { id: string | number; group: unknown; level: string; vetoedPeople?: unknown }[]
  // Judge every row first. A throw here has written nothing.
  const judged: { row: (typeof rows)[number]; organizationRefused: boolean; left: string[] }[] = []
  for (const row of rows) {
    const group = await inner.loadGroup(req, row.group)
    if (!group) throw refuse('Unknown group.')
    judged.push({ row, ...(await inner.recheck(req, group, org, row.level, row.id)) })
  }
  let leftOut = 0
  let letBackIn = 0
  for (const { row, organizationRefused, left } of judged) {
    if (organizationRefused) {
      await req.payload.update({ collection: MEMBERS as never, id: row.id, data: { status: 'removed' } as never, overrideAccess: true, req })
      continue
    }
    const kept = Array.isArray(row.vetoedPeople) ? (row.vetoedPeople as unknown[]).map(String) : []
    const next = mode === 'recompute' ? [...new Set(left)] : [...new Set([...kept, ...left])]
    const added = next.filter((id) => !kept.includes(id)).length
    const dropped = kept.filter((id) => !next.includes(id)).length
    if (!added && !dropped) continue
    leftOut += added
    letBackIn += dropped
    // The left-out list is private to the plugin and isn't writable through the collection's hooks, so it goes through the adapter.
    await req.payload.db.updateOne({ collection: MEMBERS as never, id: row.id, data: { vetoedPeople: next }, req })
  }
  clearMemberships(req)
  return { rows: rows.length, leftOut, letBackIn }
}

/**
 * For hosts that can't hook their organizations: an hourly job that runs `recheckOrganization` (add-only) for each organization that holds a
 * live membership, a page at a time. Pass the returned `next` back as `after` until it is null. Local only. A person who joins an
 * organization keeps the access it gives until the job next runs.
 */
export async function recheckAllOrganizations(args: { req: PayloadRequest; after?: string; limit?: number }): Promise<{ checked: number; next: string | null; skipped: { organization: MemberRef; reason: string }[] }> {
  const { req } = args
  const s = settings(req)
  serverOnly(req)
  await needsTransaction(req)
  const asked = args.limit === undefined ? 50 : Math.floor(Number(args.limit))
  const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, 1000) : 50
  const found = await req.payload.find({
    collection: MEMBERS as never,
    where: { and: [{ 'member.relationTo': { not_equals: s.users } }, { status: { in: LIVE } }] },
    pagination: false,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const keys = new Map<string, MemberRef>()
  for (const d of found.docs as unknown as { member: unknown }[]) {
    const m = refOf(d.member)
    if (m && m.relationTo !== s.users) keys.set(JSON.stringify([m.relationTo, String(m.value)]), m)
  }
  const ordered = [...keys.keys()].sort()
  const todo = ordered.filter((k) => args.after === undefined || k > args.after).slice(0, limit)
  // One organization the plugin can't judge (deleted, a veto or peopleOf that throws) must not stop the rest. It is left as it was
  // (recheckOrganization judges every row before it writes, so a throw has written nothing), noted in `skipped`, and the cursor moves past it.
  const skipped: { organization: MemberRef; reason: string }[] = []
  for (const k of todo) {
    const organization = keys.get(k)!
    try {
      await recheckOrganization({ req, organization, mode: 'add-only' })
    } catch (error) {
      skipped.push({ organization, reason: (error as { isPublic?: boolean }).isPublic ? String((error as Error).message) : 'It could not be checked.' })
    }
  }
  const last = todo[todo.length - 1]
  return { checked: todo.length, skipped, next: todo.length === limit && last !== undefined && ordered.some((k) => k > last) ? last : null }
}

/**
 * Runs `fn` so every change in it commits together or not at all. With a transaction on `req` already, `fn` runs in it and the caller owns
 * it. Without one, a transaction is opened here, committed when `fn` returns and rolled back when it throws. Refuses when none can be
 * opened, whatever `allowWithoutTransactions` says. Each change inside is an ordinary call with the same `req`, so every rule applies.
 */
export async function sharingBatch<T>(req: PayloadRequest, fn: (req: PayloadRequest) => Promise<T>): Promise<T> {
  if (await req.transactionID) return fn(req)
  await initTransaction(req)
  if (!(await req.transactionID)) throw noTransaction()
  try {
    const out = await fn(req)
    await commitTransaction(req)
    return out
  } catch (error) {
    await killTransaction(req)
    // What the rolled-back changes made true (an acceptance, say) must not be read from the cache afterward.
    clearMemberships(req)
    throw error
  }
}
