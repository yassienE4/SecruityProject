import { z } from 'zod';

/**
 * Sanitized operator view of the notification lifecycle.
 *
 * Nothing here can carry an address, a token, a ciphertext or a mail body. The
 * allowed fields are exactly the ones an operator needs to answer "was this
 * delivered, is it still owed, and why did it stop?" — recipient and content
 * stay out of the response entirely.
 */
export const notificationStatusQuerySchema = z
  .object({
    cursor: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  })
  .strict();

export type NotificationStatusQuery = z.infer<
  typeof notificationStatusQuerySchema
>;

/** Counts only; no recipient or content is ever aggregated into a report. */
export const notificationStatuses = [
  'queued',
  'sent',
  'expired',
  'revoked',
  'failed',
] as const;

export type NotificationStatus = (typeof notificationStatuses)[number];

export type NotificationStatusView = {
  id: string;
  kind: string;
  status: NotificationStatus;
  attempts: number;
  reason: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** Whether a delivery secret is still held. Never the secret itself. */
  secretRetained: boolean;
};

export type NotificationList = {
  items: NotificationStatusView[];
  nextCursor: string | null;
  counts: Record<NotificationStatus, number>;
  canRetry: boolean;
};

/**
 * A status view can only be produced from a row that actually exists in the
 * sanitized projection. Kept here so the controller and service agree on the
 * exact field set rather than trusting whatever the query happened to return.
 */
export function toStatusView(row: {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  reason: string | null;
  created_at: Date;
  finished_at: Date | null;
  secret_retained: boolean;
}): NotificationStatusView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status as NotificationStatus,
    attempts: row.attempts,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    secretRetained: row.secret_retained,
  };
}
