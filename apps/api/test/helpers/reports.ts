import type { Pool, PoolClient } from 'pg';

type Database = Pool | PoolClient;

function disposable() {
  if (
    process.env.AEGIS_DISPOSABLE_TEST_DATABASE !== '1' ||
    process.env.NODE_ENV !== 'test'
  )
    throw new Error('Synthetic report fixtures require disposable test mode');
}

/**
 * Reset the disposable report state between tests.
 *
 * Both report tables refuse `DELETE` as rows (`report_export_guard` and
 * `report_export_body_guard` raise), because a generated export is history: the
 * record that identifiable bytes were produced must not be erasable by the
 * runtime role that produced them. `TRUNCATE` is a statement-level operation
 * that fires no row trigger, and only the migration identity may issue it, so
 * this helper clears a synthetic database without relaxing the production
 * control.
 *
 * The body is listed first because it holds the foreign key; both tables are
 * cleared in one statement so PostgreSQL never sees a surviving child row.
 */
export async function resetReports(database: Database) {
  disposable();
  await database.query('TRUNCATE report_export_body, report_export');
}

/**
 * Every export oversight record, newest first, as the database holds it.
 *
 * A test compares this against the response and against `audit_event` rather
 * than against a service-computed view: the point of the record is that it is
 * the durable fact, so it must be read from the table.
 */
export async function reportExportRows(database: Database) {
  disposable();
  return (
    await database.query(
      `SELECT export.id, export.view,
         export.assignment_id AS "assignmentId",
         export.offering_id AS "offeringId",
         export.requested_by AS "requestedBy",
         export.row_count AS "rowCount",
         export.content_sha256 AS "contentSha256",
         export.created_at AS "createdAt", export.expires_at AS "expiresAt"
       FROM report_export export
       ORDER BY export.created_at DESC, export.id`,
    )
  ).rows as {
    id: string;
    view: string;
    assignmentId: string;
    offeringId: string;
    requestedBy: string;
    rowCount: number;
    contentSha256: string;
    createdAt: Date;
    expiresAt: Date;
  }[];
}

/** The stored artifacts, so a test can prove bytes exist independently of the record. */
export async function reportExportBodyRows(database: Database) {
  disposable();
  return (
    await database.query(
      `SELECT body.export_id AS "exportId", body.content_text AS body
       FROM report_export_body body ORDER BY body.export_id`,
    )
  ).rows as { exportId: string; body: string }[];
}
