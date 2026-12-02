# 0001. Gaps before a site switches to Sharing

- **Status:** proposed, 2026-12-01 (K970). Design only. Nothing here is built yet.
- **Scope:** the gaps found after 0.2.0 that a host site needs closed before it moves its sharing onto this plugin. Items 3 and 6 touch erasure and minors and go to the Payload security reviewer before anyone builds them. Item 5 is later and left out.
- **Target:** 0.3.0, one CHANGELOG entry with an upgrade note. Each item below lists its own CHANGELOG line; the builder merges them into that entry.

This is the first ADR in this repo. Earlier decisions are one line each in `docs/decisions.md`. When an item here is accepted, add a dated line there pointing to this file.

## Rules every item keeps

These are the rules 0.2.0 already follows. Nothing below weakens them.

- Every host hook passes only on an exact answer (`true`, or `null` for the veto). A throw, a wrong type or a missing hook is a no.
- Every write to `share-groups`, `share-members` and `share-member-events` happens inside the request's transaction, and is refused without one (`noTransaction()`, the `{ refusal: 'transactions-required' }` shape).
- Nothing is deleted. `share-member-events` is never edited through the Local API, REST or GraphQL.
- The left-out list (`vetoedPeople`) never reaches a host hook, an audit hook or a client.
- Server code means a call with no signed-in user from the users collection (`signedIn(req, s) === null`).

Where an item says "local only", it means `req.payloadAPI === 'local'`. A REST or GraphQL request, and anything a REST or GraphQL request's hooks call with that same `req`, has `payloadAPI` set to `REST` or `GraphQL` and is refused.

---

## 3. Erasure

### What it does

Replaces one user's identity in `share-members` and `share-member-events` with a placeholder user the host picks, ends that user's live memberships, and writes one erasure record that doesn't name them. The host calls it from its own erasure job, after or alongside deleting the user document, inside a transaction the host opened.

Organizations are out of scope. Only a member from the users collection can be erased. An organization row is changed only where a person's id appears in its `vetoedPeople`.

### The token

There is no exported `erase` function. The host makes a capability object, gives the same object to the plugin's config, and calls `erase` on it. Code that doesn't hold the object can't erase, and there is no route, endpoint or GraphQL mutation for it.

```ts
export function sharingEraser(): SharingEraser

export type SharingEraser = {
  erase(args: EraseArgs): Promise<EraseResult>
}

export type EraseArgs = {
  req: PayloadRequest
  /** The user to erase. `relationTo` must be the users collection. */
  member: MemberRef
  /**
   * The host's own reference for this erasure request, such as a ticket id. 1 to 200 characters, letters, digits,
   * `-`, `_` and `:` only. Stored on the erasure record, so it must not contain an email, a name or anything else that
   * identifies the person. The same `requestId` never erases twice.
   */
  requestId: string
}

export type EraseResult = {
  /** The id of the `share-erasures` record. */
  erasureId: string | number
  /** True when a record with this `requestId` already existed, and nothing was changed. */
  repeated: boolean
  /** Membership rows changed (as `member`, `invitedBy`, `removedBy` or in `vetoedPeople`). */
  memberships: number
  /** Membership rows this call ended (status set to removed). */
  ended: number
  /** History rows changed. */
  events: number
}
```

Config:

```ts
// SharingOptions
erasure?: {
  /** The object `sharingEraser()` returned. Only this exact object can erase. */
  eraser: SharingEraser
  /** A user document that stands in for every erased user. It must exist in the users collection. */
  placeholder: { relationTo: string; value: string | number }
} | false
```

`ResolvedSharing` gains `erasure: { eraser: SharingEraser; placeholder: MemberRef } | null`. Root `config.custom` is server-only in Payload 3, and the eraser holds only a function, so nothing about it reaches the admin bundle.

### Start-up checks (the plugin refuses to start)

- `erasure` is `undefined`, exactly `false`, or an object. Anything else throws.
- When it is an object: `eraser` is an object `sharingEraser()` made (checked against a module-private `WeakSet` of made erasers), `placeholder` is a reference whose `relationTo` is the users collection and whose `value` is a non-empty string or a number.
- When it is an object and `share-members`, `share-member-events` or `share-erasures` has `versions` turned on by any later plugin (checked again in `onInit` on the finished config), the plugin refuses to start, because old versions would keep the identity.

### When `erase` refuses

Each refusal throws an `APIError` with status 403 and `isPublic: false` (server code reads the message; it never reaches a client). Every check runs before the first write. A refusal writes nothing.

| Order | Condition | Message |
| --- | --- | --- |
| 1 | The installed config has no `erasure`, or `settings(req).erasure.eraser !== this` | `Erasure isn't set up for this site.` |
| 2 | `req.payloadAPI !== 'local'` | `Erasure runs only from server code.` |
| 3 | `await req.transactionID` is falsy, whatever `allowWithoutTransactions` says | `noTransaction()` |
| 4 | `member` isn't a reference to the users collection, or `requestId` fails its shape | `Erasure needs a user and a valid requestId.` |
| 5 | `member` is the placeholder | `The placeholder can't be erased.` |
| 6 | The placeholder document isn't found with `req.payload.db.findOne` in the transaction | `The erasure placeholder doesn't exist.` |
| 7 | The user document is still found with `req.payload.db.findOne` in the transaction (a trashed document counts as found) | `Delete the user first, in the same transaction.` |
| 8 | Any group where the user holds an active Owner row has no other active Owner row (other than the placeholder) | `This user is the last Owner of groups <ids>. Make someone else an Owner first, in the same transaction.` |
| 9 | Any read in steps 6 to 8 throws | `Erasure couldn't check this user, so nothing was changed.` |

Check 7 is what keeps erasure from opening access: once the user is gone, removing their id from an organization's `vetoedPeople` can't give anyone access through it. A host that keeps an anonymized account under the same id has to give it a new id first. Check 8 lets a host promote someone and erase in one transaction, so the group is never without an Owner.

### Writes, in order

All reads and writes pass the caller's `req`, so they run in the caller's transaction. `erase` never begins, commits or rolls back a transaction. All writes use `req.payload.db` (`find`, `updateOne`, `create`), which runs no collection hooks and no access. So the append-only hooks on `share-member-events` and the "group, member and who invited never change" rule on `share-members` stay exactly as they are for every other path, with no flag or bypass added to them. Host audit hooks (`beforeRemove` and the rest) are not called, because their payload would carry the identity.

Let `P` be the placeholder reference and `U` the erased user, both with `value` as stored.

1. **Repeat check.** Find a `share-erasures` row with this `requestId`. If found, return its stored counts with `repeated: true`. Nothing else runs.
2. **Lock.** For each group where `U` has a live row (status `invited` or `active`), in ascending string order of group id, write the group's `lock` up by one, the same write `keepAnOwner` uses. Concurrent Owner changes in those groups then collide with the erasure, and one side gets a write conflict.
3. **Re-check the last-Owner rule** (check 8) after the locks, inside the transaction.
4. **Membership rows where `member` is `U`.** For each row:
   - `member` becomes `P`.
   - `notes` becomes `null` (free text about this person).
   - If the status was `invited` or `active`: `status` becomes `removed`, `removedAt` becomes now, `removedBy` becomes `null`, `liveKey` becomes `ended:<row id>`. Count it in `ended`. Live rows hold the identity in `liveKey`; ended rows hold only the row id.
   - If already `removed`: status, `removedAt`, `removedBy` and `liveKey` stay.
   - Then one history row is created with `req.payload.db.create` in `share-member-events`: `event: 'erase'`, `group`, `membership` the row id, `memberType: P.relationTo`, `memberId: String(P.value)`, `level` the row's level, `previousLevel: null`, `status: 'removed'`, `previousStatus` the status before, `by: null`, plus `createdAt` and `updatedAt` set to now (the adapter call doesn't fill them).
5. **Membership rows where `invitedBy` or `removedBy` is `U`'s id** (other people's rows): that field becomes `P.value`. Nothing else on the row changes.
6. **Organization rows whose `vetoedPeople` contains `String(U.value)`:** that entry is replaced with `String(P.value)`, de-duplicated. The list keeps its length or shrinks by one, and the placeholder stays left out, which gives it nothing.
7. **History rows** where `memberType` is the users collection and `memberId` is `String(U.value)`: `memberType` and `memberId` become `P`'s. Where `by` is `U`'s id: `by` becomes `P.value`. The `erase` rows from step 4 already use `P` and aren't touched.
8. **Erasure record.** Create one `share-erasures` row (below) with the counts. Return them.

Rows are read in pages of 100 by id with `pagination: false` on each page, the same pattern as the last-Owner check, so no count query runs beside them on the transaction.

`memberships` counts each row once even when several of steps 4 to 6 changed it.

### Idempotent and safe to retry

- **Same `requestId`, after a commit:** step 1 returns the stored result. The unique index on `requestId` means two runs at once can't both commit; the loser's transaction fails on the index and the caller's retry takes the step 1 path.
- **Same person, new `requestId`:** steps 4 to 7 find nothing, and one record with zero counts is written. That record is the evidence the request was handled.
- **Any failure after the first write** (a write conflict, the index, a crash) throws. The caller's transaction rolls back with everything `erase` wrote, and the caller can run it again unchanged.
- A call that refuses at checks 1 to 9 writes nothing, so a retry after fixing the cause behaves like a first run.

### The `share-erasures` collection

Added only when `erasure` is configured.

| Field | Type | Notes |
| --- | --- | --- |
| `requestId` | text | required, unique, indexed |
| `memberships` | number | required |
| `ended` | number | required |
| `events` | number | required |
| `createdAt` | date | Payload's timestamp; set by `erase` |

It has no field for the user, the placeholder or who ran it. Access: `create`, `read`, `update` and `delete` are all `() => false`, so only server code with `overrideAccess` can read it. Hooks: `beforeOperation: [checkIncoming]`, `beforeDelete` throws, and `beforeChange` throws for every operation, so rows come only from `erase`'s adapter call. `disableDuplicate: true`. Admin: hidden from the nav (`admin.hidden: true`).

The `share-member-events` `event` select gains `'erase'`. `AuditEvent['event']` does not, since erasure calls no audit hook.

### Placeholder rules outside `erase`

So the placeholder can never hold access:

- `identitiesOf` returns `[]` when the signed-in user is the placeholder, and drops the placeholder if `identities` returns it. `membershipsOf`, `roleIn`, `groupIdsFor`, `canView`, `canEdit` and `sharedWhere` therefore give it nothing.
- Creating a membership whose `member` is `P` is refused with the general `This person can’t be added to this group.` for everyone, server code included. Creating a group whose `owner` is `P` is refused with `That kind of owner isn’t allowed.`
- An update to a row whose `member` is `P` is refused with `A removed member is final. Invite them again.` (they are all removed, so this is the existing rule).

### What erasure doesn't reach

- `notes` on other people's rows can mention the erased person. The plugin can't find them. The README says to search them in the host's erasure job.
- Copies the host made: audit hook logs, its own records, backups.
- A group's `owner` field when `U` founded it. **Open question for the owner, below.** Proposed: `owner` becomes `P` in step 4, through the adapter, since it names who the group started with and that person is the one being erased.

### Tests a builder must write

Real Payload with the in-memory replica set, as in `test/plugin.test.ts`. Each test makes its own users and groups and leaves nothing behind.

Refusals (each also asserts that every row in all three collections is byte-for-byte unchanged):
1. No `erasure` in config: `erase` from a made eraser refuses with check 1.
2. A second `sharingEraser()` that isn't the configured one refuses with check 1.
3. A request with `payloadAPI: 'REST'` (call `erase` from inside a REST-triggered `afterChange` hook on a test collection) refuses with check 2.
4. No transaction (a local req with none started) refuses with `noTransaction()`, including when the plugin has `allowWithoutTransactions: true`.
5. An organization reference, an unknown collection, an empty, too long or badly shaped `requestId` each refuse with check 4.
6. Erasing the placeholder refuses (check 5); a placeholder whose document is missing refuses (check 6).
7. A user whose document still exists refuses (check 7).
8. The sole active Owner of a group refuses with that group's id; after promoting another member in the same transaction, the same call succeeds.
9. Start-up: `erasure: null`, `erasure: true`, a plain object as `eraser`, and a placeholder in another collection each stop the plugin; a later plugin that adds `versions` to `share-member-events` stops it in `onInit`.

Effect:
10. A user with an active row, an invited row and a removed row in three groups, plus `invitedBy` and `removedBy` on two other people's rows, plus an entry in an organization's `vetoedPeople`, plus history rows as subject and as `by`. After `erase`: no document in `share-members`, `share-member-events` or `share-erasures` contains the user's id as a string anywhere (scan every field of every raw document from `payload.db`), the counts match, live rows are removed with `liveKey: ended:<id>`, notes on their rows are null, and one `erase` history row exists per membership row.
11. The `erase` history rows and the `share-erasures` row hold no identity: `by` is null and `memberId` is the placeholder.
12. No host audit hook ran (spies on all eight).
13. The other member's rows keep everything except the replaced field.
14. The placeholder gets nothing: signed in as the placeholder, `groupIdsFor` is `[]` and REST reads of a shared record are refused; inviting the placeholder is refused with the general message for a signed-in inviter and for server code.

Transactions and retries:
15. A throw after `erase` returns, inside the same caller transaction, rolls back every change `erase` made.
16. Same `requestId` twice in sequence: the second returns `repeated: true` with the first's counts and writes nothing.
17. Same `requestId` in two transactions at once: exactly one commits, the other fails, and a retry of the failed one returns `repeated: true`.
18. A new `requestId` for an already erased user writes one record with zero counts.
19. An Owner leaving a group in a parallel transaction while `erase` holds that group's lock: one of them fails with a conflict and the group still has an Owner.

Size: **days** (two to three). The security review comes before the build.

---

## 6. Minor rules: the veto gets the group's kind and members

### What changes

`refuseMember` receives the group's kind and its current live members, read once by the plugin per veto round. A host rule like "a minor only in a family group with a linked guardian already in it" no longer queries `share-members` itself.

```ts
export type VetoMember = Readonly<{
  /** The membership row id. */
  id: string | number
  member: Readonly<MemberRef>
  /** The stored level value. */
  level: string
  role: Role
  status: 'invited' | 'active'
}>

// RefuseArgs gains:
/** The group's kind, the same value as `group.kind`, checked against the configured kinds. */
kind: string
/**
 * Every invited and active membership of the group as it stands in this transaction, before this change. Removed rows
 * are not included. An organization is listed as the organization; the people behind it are not expanded, and its
 * left-out list is not included. Frozen.
 */
members: ReadonlyArray<VetoMember>
/** The row being judged, or null when the change creates it (founding, or an invitation from server code). */
membershipId: string | number | null
```

`group` stays as it is. `kind` duplicates `group.kind` on purpose, so a rule reads it from one checked place.

### How it is read

- One `req.payload.find` on `share-members` per call to the internal `vetoed()`: `where: { and: [{ group: { equals } }, { status: { in: ['invited', 'active'] } }] }`, `pagination: false`, `depth: 0`, `overrideAccess: true`, `req`. The same frozen list goes to the call for the organization and to every per-person call behind it. No second query.
- The list is built before the row being judged is written, so on accept the judged row appears with status `invited`, and on a level change with its old level.
- On founding, the list is empty (the founding row isn't saved yet).

### Fail closed when the data is missing

The veto is not called, and the change is refused, when any of these holds. The refusal is the one that change already gives for a veto refusal today: the general `This person can’t be added to this group.` for invite and accept (or, under the quiet organization rule, the person is left out), and the plain `Forbidden` for a signed-in level change on an active row.

- `group.kind` is missing, not a string, or not one of the configured `kinds`.
- The members query throws or doesn't return an array of docs.
- Any row in it has a member that `refOf` can't read, a member type outside `memberTypes`, a level `roleOf` doesn't know, or a group id that differs from the group being judged. The whole list is refused; the veto never sees a partial list.

### Consistency with other changes

A host rule that reads `members` is only as good as the moment it reads them. So when `refuseMember` is a function, every invite, accept, level change and removal in a group writes the group's `lock` (as `keepAnOwner` does) before reading the list. Two changes in the same group at once then collide, and one is turned back with `This group is changing right now. Try again in a moment.` A guardian leaving can't race a minor accepting.

This does not re-ask the veto for others when someone leaves. If a guardian leaves a family group, a minor already in it stays. **Open question for the owner, below.**

### Tests a builder must write

1. The veto gets `kind` equal to `group.kind`, and `members` listing every invited and active row with the right `id`, `member`, `level`, `role` and `status`, and no removed rows, for each of: founding, server-code invite, accept, and a level change on an active row.
2. On accept, the judged row is in `members` with status `invited`; `membershipId` is that row's id. On founding and server-code invite, `membershipId` is null.
3. For an organization with three people behind it, the veto is called four times with the same `members` array object (`toBe`), and the members query runs once (spy on `payload.find` filtered to `share-members` with that group).
4. `members` and each entry are frozen: a veto that tries to push or change a field throws, the throw refuses, and the next call still sees the original list.
5. No entry carries `vetoedPeople`, `notes`, `invitedBy`, `removedBy` or `liveKey`.
6. A group with a kind removed from config, a members query made to throw, and a row with an unknown level (written through `payload.db`) each refuse without calling the veto, with the same response as a veto refusal for that change (status, body and headers compared for a signed-in level change).
7. A minors rule written against `members` (refuse a user flagged `minor` unless `kind === 'family'` and an active member is their linked guardian) allows and refuses as expected.
8. A guardian removal and a minor's accept in the same group in two transactions at once: one is turned back with the "changing right now" message.
9. With `refuseMember: false`, no lock write and no members query happen on invite, accept or removal of a non-Owner.

README: under `refuseMember`, replace "The veto is given the group (`group.id`), not its current members. If your rule depends on who is already in, query `share-members` for that group yourself." with the new arguments, the frozen list, what it leaves out and the lock. In `docs/decisions.md`, add a new dated line saying the veto now gets current members; the 2026-11-23 entry stays as written.

CHANGELOG: "`refuseMember` now gets the group's `kind`, its invited and active `members`, and the `membershipId` being judged, read once per change. With a veto, every member change in a group takes the group's lock. Tested: ... Not tested: ..."

Size: **hours** (about half a day).

---

## 1. `sharedWhere` through one relationship

For records that get their group from a parent, such as photos in an album.

```ts
export type ThroughOptions = {
  /** The collection the access rule is on. */
  collection: string
  /** A top-level relationship field on it, with one `relationTo` and no `hasMany`. */
  field: string
}

sharedWhere(req, { field?: string; need?: 'view' | 'edit'; through?: ThroughOptions }): Promise<Where | false>
canView(req, doc, { field?: string; through?: ThroughOptions }): Promise<boolean>
canEdit(req, doc, { field?: string; through?: ThroughOptions }): Promise<boolean>
```

With `through`, `field` names the share group field on the related collection (default `shareGroup`), and `sharedWhere` returns `{ '<through.field>.<field>': { in: ids } }`. `canView` and `canEdit` read `doc[through.field]`, load that document with `overrideAccess: true`, `depth: 0` and the same `req`, and judge its groups.

One hop only. `through` has no `through` of its own.

Fails closed (returns `false`), checked on every call against `req.payload.collections`:
- `through.collection` isn't a collection, or `through.field` isn't a top-level relationship on it.
- That relationship has more than one `relationTo`, has `hasMany`, or is localized.
- The related collection has no field made by `shareGroupField` at `field` (found by the existing `MARK`).
- On a document: the relationship is empty, the related document isn't found, or loading it throws.

Tests: a parent with a group and a child pointing to it, read over REST by a member, a non-member and a Viewer asking for `edit`; a child with no parent; a deleted parent; a polymorphic, a `hasMany` and a localized relationship each returning `false`; a related collection without the field; `through` nested inside `through` ignored and refused (`false`).

README: a "Through a parent" example under Helpers, and replace the Limits line "Records don't inherit from parent groups" with the one-hop rule. CHANGELOG: one line, with tested and not tested.

Size: **one day**.

---

## 2. `onOwnerChange`, in the same transaction

```ts
// SharingOptions
onOwnerChange?: (event: OwnerChangeEvent) => void | Promise<void>

export type OwnerChangeEvent = {
  req: PayloadRequest
  group: { id: string | number; kind: string }
  /** Who became an active Owner. */
  added: MemberRef[]
  /** Who stopped being an active Owner. For an erasure, the placeholder stands in. */
  removed: MemberRef[]
  /** Every active Owner after the change, read in the same transaction. Never empty. */
  owners: MemberRef[]
  cause: 'found' | 'accept' | 'change-level' | 'remove' | 'erase' | 'expire'
  /** The signed-in user's id, or null for server code. */
  by: string | number | null
}
```

Called from `share-members` `afterChange`, after the history row, whenever the set of active Owner rows of a group changed: founding, accepting at Owner level, a level change to or from Owner on an active row, removal or expiry of an active Owner, and `erase`. Not called when the set is unchanged.

Fail closed: a throw or a rejected promise refuses the change with `This change can’t be recorded right now, so it wasn’t made.`, and the transaction rolls back (the same rule as a `before` audit hook). A missing hook does nothing. `owners` is read with `pagination: false` in the transaction; a failed read refuses the same way. Organizations' left-out lists are not included.

Tests: one call per cause with the right `added`, `removed` and `owners`; no call on a Viewer's accept or a Manager to Viewer change; a throwing hook rolls back the change and its history row; the hook sees the change through `req` (a `find` inside it with that `req` returns the new level); two Owners demoting each other at once give one call.

README: an Options entry. CHANGELOG: one line.

Size: **hours**.

---

## 4. Optional `expiresAt` on memberships

### Field and rules

`share-members` gains `expiresAt` (date, optional, indexed). Absent or null means no expiry.

- **Reads:** `membershipsOf` adds `{ or: [{ expiresAt: { exists: false } }, { expiresAt: { equals: null } }, { expiresAt: { greater_than: <now> } }] }`, with now taken once per call from the server clock. So `roleIn`, `groupIdsFor`, `canView`, `canEdit`, `sharedWhere`, the members read rule and the events read rule all stop counting a row at its expiry, with no write.
- **Setting:** allowed on create and on update. It must parse as a date later than now, or the write is refused with `An expiry has to be in the future.`
- **Who may change it:** a change of `expiresAt` on update asks `canChangeExpiry` if given, else `canChangeLevel`, with the same exact-`true` rule. On create it is covered by `canInvite`. A person accepting or leaving their own row, or acting for an organization's row without being Owner or Manager, has `expiresAt` stripped from the write, as `notes` is today.
- **Owners:** an Owner row can't have an expiry, so a group can't run out of Owners by time alone. Setting `expiresAt` on an active or invited Owner row, or changing a row with an expiry to Owner, is refused with `An Owner can’t have an expiry. Clear it first.`
- **Invitations:** accepting a row whose `expiresAt` has passed is refused with `This invitation has expired.`
- **Re-inviting:** an expired row is still live until pruned, so it still blocks a new invitation for the same member.

### Prune helper

```ts
export async function pruneExpired(args: { req: PayloadRequest; limit?: number }): Promise<{ removed: number; more: boolean }>
```

Local only, needs `req`'s transaction (refuses with `noTransaction()`), default `limit` 100, maximum 1000. Finds live rows with `expiresAt <= now`, oldest first, and removes each through the ordinary `payload.update` path with `overrideAccess: true` and the same `req`, so the history row, `liveKey` and audit hooks behave as for any removal by server code. The history row's `event` is `'expire'` (the `event` select gains it; `AuditEvent['event']` gains it too, and hosts with exhaustive switches need a case). Marked through a module-private `WeakSet` of requests, never `req.context`. Idempotent: removed rows are skipped. `more` is true when `limit` rows were found.

### Tests

A row a minute from expiry counts, then doesn't (fake clock); an expired row gives no access over REST or through any helper; a past date, an unparsable value and an expiry on an Owner row are each refused; promoting an expiring row to Owner is refused; a Viewer can't extend their own expiry by accepting or leaving; `canChangeExpiry` false and absent (falling back to `canChangeLevel`); accepting an expired invitation is refused; `pruneExpired` removes only expired live rows, writes `expire` history, refuses from REST and without a transaction, and a second run removes nothing; re-invite works after pruning.

README: an Options entry, a Helpers entry with a scheduled job example, and a Limits line on re-invites. CHANGELOG: one line with the upgrade note on the new `event` values.

Size: **one to two days**.

---

## 7. Re-check the veto when an organization's people change

```ts
export async function recheckOrganization(args: {
  req: PayloadRequest
  organization: MemberRef
  /** `add-only` (default) only adds people to left-out lists. `recompute` also lets back in people the veto now allows. */
  mode?: 'add-only' | 'recompute'
}): Promise<{ rows: number; leftOut: number; letBackIn: number }>
```

For every invited and active row held by the organization, runs the veto for each person `peopleOf` lists, with `action: 'recheck'` (added to `RefuseArgs['action']`), the row's level, and the item 6 arguments. Refused people are added to `vetoedPeople`. In `recompute` mode the list is set to exactly the refused people. The organization's own veto is asked too; a refusal of the organization itself ends the row as removed by server code.

- Needs `req`'s transaction. `add-only` can only take access away, so it may run from any request, including inside the host's own hook on its organization members. `recompute` can give access back and is local only.
- **Fail closed:** if `peopleOf` throws or doesn't return a list, or the organization's veto throws, nothing is written and the call throws. Called from the host's organization-member hook, that rolls back the person joining, so nobody gets access through the organization without being checked.
- No history row and no audit hook for a left-out change, as today.

**Fallback job.** For hosts that can't hook their organizations:

```ts
export async function recheckAllOrganizations(args: { req: PayloadRequest; after?: string; limit?: number }): Promise<{ checked: number; next: string | null }>
```

Local only, `add-only`, pages through distinct organization members by `member.value`, and returns a cursor. The README shows it as an hourly Payload job, and says plainly that a person who joins an organization gets access through it for up to one interval before the job leaves them out.

Tests: a new person behind an organization gets no access after `recheckOrganization`; `add-only` keeps earlier entries; `recompute` lets back in someone the veto now allows and refuses from REST; a throwing `peopleOf` writes nothing and rolls back a host hook's join; an organization the veto now refuses is removed; the fallback job pages with a cursor and finishes; no left-out ids in any audit event.

README: replace "Ask your veto again when people join" in the `peopleOf` risk paragraph with the helper and the job. CHANGELOG: one line, with the new `action` value in the upgrade note.

Size: **one day**.

---

## 8. A transaction-scoped batch helper

```ts
export async function sharingBatch<T>(req: PayloadRequest, fn: (req: PayloadRequest) => Promise<T>): Promise<T>
```

Runs `fn` so every change in it commits together or not at all.

- If `req` already has a transaction, `fn` runs in it, and `sharingBatch` neither commits nor rolls back. The caller owns it.
- Otherwise it calls Payload's `initTransaction(req)`, runs `fn`, then `commitTransaction(req)`, or `killTransaction(req)` on any throw, and rethrows.
- Refuses with `noTransaction()` when no transaction can be opened, whatever `allowWithoutTransactions` says.
- Inside `fn`, each change is one ordinary call with the same `req` (`payload.update` one row, `pruneExpired`, `recheckOrganization`, `erase`), so every rule, veto, history row and lock applies. Bulk updates stay refused.

**The 18th-birthday flip, as the README example.** The plugin doesn't know ages. The host's daily job finds users who turned 18 today and, for each one, in one `sharingBatch`:

1. Runs `recheckOrganization({ mode: 'recompute' })` for each organization `identities` would map for them, so they are let back in where the veto now allows.
2. Makes whatever level changes the host's own rules want, such as raising them from Viewer in a family group.
3. Leaves their held invitations alone: they can now accept them themselves.

If any step throws, nothing in that person's batch is saved, and the job retries them the next day. One batch per person, so one failure doesn't hold back the rest.

Tests: two level changes where the second is refused leave the first unsaved; an outer transaction is left open for the caller; no transaction available refuses; the birthday example runs against made-up users and leaves the expected rows.

README: a Helpers entry and the example. CHANGELOG: one line.

Size: **one day**, most of it the example and its test.

---

## 9. Per-request cache of `groupIdsFor`

- A module-private `WeakMap<PayloadRequest, { key: string; at: number; rows: Promise<Membership[]> }>`. Keyed by the request object itself, so it goes when the request does and is never shared between requests.
- The stored `key` is the signed-in user's collection and id. A different user on the same request misses and replaces the entry, so one user's memberships never answer for another.
- Only for a signed-in user. Server code isn't cached.
- `membershipsOf` fills it with the full list. `roleIn` and `groupIdsFor` filter that list, so one access check per request costs one members query.
- Cleared for that request in `afterChange` of `share-members` and `share-groups`, and by `erase`, `pruneExpired` and `recheckOrganization`.
- An entry older than 10 seconds is ignored, for long-lived requests such as jobs.
- A rejected read is not cached: the entry is removed, and the next call asks again (and fails closed again if it still fails).
- The per-request `peopleOf` cache moves from `req.context.sharingPeople` into the same `WeakMap`, because `req.context` is host-writable.
- `SharingOptions.cacheMemberships?: boolean`, default true; `false` turns it off.

Tests: two `canView` calls in one request make one members query; a different user set on the same request object gets their own result; accepting an invitation and then calling `canView` in the same request sees the new access; an entry from one request doesn't answer another; a throw is not cached; a host writing `req.context.sharingPeople` changes nothing; `cacheMemberships: false` queries every time.

README: one Helpers line. CHANGELOG: one line.

Size: **hours**.

---

## README and CHANGELOG, together

- README Status: the new test count, and that erasure and expiry were tested in the in-memory suite only.
- README "What it does": erasure and expiry under the rules the plugin enforces itself.
- CHANGELOG 0.3.0 upgrade note: new `event` values (`erase`, `expire`), new `RefuseArgs['action']` value (`recheck`), new `RefuseArgs` fields, the group lock taken on every change when a veto is set, and `share-erasures` when erasure is configured. Each line ends with what was and wasn't tested.

## Open questions for the owner

1. Should erasure also replace a group's `owner` field when the erased user founded it? Proposed yes.
2. When someone leaves a group, should the veto be asked again for the others (a guardian leaving a family group with a minor in it)? Proposed: not in 0.3.0, and the README says the host's own removal rule must handle it.
3. Should `recheckOrganization` have a mode that cuts off everyone behind an organization when `peopleOf` fails, as an alternative to throwing? Proposed no: throwing rolls back the join that triggered it.
