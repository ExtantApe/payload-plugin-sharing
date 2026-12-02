import type { PayloadRequest } from 'payload'

/**
 * Rows `pruneExpired` is removing in a request, by request object. A removal of one of them is written as `expire`. Kept here, never in
 * `req.context`, which the host can write.
 */
export const expiring = new WeakMap<PayloadRequest, Set<string>>()
