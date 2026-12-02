import type { PayloadRequest } from 'payload'

import { refuse } from './groups.js'
import { refOf, signedIn } from './helpers.js'
import { GROUPS, MEMBERS, type MemberRef, type OwnerChangeEvent, type ResolvedSharing } from './types.js'

/**
 * Tells the host's `onOwnerChange` that a group's set of active Owners changed, inside the same transaction. A throw, a rejection
 * or a failed read refuses the change, which rolls back with its history row. No hook, no call. Organizations' left-out lists are not included.
 */
export async function ownerChanged(
  req: PayloadRequest,
  s: ResolvedSharing,
  groupId: string | number,
  change: { added: MemberRef[]; removed: MemberRef[]; cause: OwnerChangeEvent['cause'] },
): Promise<void> {
  const hook = s.onOwnerChange
  if (!hook) return
  try {
    const group = (await req.payload.findByID({ collection: GROUPS as never, id: groupId, depth: 0, overrideAccess: true, req })) as unknown as { id: string | number; kind: string }
    const found = await req.payload.find({
      collection: MEMBERS as never,
      where: { and: [{ group: { equals: groupId } }, { status: { equals: 'active' } }, { level: { equals: s.levels.owner.value } }] },
      pagination: false,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const owners = (found.docs as unknown as { member: unknown }[]).map((d) => refOf(d.member))
    if (!owners.length || owners.some((o) => !o)) throw new Error('owners can’t be read in full')
    await hook({
      req,
      group: { id: group.id, kind: group.kind },
      added: change.added,
      removed: change.removed,
      owners: owners as MemberRef[],
      cause: change.cause,
      by: signedIn(req, s)?.id ?? null,
    })
  } catch {
    throw refuse('This change can’t be recorded right now, so it wasn’t made.')
  }
}
