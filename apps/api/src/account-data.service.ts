import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from './database.service';
import { MfaService, type AuthenticatedMfa } from './mfa.service';
import { openRecord } from './record-crypto';
import { loadSubjectKeys } from './subject-keys';

/**
 * SRS M07-04 / GDPR Art. 15 and 20: self-service export of the caller's own
 * personal data as machine-readable JSON.
 *
 * Every query is keyed on the caller's own account or person, so nothing here
 * can return another person's record and no grant is involved. Exporting
 * everything at once is sensitive, so it needs a recent sign-in (the same
 * five-minute freshness window as other sensitive actions), and it is audited.
 *
 * Deliberately excluded: unreleased drafts (not yet a decision about the
 * student), the names of staff who marked or approved, other students in the
 * same offering, and security internals such as session or factor secrets.
 * Erasure stays an administrator-approved workflow on `/privacy`, because
 * academic and audit records have retention duties an automatic delete would
 * break.
 */
@Injectable()
export class AccountDataService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(MfaService) private readonly mfa: MfaService,
  ) {}

  async export(session: AuthenticatedMfa) {
    const policy = await this.mfa.sessionPolicy(session, { sensitive: true });
    if (policy.status !== 'authenticated' || !policy.fresh) {
      await this.database.auditEvent.create({
        data: {
          action: 'privacy.self-export',
          actorId: session.userId,
          correlationId: randomUUID(),
          outcome: 'reauthentication-required',
        },
      });
      throw new ForbiddenException();
    }
    return this.database.$transaction(async (transaction) => {
      const account = (
        await transaction.$queryRaw<
          {
            personId: string;
            email: string;
            status: string;
            createdAt: Date;
            displayName: string;
          }[]
        >`SELECT account.person_id AS "personId", account.email_canonical AS email,
            account.status, account.created_at AS "createdAt",
            person.display_name AS "displayName"
          FROM user_account account JOIN person ON person.id = account.person_id
          WHERE account.id = ${session.userId}::uuid`
      )[0];
      if (!account) throw new ForbiddenException();
      const personId = account.personId;
      const roles = await transaction.$queryRaw<
        {
          role: string;
          scopeType: string;
          validFrom: Date;
          validUntil: Date | null;
          revokedAt: Date | null;
        }[]
      >`SELECT role.code AS role, assignment.scope_type AS "scopeType",
          assignment.valid_from AS "validFrom", assignment.valid_until AS "validUntil",
          assignment.revoked_at AS "revokedAt"
        FROM role_assignment assignment JOIN role ON role.id = assignment.role_id
        WHERE assignment.user_id = ${session.userId}::uuid
        ORDER BY assignment.valid_from`;
      const enrollments = await transaction.$queryRaw<
        {
          term: string;
          course: string;
          courseTitle: string;
          section: string;
          status: string;
          enrolledAt: Date;
          withdrawnAt: Date | null;
        }[]
      >`SELECT term.code AS term, course.code AS course, course.title AS "courseTitle",
          course_offering.section_code AS section, enrollment.status,
          enrollment.enrolled_at AS "enrolledAt", enrollment.withdrawn_at AS "withdrawnAt"
        FROM enrollment
        JOIN offering course_offering ON course_offering.id = enrollment.offering_id
        JOIN course ON course.id = course_offering.course_id
        JOIN academic_term term ON term.id = course_offering.term_id
        WHERE enrollment.person_id = ${personId}::uuid
        ORDER BY enrollment.enrolled_at`;
      const submissions = await transaction.$queryRaw<
        {
          assessment: string;
          attemptNumber: number;
          receivedAt: Date;
          filename: string;
          byteSize: number;
          scanStatus: string;
          deleted: boolean;
        }[]
      >`SELECT course_assignment.title AS assessment,
          attempt.attempt_number AS "attemptNumber", attempt.received_at AS "receivedAt",
          file.original_filename AS filename, file.byte_size AS "byteSize",
          file.status::text AS "scanStatus", (file.deleted_at IS NOT NULL) AS deleted
        FROM submission_attempt attempt
        JOIN assignment course_assignment ON course_assignment.id = attempt.assignment_id
        JOIN private_file file ON file.id = attempt.private_file_id
        WHERE attempt.person_id = ${personId}::uuid
        ORDER BY attempt.received_at`;
      const results = await transaction.$queryRaw<
        {
          gradeId: string;
          assessment: string;
          revision: number;
          score: number;
          maximumScore: number;
          feedback: string;
          publishedAt: Date;
        }[]
      >`SELECT publication.grade_id AS "gradeId", course_assignment.title AS assessment,
          publication.revision, publication.score,
          publication.maximum_score AS "maximumScore",
          publication.feedback_plaintext AS feedback,
          publication.published_at AS "publishedAt"
        FROM grade_publication publication
        JOIN assignment course_assignment ON course_assignment.id = publication.assignment_id
        WHERE publication.person_id = ${personId}::uuid
        ORDER BY publication.published_at, publication.revision`;
      const privacyRequests = await transaction.$queryRaw<
        {
          kind: string;
          status: string;
          outcome: string | null;
          requestedAt: Date;
          decidedAt: Date | null;
          completedAt: Date | null;
        }[]
      >`SELECT kind, status, outcome, requested_at AS "requestedAt",
          decided_at AS "decidedAt", completed_at AS "completedAt"
        FROM privacy_request WHERE subject_user_id = ${session.userId}::uuid
        ORDER BY requested_at`;
      const activity = await transaction.$queryRaw<
        { action: string; outcome: string; at: Date }[]
      >`SELECT action, outcome, created_at AS at FROM audit_event
        WHERE actor_id = ${session.userId}::uuid
        AND created_at > clock_timestamp() - interval '90 days'
        ORDER BY created_at DESC LIMIT 500`;
      await transaction.auditEvent.create({
        data: {
          action: 'privacy.self-export',
          actorId: session.userId,
          targetId: session.userId,
          correlationId: randomUUID(),
          outcome: 'success',
        },
      });
      const keys = await loadSubjectKeys(
        transaction,
        results.map((row) => row.feedback),
      );
      return {
        format: 'aegis-personal-data-export/v1',
        syntheticOnly: true,
        generatedAt: new Date().toISOString(),
        notice:
          'Your personal data held by the Aegis LMS (GDPR Art. 15 and 20). Unreleased grade drafts, other people and security secrets are not included. Erasure is requested through the privacy office and is reviewed by an administrator.',
        account: {
          email: account.email,
          displayName: account.displayName,
          status: account.status,
          createdAt: account.createdAt,
        },
        roles,
        enrollments,
        submissions,
        publishedResults: results.map(({ gradeId, feedback, ...row }) => ({
          ...row,
          feedback: openRecord('grade-feedback', gradeId, feedback, keys),
        })),
        privacyRequests,
        recentAccountActivity: activity,
      };
    });
  }
}
