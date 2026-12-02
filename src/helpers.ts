import type { PayloadRequest, Where } from 'payload'

import { GROUPS, MEMBERS, type MemberRef, type ResolvedSharing, type Role, type ShareMember } from './types.js'

/** The id of a document given as a document, an id, or nothing. */
export const idOf = (value: unknown): string | number | null => {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return idOf((value as { id?: unknown }).id)
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

/** A member reference from `{ relationTo, value }` where value may be an id or a populated document. */
export const refOf = (value: unknown): MemberRef | null => {
  if (!value || typeof value !== 'object') return null
  const v = value as { relationTo?: unknown; value?: unknown }
  const id = idOf(v.value)
  return typeof v.relationTo === 'string' && id !== null ? { relationTo: v.relationTo, value: id } : null
}

export const sameRef = (a: MemberRef, b: MemberRef) => a.relationTo === b.relationTo && String(a.value) === String(b.value)

export function settings(req: Pick<PayloadRequest, 'payload'>): ResolvedSharing {
  const s = (req.payload.config.custom as { sharing?: ResolvedSharing } | undefined)?.sharing
  if (!s) throw new Error('payload-plugin-sharing is not installed')
  return s
}

export const roleOf = (s: ResolvedSharing, level: unknown): Role | null =>
  (Object.keys(s.levels) as Role[]).find((r) => s.levels[r].value === level) ?? null

/** The signed-in user, only if they come from the users collection. */
export const signedIn = (req: PayloadRequest, s: ResolvedSharing) => {
  const user = req.user as ({ id: string | number; collection?: string } & Record<string, unknown>) | null
  return user && user.collection === s.users && idOf(user) !== null ? user : null
}

// Per-request caches live here, keyed by the request object, never in `req.context`, which the host can write.
const CACHE_MS = 10_000
const peopleCaches = new WeakMap<PayloadRequest, { at: number; map: Map<string, Promise<MemberRef[] | null>> }>()
const membershipCaches = new WeakMap<PayloadRequest, { key: string; at: number; rows: Promise<Membership[]> }>()

/** Forget what was kept for this request: its memberships, after anything that can change them. */
export const clearMemberships = (req: PayloadRequest) => {
  membershipCaches.delete(req)
}

/** Whether `peopleOf` lists the user for the organization. Asked once per organization per request. A throw is a no. */
async function listsUser(req: PayloadRequest, s: ResolvedSharing, org: MemberRef, userId: string | number): Promise<boolean> {
  let kept = peopleCaches.get(req)
  if (!kept || Date.now() - kept.at >= CACHE_MS) peopleCaches.set(req, (kept = { at: Date.now(), map: new Map() }))
  const cache = kept.map
  const key = JSON.stringify([org.relationTo, String(org.value)])
  if (!cache.has(key)) {
    cache.set(
      key,
      (async () => {
        try {
          const ask = s.peopleOf
          if (typeof ask !== 'function') return null
          const people = await ask({ req, organization: org })
          return Array.isArray(people) ? people.map((p) => refOf(p)).filter((p): p is MemberRef => !!p) : null
        } catch {
          return null
        }
      })(),
    )
  }
  const people = await cache.get(key)!
  return !!people && people.some((p) => p.relationTo === s.users && String(p.value) === String(userId))
}

/** The user plus whatever the host's `identities` hook adds. Throws if the hook throws; callers fail closed. */
export async function identitiesOf(req: PayloadRequest, s = settings(req)): Promise<MemberRef[]> {
  const user = signedIn(req, s)
  if (!user) return []
  // The erasure placeholder never holds access: signed in as it, or named by `identities`, it gets nothing.
  const placeholder = s.erasure?.placeholder
  if (placeholder && sameRef(placeholder, { relationTo: s.users, value: user.id })) return []
  const refs: MemberRef[] = [{ relationTo: s.users, value: user.id }]
  if (s.identities) {
    for (const raw of await s.identities({ req, user })) {
      const ref = refOf(raw)
      if (!ref || !s.memberTypes.includes(ref.relationTo) || refs.some((r) => sameRef(r, ref)) || (placeholder && sameRef(placeholder, ref))) continue
      // An organization counts only while the host's `peopleOf` lists this user for it. If that throws, the identity is dropped.
      if (ref.relationTo !== s.users && typeof s.peopleOf === 'function' && !(await listsUser(req, s, ref, user.id))) continue
      refs.push(ref)
    }
  }
  return refs
}

export const whereRefs = (refs: MemberRef[]): Where =>
  ({ or: refs.map((r) => ({ and: [{ 'member.relationTo': { equals: r.relationTo } }, { 'member.value': { equals: r.value } }] })) }) as unknown as Where

export type Membership = { id: string | number; group: string | number; level: string; role: Role }

/** The active memberships the signed-in user has, directly or through an identity. Throws on a read error. */
export async function membershipsOf(req: PayloadRequest, options: { group?: string | number } = {}): Promise<Membership[]> {
  const s = settings(req)
  const user = signedIn(req, s)
  if (!user) return []
  const key = `${user.collection}:${String(user.id)}`
  let all: Promise<Membership[]>
  const kept = s.cacheMemberships ? membershipCaches.get(req) : undefined
  if (kept && kept.key === key && Date.now() - kept.at < CACHE_MS) all = kept.rows
  else {
    const rows = loadMemberships(req, s)
    all = rows
    if (s.cacheMemberships) {
      const entry = { key, at: Date.now(), rows }
      membershipCaches.set(req, entry)
      // A failed read is not kept: the next call asks again, and fails closed again if it still fails.
      rows.catch(() => {
        if (membershipCaches.get(req) === entry) membershipCaches.delete(req)
      })
    }
  }
  const list = await all
  return options.group === undefined ? list : list.filter((m) => String(m.group) === String(options.group))
}

/** The expiry clause: a row with no expiry, or one still in the future. `now` is taken once per read from the server clock. */
export const notExpired = (now = new Date().toISOString()): Where =>
  ({ or: [{ expiresAt: { exists: false } }, { expiresAt: { equals: null } }, { expiresAt: { greater_than: now } }] }) as unknown as Where

async function loadMemberships(req: PayloadRequest, s: ResolvedSharing): Promise<Membership[]> {
  const refs = await identitiesOf(req, s)
  if (!refs.length) return []
  const and: Where[] = [{ status: { equals: 'active' } }, whereRefs(refs), notExpired()]
  const found = await req.payload.find({ collection: MEMBERS as never, where: { and }, pagination: false, depth: 0, overrideAccess: true, req })
  const out: Membership[] = []
  const me = String(signedIn(req, s)?.id ?? '')
  for (const d of found.docs as unknown as ShareMember[]) {
    // An organization joined with someone behind it left out by the host's veto: that person gets nothing through it for this group.
    const left = (d as unknown as { vetoedPeople?: unknown }).vetoedPeople
    const member = refOf(d.member)
    if (member && member.relationTo !== s.users && Array.isArray(left) && left.map(String).includes(me)) continue
    const role = roleOf(s, d.level)
    const group = idOf(d.group)
    if (role && group !== null) out.push({ id: d.id as string | number, group, level: d.level, role })
  }
  return out
}

const RANK: Record<Role, number> = { viewer: 1, manager: 2, owner: 3 }
const best = (rows: Membership[]): Role | null => rows.reduce<Role | null>((a, m) => (a === null || RANK[m.role] > RANK[a] ? m.role : a), null)

/** The highest role the signed-in user holds in one group, or null. Throws on a read error. */
export async function roleIn(req: PayloadRequest, group: string | number): Promise<Role | null> {
  return best(await membershipsOf(req, { group }))
}

type Need = 'view' | 'edit' | 'own'
const allows = (role: Role, need: Need) => (need === 'view' ? true : need === 'edit' ? role !== 'viewer' : role === 'owner')

/** Ids of the groups where the signed-in user has at least this much access. Throws on a read error. */
export async function groupIdsFor(req: PayloadRequest, need: Need = 'view'): Promise<(string | number)[]> {
  const ids = new Set<string | number>()
  for (const m of await membershipsOf(req)) if (allows(m.role, need)) ids.add(m.group)
  return [...ids]
}

/** One hop to a parent record that holds the group: `field` on `collection` is a relationship to the parent. */
export type ThroughOptions = { /** The collection the access rule is on. */ collection: string; /** A top-level relationship field on it, with one `relationTo` and no `hasMany`. */ field: string }

export type HelperOptions = {
  /** The field that holds the group or groups. Default `shareGroup`. With `through`, it is the field on the parent collection. */
  field?: string
  /** For records that get their group from a parent, such as photos in an album. One hop only. */
  through?: ThroughOptions
}

const groupsOf = (doc: unknown, field: string): (string | number)[] => {
  const v = doc && typeof doc === 'object' ? (doc as Record<string, unknown>)[field] : null
  return (Array.isArray(v) ? v : [v]).map(idOf).filter((x): x is string | number => x !== null)
}

type Hop = { parent: string; field: string; through: ThroughOptions }

/** The parent collection `through` leads to, or null when it can't be trusted. Checked against the live config on every call. */
function hopOf(req: PayloadRequest, options: HelperOptions): Hop | null {
  const t = options.through as (ThroughOptions & { through?: unknown }) | undefined
  if (!t || typeof t !== 'object' || typeof t.collection !== 'string' || typeof t.field !== 'string' || 'through' in t) return null
  const field = options.field ?? 'shareGroup'
  const child = req.payload.collections[t.collection as never] as { config?: { fields?: Record<string, unknown>[] } } | undefined
  const link = child?.config?.fields?.find((f) => f.name === t.field && f.type === 'relationship') as { relationTo?: unknown; hasMany?: unknown; localized?: unknown } | undefined
  if (!link || typeof link.relationTo !== 'string' || link.hasMany || link.localized) return null
  const parent = req.payload.collections[link.relationTo as never] as { config?: { fields?: { name?: string; custom?: Record<string, unknown> }[] } } | undefined
  if (!parent?.config?.fields?.some((f) => f.name === field && f.custom?.sharingGroupField)) return null
  return { parent: link.relationTo, field, through: t }
}

async function can(req: PayloadRequest, doc: unknown, need: Need, options: HelperOptions): Promise<boolean> {
  try {
    let groups: (string | number)[]
    if (options.through !== undefined) {
      const hop = hopOf(req, options)
      if (!hop) return false
      const parentId = idOf(doc && typeof doc === 'object' ? (doc as Record<string, unknown>)[hop.through.field] : null)
      if (parentId === null) return false
      const parent = await req.payload.findByID({ collection: hop.parent as never, id: parentId, depth: 0, overrideAccess: true, req }).catch(() => null)
      if (!parent) return false
      groups = groupsOf(parent, hop.field)
    } else groups = groupsOf(doc, options.field ?? 'shareGroup')
    if (!groups.length) return false
    const mine = new Set((await groupIdsFor(req, need)).map(String))
    return groups.some((g) => mine.has(String(g)))
  } catch {
    return false
  }
}

/** Whether the signed-in user may see a record, because they are active in one of its groups. Any error is false. */
export const canView = (req: PayloadRequest, doc: unknown, options: HelperOptions = {}) => can(req, doc, 'view', options)

/** Whether the signed-in user may edit a record: Owner or Manager in one of its groups. Any error is false. */
export const canEdit = (req: PayloadRequest, doc: unknown, options: HelperOptions = {}) => can(req, doc, 'edit', options)

/**
 * A `where` for the host's read or update access: the records in groups the user may view (or edit). Returns false when
 * there are none or on any error. Combine it with the host's own rules using `or`. With `through`, the records whose parent is in those groups.
 */
export async function sharedWhere(req: PayloadRequest, options: HelperOptions & { need?: 'view' | 'edit' } = {}): Promise<Where | false> {
  try {
    let path = options.field ?? 'shareGroup'
    if (options.through !== undefined) {
      const hop = hopOf(req, options)
      if (!hop) return false
      path = `${hop.through.field}.${hop.field}`
    }
    const ids = await groupIdsFor(req, options.need ?? 'view')
    return ids.length ? ({ [path]: { in: ids } } as Where) : false
  } catch {
    return false
  }
}
