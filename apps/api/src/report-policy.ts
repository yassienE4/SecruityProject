import { z } from 'zod';

/**
 * Scoped reporting and oversight policy: validation, coarsening and the one
 * supported export encoding.
 *
 * The rules this file owns are the ones that are easy to get subtly wrong and
 * expensive to get wrong twice:
 *
 * 1. **A report is an authorization surface, not a view of a table.** There is no
 *    route that takes an arbitrary predicate, a column list or a format. Each
 *    approved report is a named view backed by its own reviewed catalog action,
 *    so "can this person report?" is answered by the same grant/scope/relationship
 *    machinery as every other academic surface.
 * 2. **Small cohorts are coarsened, and the coarsening is stated as a limit.**
 *    A count below the threshold is not shown at all, and a *derived* count whose
 *    inputs include a hidden count is hidden too — otherwise `total - shown`
 *    recovers exactly the cell the suppression was meant to protect.
 * 3. **An exported cell is text, never a formula.** A display name is user-
 *    controlled input; a spreadsheet that evaluates `=HYPERLINK(...)` turns a
 *    roster into a client-side execution surface.
 */

/**
 * Reporting is its own reviewed resource kind.
 *
 * `privilegePermissionKind()` projects every `report.*` action onto this kind, so
 * a grant for `report.identifiable` can never be minted as, or read as, a
 * `governance`, `grade` or `attempt` grant. A report predicate therefore cannot
 * be satisfied by a grant that was authorized for something else — the mismatch
 * that would silently widen an unrelated permission.
 */
export const REPORT_KIND = 'report';

/**
 * The reviewed catalog actions, named once.
 *
 * `report.aggregate` is counted/status oversight over an offering and returns no
 * identities. `report.identifiable` is the named assessment report. `report.export`
 * is the separately-authorized export. None implies another: an aggregate viewer
 * is not thereby an identifiable viewer, and an identifiable reader is not thereby
 * an exporter.
 */
export const aggregateAction = 'report.aggregate';
export const identifiableAction = 'report.identifiable';
export const exportAction = 'report.export';

/**
 * The one supported export view. A row of `report_export` carries this value and
 * the database constrains the column to it, so the schema cannot drift into a
 * generic "export anything" surface even by a direct write.
 */
export const reportViews = ['ASSESSMENT_ROSTER'] as const;
export type ReportView = (typeof reportViews)[number];

/**
 * The smallest cohort an aggregate cell may describe.
 *
 * Five is a disclosure threshold, not a privacy proof: it is the smallest group
 * for which a single person's contribution is less than a quarter of the cell.
 * See the evidence doc for what this rule does and does not achieve.
 */
export const smallCohortThreshold = 5;

/** The published statement of the rule, returned with every aggregate report. */
export const reportRequirement =
  'Counts and score summaries describe a small cohort only when the cohort is at least five people; a smaller cell is withheld entirely rather than shown as a number. This is a disclosure-threshold rule, not anonymisation: an aggregate is not anonymous, a viewer who also holds the identifiable-report action can read the named rows behind a cell, and complementary reports over successive terms are not prevented.';

const identifier = z.uuid();

/**
 * The assignment report catalogue. A bounded page of assignments the caller may
 * report on. `after` is a keyset cursor (the previous page's last assignment id),
 * never an offset a caller could difference into a count.
 */
export const reportAssignmentQuerySchema = z
  .object({
    after: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * The identifiable roster of exactly one assignment. The assignment is the only
 * thing the caller names: no person, offering, organization, column list, sort
 * order or filter is accepted, so there is nothing to widen and nothing to mine
 * through a validation error.
 */
export const reportRosterQuerySchema = z
  .object({
    assignmentId: identifier,
    after: identifier.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

/**
 * An export request: one reviewed view name and one assignment.
 *
 * There is deliberately no `format`, `columns`, `personIds`, `offeringId` or
 * `filter` field. The supported format is the one this slice implements, and
 * naming anything else is a strict-schema `400` rather than a promise the
 * product does not keep.
 */
export const reportExportCreateSchema = z
  .object({
    view: z.enum(reportViews),
    assignmentId: identifier,
  })
  .strict();

/**
 * An export identifier, validated before it reaches a query.
 */
export const reportExportIdSchema = identifier;

/**
 * The routes that name everything they need in the path accept no query at all.
 *
 * This is an empty *strict* object rather than "ignore whatever arrives": a
 * filter that is silently ignored still looks to the caller like a filter, and
 * a future `?personId=` that a maintainer wires through would then be a widening
 * nobody reviewed. Refusing the request is the honest answer, and it is the same
 * answer a scan for an injection point gets.
 */
export const reportNoQuerySchema = z.object({}).strict();

/**
 * One coarse cell: either a real number, or suppressed with no number at all.
 *
 * The value is `null` rather than `0` or the threshold, so a suppressed cell can
 * never be mistaken for a genuine empty cohort and a caller cannot tell whether
 * the hidden count was zero or four.
 */
export type CoarseCell = { suppressed: boolean; value: number | null };

/**
 * Coarsen one count. A count below the threshold is withheld; at or above it, it
 * is reported as itself. A non-integer or negative input is a programming error
 * rather than a number to launder into a plausible one.
 */
export function coarseCell(count: number): CoarseCell {
  if (!Number.isInteger(count) || count < 0)
    throw new Error('A coarse count must be a non-negative integer');
  return count < smallCohortThreshold
    ? { suppressed: true, value: null }
    : { suppressed: false, value: count };
}

/**
 * A count derived from two coarse cells (`total - part`).
 *
 * Suppressed if *either* input is: publishing `10 - 6 = 4` next to a hidden 6
 * would hand back the very number the first cell withheld. This is the rule that
 * keeps suppression from being undone by arithmetic inside one response.
 */
export function coarseRemainder(input: {
  total: CoarseCell;
  part: CoarseCell;
}): CoarseCell {
  if (input.total.suppressed || input.part.suppressed)
    return { suppressed: true, value: null };
  const remainder = (input.total.value ?? 0) - (input.part.value ?? 0);
  // The inputs were both published, so a negative remainder is an internal
  // inconsistency rather than something to clamp into a misleading zero.
  if (remainder < 0) throw new Error('A coarse remainder must not be negative');
  return { suppressed: false, value: remainder };
}

/**
 * A mean summary is only meaningful — and only publishable — when it describes a
 * cohort at or above the threshold. A mean of two marks is nearly a per-person
 * disclosure, so it is withheld rather than rounded.
 */
export function coarseMean(
  total: number,
  count: number,
): { suppressed: boolean; value: number | null } {
  if (!Number.isInteger(count) || count < 0)
    throw new Error('A coarse mean requires a non-negative integer count');
  if (count < smallCohortThreshold) return { suppressed: true, value: null };
  // One decimal place: the mark is an integer out of a frozen denominator, and a
  // long float would invite precision claims this rule cannot support.
  return {
    suppressed: false,
    value: Math.round((total / count) * 10) / 10,
  };
}

/** One identifiable roster row, as the report reads it. */
export type RosterRow = {
  personId: string;
  displayName: string;
  publishedRevision: number | null;
  score: number | null;
  maximumScore: number | null;
  publishedAt: string | null;
  amended: boolean;
  revisionCount: number;
};

/**
 * The fixed column set, in the fixed order. It is a constant rather than a
 * parameter: no caller chooses columns, so an export cannot be narrowed to
 * "identifiers only" or widened to "everything on the person row".
 */
export const rosterColumns = [
  'personId',
  'displayName',
  'publishedRevision',
  'score',
  'maximumScore',
  'publishedAt',
  'amended',
  'revisionCount',
] as const;

/**
 * Neutralise a spreadsheet formula.
 *
 * A leading `=`, `+`, `-`, `@`, tab or carriage return makes a spreadsheet treat
 * the cell as a formula. Prefixing an apostrophe is the conventional, visible
 * escape: the reader sees the literal text and no spreadsheet evaluates it. This
 * is applied to every cell, including the ones this slice composes itself,
 * because a name is not the only field a future column could carry.
 */
function escapeSpreadsheetCell(value: string) {
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function cell(value: string | number | boolean | null) {
  if (value === null) return '""';
  return escapeSpreadsheetCell(String(value));
}

/**
 * Render the reviewed identifiable report as CSV.
 *
 * Every cell is quoted, embedded quotes are doubled, the header is fixed and the
 * line ending is CRLF (the form spreadsheet readers expect). An unreleased
 * student is rendered as empty cells — a `0` would be a mark, and "not yet
 * published" is not a zero.
 */
export function renderRosterCsv(rows: readonly RosterRow[]) {
  const lines = [rosterColumns.join(',')];
  for (const row of rows)
    lines.push(
      [
        cell(row.personId),
        cell(row.displayName),
        cell(row.publishedRevision),
        cell(row.score),
        cell(row.maximumScore),
        cell(row.publishedAt),
        cell(row.amended),
        cell(row.revisionCount),
      ].join(','),
    );
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * A bounded, deterministic file name. The export identifier is server-generated,
 * so the name cannot carry a caller-supplied path, extension or control byte.
 */
export function exportFilename(exportId: string) {
  return `aegis-assessment-roster-${exportId}.csv`;
}
