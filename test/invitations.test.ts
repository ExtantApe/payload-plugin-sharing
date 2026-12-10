import { answerOffer, invitations } from '@extantape/payload-plugin-invitations'
import { createLocalReq, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { roleIn, sharingBatch, type MemberArgs, type OwnerChangeEvent, type Role } from '../src/index.js'
import { startSite, toolkit, type Site, type U } from './harness.js'

type Grant = Parameters<typeof invitations>[0]['grant']
const shareLevel = (level: unknown) => level === 'viewer' || level === 'manager' || level === 'owner'

// Before-fix checks for the lead's run: trusting the answer's level breaks the
// level test. Skipping canInvite breaks late denial and demotion. Checking as
// the answerer breaks successful grants. Without the batch, the accept-only
// veto and the throwing Owner hook leave the invited row and its event behind.
async function grantShare({ req, invitation, offer, user }: Parameters<Grant>[0]) {
  const level = invitation.shareLevel
  const target = offer.target
  const sender = invitation.invitedBy
  const keeperId = typeof sender === 'object' ? sender?.id : sender
  if (offer.kind !== 'share' || target?.relationTo !== 'share-groups' || !shareLevel(level) || keeperId == null) {
    throw new Error('Invalid share offer.')
  }
  if (await req.transactionID) throw new Error('Answer outside a transaction.')

  const { payload } = req
  await sharingBatch({ ...req }, async (batchReq) => {
    const keeper = await payload.findByID({
      collection: 'users', id: keeperId, depth: 0, overrideAccess: true, req: batchReq,
    })
    const keeperReq: PayloadRequest = { ...batchReq, user: { ...keeper, collection: 'users' } }
    const member = { relationTo: 'users', value: user.id }
    const data = { group: target.value, member, level }
    // Ask Sharing's canInvite through the collection's create access as the keeper.
    const canCreate = payload.collections['share-members']?.config.access?.create
    if ((await canCreate?.({ req: keeperReq, data })) !== true) {
      throw new Error('The keeper cannot invite at this level.')
    }
    const row = await payload.create({
      collection: 'share-members', data, depth: 0, overrideAccess: true,
      req: { ...batchReq, user: null },
    })
    if (row.status !== 'invited' || row.level !== level || String(row.group) !== String(target.value) ||
        row.member?.relationTo !== member.relationTo || String(row.member.value) !== String(member.value)) {
      throw new Error('The saved membership differs from the offer.')
    }
    const active = await payload.update({
      collection: 'share-members', id: row.id, data: { status: 'active' },
      overrideAccess: false, req: { ...batchReq, user: { ...user, collection: 'users' } },
    })
    if (active.status !== 'active' || active.level !== level) throw new Error('The offer was not activated.')
  })
}

let site: Site
let t: ReturnType<typeof toolkit>
let keeper: U
let recipient: U
let group: U
let recipientEmail: string
let token: string | null
let sequence = 0
let denyManager = false
let vetoAt: 'invite' | 'accept' | null = null
let refuseOwner = false
const ownerChanged = vi.fn((event: OwnerChangeEvent) => {
  if (refuseOwner && event.cause === 'accept') throw new Error('Owner change refused.')
})
const allowsLevel = (role: Role | null, level: unknown) =>
  role === 'owner' && shareLevel(level) && !(denyManager && level === 'manager')
const canInviteMember = vi.fn(({ actorRole, member, user }: MemberArgs) =>
  user.staff === true && allowsLevel(actorRole, member.level))

beforeAll(async () => {
  site = await startSite({
    sharing: {
      canInvite: canInviteMember,
      refuseMember: ({ subject, action }) => subject.minor && action === vetoAt ? 'Membership refused.' : null,
      onOwnerChange: ownerChanged,
    },
    plugins: [
      invitations({
        offers: [{ value: 'share', label: 'Share a group', relationTo: ['share-groups'] }],
        overrides: {
          fields: [{ name: 'shareLevel', type: 'select', required: true, options: ['viewer', 'manager', 'owner'] }],
        },
        canInvite: async ({ req, data, operation }) => {
          if (req.user?.staff !== true) return false
          if (operation !== 'create') return true
          if (!Array.isArray(data.offers) || data.offers.length !== 1) return false
          const offer = data.offers[0]
          const target = offer?.target
          const id = target?.value
          return offer?.kind === 'share' && target?.relationTo === 'share-groups' &&
            (typeof id === 'string' || typeof id === 'number') && allowsLevel(await roleIn(req, id), data.shareLevel)
        },
        canManage: ({ req }) => req.user?.staff === true,
        grant: grantShare,
        linkUrl: 'https://example.com/invite',
        limits: { addressOf: () => '192.0.2.1', link: { max: 100, seconds: 3600 } },
        send: ({ url }) => { token = new URL(url).searchParams.get('token') },
      }),
    ],
  })
  t = toolkit(site.payload)
})

afterAll(async () => {
  await site?.stop()
})

beforeEach(async () => {
  sequence += 1
  denyManager = false
  vetoAt = null
  refuseOwner = false
  token = null
  ownerChanged.mockClear()
  canInviteMember.mockClear()
  keeper = await t.make(`keeper-${sequence}@example.com`, { staff: true })
  recipientEmail = `recipient-${sequence}@example.com`
  recipient = await t.make(recipientEmail, { minor: true })
  group = await t.newGroup(keeper)
})

function createInvitation(level: string, sender: U) {
  return site.payload.create({
    collection: 'invitations',
    data: {
      email: recipientEmail,
      shareLevel: level,
      offers: [{ kind: 'share', target: { relationTo: 'share-groups', value: group.id } }],
    },
    overrideAccess: false,
    user: t.as(sender),
  })
}

async function send(level = 'viewer', sender = keeper) {
  await createInvitation(level, sender)
  if (!token) throw new Error('No invitation link was sent.')
  return token
}

async function answer(linkToken: string, signedInAs: U | null = recipient, extra: { level?: string } = {}) {
  const req = await createLocalReq({ user: signedInAs ? t.as(signedInAs) : undefined }, site.payload)
  expect(req.user?.id ?? null).toBe(signedInAs?.id ?? null)
  return answerOffer(req, { token: linkToken, accept: [0], ...extra })
}

function expectOffer(result: Awaited<ReturnType<typeof answerOffer>>, status: 'accepted' | 'refused') {
  expect(result.ok).toBe(true)
  // Match the status value in the public response for this single offer.
  expect(JSON.stringify(result)).toContain(JSON.stringify(status))
}

const recipientRows = () => t.rows({
  group: { equals: group.id },
  'member.relationTo': { equals: 'users' },
  'member.value': { equals: recipient.id },
})
const recipientEvents = () => t.events({ group: { equals: group.id }, memberId: { equals: String(recipient.id) } })

it('accepts signed in and records the Sharing invite and accept', async () => {
  expectOffer(await answer(await send('manager')), 'accepted')
  expect((await recipientRows()).docs).toMatchObject([{ level: 'manager', status: 'active' }])
  const events = await recipientEvents()
  expect(events).toHaveLength(2)
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: 'invite', level: 'manager', status: 'invited', by: null }),
    expect.objectContaining({ event: 'accept', level: 'manager', status: 'active' }),
  ]))
  const actor = events.find((event) => event.event === 'accept')?.by
  expect(typeof actor === 'object' && actor ? (actor as U).id : actor).toBe(recipient.id)
})

it('takes the level from the invitation when the answer tries to supply Owner', async () => {
  expectOffer(await answer(await send(), recipient, { level: 'owner' }), 'accepted')
  expect((await recipientRows()).docs).toMatchObject([{ level: 'viewer', status: 'active' }])
})

it('refuses an invite veto and leaves no membership or Sharing history', async () => {
  const link = await send()
  vetoAt = 'invite'
  expectOffer(await answer(link), 'refused')
  expect((await recipientRows()).docs).toEqual([])
  expect(await recipientEvents()).toEqual([])
})

it('rolls back the invited row and its history when only acceptance is vetoed', async () => {
  const link = await send()
  vetoAt = 'accept'
  expectOffer(await answer(link), 'refused')
  expect((await recipientRows()).docs).toEqual([])
  expect(await recipientEvents()).toEqual([])
})

it('refuses a second membership for someone already in the group', async () => {
  const existing = await t.join(group, keeper, recipient, 'viewer')
  expectOffer(await answer(await send('manager')), 'refused')
  expect((await recipientRows()).docs).toMatchObject([{ id: existing.id, level: 'viewer', status: 'active' }])
})

it('refuses to send an email invitation at a level the keeper cannot invite', async () => {
  denyManager = true
  await expect(createInvitation('manager', keeper)).rejects.toThrow()
  expect(token).toBeNull()
  expect((await recipientRows()).docs).toEqual([])
})

it('checks canInvite for the stored keeper at answer time and refuses a disallowed level', async () => {
  const link = await send('manager')
  denyManager = true
  expectOffer(await answer(link), 'refused')
  expect(canInviteMember).toHaveBeenCalledWith(expect.objectContaining({
    actorRole: 'owner', user: expect.objectContaining({ id: keeper.id }),
    member: expect.objectContaining({ level: 'manager' }),
  }))
  expect((await recipientRows()).docs).toEqual([])
})

it('refuses a waiting offer after its keeper is demoted', async () => {
  const sender = await t.make(`sender-${sequence}@example.com`, { staff: true })
  const senderRow = await t.join(group, keeper, sender, 'owner')
  const link = await send('viewer', sender)
  await t.change(keeper, senderRow.id, { level: 'viewer' })
  expectOffer(await answer(link), 'refused')
  expect((await recipientRows()).docs).toEqual([])
})

it('adds an Owner through onOwnerChange and keeps the last Owner in the group', async () => {
  expectOffer(await answer(await send('owner')), 'accepted')
  const row = await t.rowOf(group, recipient)
  expect(row).toMatchObject({ level: 'owner', status: 'active' })
  expect(ownerChanged).toHaveBeenCalledWith(expect.objectContaining({
    cause: 'accept', by: recipient.id, added: [t.ref(recipient)],
    owners: expect.arrayContaining([t.ref(keeper), t.ref(recipient)]),
  }))
  const original = await t.rowOf(group, keeper)
  await t.change(keeper, original.id, { status: 'removed' })
  await expect(t.change(recipient, row.id, { status: 'removed' })).rejects.toThrow(/always keeps an Owner/)
})

it('rolls back the invite and accept when onOwnerChange refuses the new Owner', async () => {
  const link = await send('owner')
  refuseOwner = true
  expectOffer(await answer(link), 'refused')
  expect((await recipientRows()).docs).toEqual([])
  expect(await recipientEvents()).toEqual([])
})

it('accepts signed out for the account that owns the invited email', async () => {
  expectOffer(await answer(await send(), null), 'accepted')
  expect((await recipientRows()).docs).toMatchObject([{ level: 'viewer', status: 'active' }])
})

// The keeper must not be able to tell a vetoed minor from an allowed one. Invitations records that the person chose
// to accept, whether or not the grant went through, so a keeper who can read the answers sees "accepted" with no
// membership. The README tells hosts to keep canManage away from keepers; this shows what that setting does.
it('keeps the answers unreadable to a keeper when canManage leaves keepers out', async () => {
  const closed = await startSite({
    sharing: { canInvite: canInviteMember, refuseMember: ({ subject }) => (subject.minor ? 'Membership refused.' : null) },
    plugins: [
      invitations({
        offers: [{ value: 'share', label: 'Share a group', relationTo: ['share-groups'] }],
        overrides: { fields: [{ name: 'shareLevel', type: 'select', required: true, options: ['viewer', 'manager', 'owner'] }] },
        canInvite: ({ req }) => req.user?.staff === true,
        canManage: () => false,
        grant: grantShare,
        linkUrl: 'https://example.com/invite',
        limits: { addressOf: () => '192.0.2.1', link: { max: 100, seconds: 3600 } },
        send: () => undefined,
      }),
    ],
  })
  try {
    const ct = toolkit(closed.payload)
    const k = await ct.make('closed-keeper@example.com', { staff: true })
    const g = await ct.newGroup(k)
    const made = await closed.payload.create({
      collection: 'invitations',
      data: { email: 'closed-recipient@example.com', shareLevel: 'viewer', offers: [{ kind: 'share', target: { relationTo: 'share-groups', value: g.id } }] },
      overrideAccess: false,
      user: ct.as(k),
    }).catch(() => null)
    const seen = await closed.payload.find({ collection: 'invitations', overrideAccess: false, user: ct.as(k), limit: 10, depth: 0 }).catch(() => ({ docs: [] }))
    // Either the keeper could not even create it, or it creates and they cannot read it back. Never readable answers.
    expect(seen.docs.some((d) => (d as { answers?: unknown }).answers !== undefined && (d as { answers?: unknown[] }).answers?.length)).toBe(false)
    expect(made === null || seen.docs.length === 0).toBe(true)
  } finally {
    await closed.stop()
  }
})
