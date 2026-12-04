import { Pool } from 'pg';
import type { INestApplication } from '@nestjs/common';
import { readEnvironment } from '../src/environment';
import { MaterialService } from '../src/material.service';
import { AnnouncementService } from '../src/announcement.service';
import { AssignmentService } from '../src/assignment.service';
import { SubmissionService } from '../src/submission.service';
import { GradeService } from '../src/grade.service';
import { AmendmentService } from '../src/amendment.service';
import {
  privateFilesGuard,
  privateFilesRoot,
  UploadSink,
} from '../src/private-file-store';
import { inspectPdf } from '../src/private-file-policy';
import { scannerFromEnvironment } from '../src/private-file-scanner';
import { scanPrivateFile } from '../src/private-file-scan';
import type { seedDemoAcademics } from './demo-academics';

type Academic = Awaited<ReturnType<typeof seedDemoAcademics>>;

/** A real one-page PDF with a font, byte offsets and cross-reference table. */
export function demoPdf(label: string) {
  const text = label.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 12 Tf 36 740 Td (${text}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let document = '%PDF-1.7\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(document));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(document);
  document += `xref\n0 6\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(document);
}

export async function seedDemoLearning(
  application: INestApplication,
  academic: Academic,
) {
  const environment = readEnvironment();
  const scanner = scannerFromEnvironment(environment);
  if (!scanner || !(await scanner.inspect()).ok)
    throw new Error('Demo seed needs a fresh real ClamAV scanner.');
  const pool = new Pool({
    connectionString: environment.WORKER_DATABASE_URL,
    max: 2,
  });
  const resolver = privateFilesGuard();
  const root = privateFilesRoot(resolver);
  const materials = application.get(MaterialService);
  const announcements = application.get(AnnouncementService);
  const assignments = application.get(AssignmentService);
  const submissions = application.get(SubmissionService);
  const grades = application.get(GradeService);
  const amendments = application.get(AmendmentService);
  const fixtures = [];
  async function scan(id: string) {
    const verdict = await scanPrivateFile(pool, resolver, scanner, id);
    if (!verdict.applied || verdict.state !== 'CLEAN')
      throw new Error('Synthetic PDF did not receive a clean verdict.');
  }
  function store(label: string) {
    const bytes = demoPdf(label);
    if (!inspectPdf(bytes).ok) throw new Error('Invalid synthetic PDF.');
    const sink = new UploadSink(root);
    try {
      sink.write(bytes);
      return sink.finalize();
    } catch (error) {
      sink.discard();
      throw error;
    }
  }
  try {
    for (const [index, duty] of academic.duties.entries()) {
      const { offering, instructor, assistant, coordinator } = duty;
      const teacher = await academic.login(instructor);
      const ta = await academic.login(assistant);
      const enrolled = academic.enrollments.filter(
        (entry) => entry.offeringId === offering.id,
      );
      const first = enrolled[0]!;
      const second = enrolled[1]!;
      const receipt = await materials.upload(
        teacher,
        {
          offeringId: offering.id,
          originalFilename: 'simpsons-study-guide.pdf',
          ...store(
            `Simpsons University synthetic study guide: ${offering.title}`,
          ),
        },
        resolver,
      );
      await scan(receipt.id);
      const material = await materials.create(teacher, {
        offeringId: offering.id,
        fileId: receipt.id,
        title: `${offering.title}: synthetic study guide`,
      });
      await materials.publish(teacher, material.id, {
        expectedVersion: material.version,
      });
      const announcement = (await announcements.create(teacher, {
        offeringId: offering.id,
        title: `Welcome to ${offering.title}`,
        body: 'Simpsons University synthetic teaching announcement. No real students or academic records are represented.',
      }))!;
      await announcements.publish(teacher, announcement.id, {
        expectedVersion: announcement.version,
      });
      const current = (await assignments.create(teacher, {
        offeringId: offering.id,
        title: `${offering.title}: current individual PDF assignment`,
        instructions:
          'Submit one synthetic PDF. This is demonstration coursework only.',
        dueAt: new Date(Date.now() + 14 * 86400000).toISOString(),
        dueTimeZone: 'Europe/Berlin',
        maxScore: 100,
      }))!;
      await assignments.recordExtension(teacher, current.id, {
        enrollmentId: first.enrollmentId,
        newDueAt: new Date(Date.now() + 21 * 86400000).toISOString(),
        reason:
          'Synthetic demonstration of an approved academic extension; no health or personal information.',
      });
      const completed = (await assignments.create(teacher, {
        offeringId: offering.id,
        title: `${offering.title}: completed individual PDF assignment`,
        instructions:
          'Synthetic completed coursework for the marking and amendment demonstration.',
        dueAt: new Date(Date.now() + 86400000).toISOString(),
        dueTimeZone: 'Europe/Berlin',
        maxScore: 100,
      }))!;
      async function submit(
        entry: typeof first,
        assignmentId: string,
        label: string,
      ) {
        const attempt = await submissions.receive(
          await academic.login(entry.student),
          {
            assignmentId,
            originalFilename: 'simpsons-synthetic-coursework.pdf',
            ...store(label),
          },
          resolver,
        );
        await scan(attempt.privateFileId);
        return attempt;
      }
      await submit(
        first,
        completed.id,
        'Simpsons University synthetic coursework: retained first attempt',
      );
      const selected = await submit(
        first,
        completed.id,
        'Simpsons University synthetic coursework: revised second attempt',
      );
      await submit(
        second,
        completed.id,
        'Simpsons University synthetic coursework: another student in the same offering',
      );
      const pendingDraftAttempt = await submit(
        second,
        current.id,
        'Simpsons University synthetic current coursework: awaiting marking',
      );
      // Close the completed assignment using the ordinary, audited versioned
      // edit, after actual receipts/scans. Never backdate a receipt or bypass the
      // publication deadline rule to manufacture historical data.
      const closed = (await assignments.update(teacher, completed.id, {
        dueAt: new Date().toISOString(),
        expectedVersion: completed.version,
      }))!;
      const draft = await grades.createDraft(ta, {
        assignmentId: completed.id,
        enrollmentId: first.enrollmentId,
        attemptId: selected.attemptId,
        score: 78,
        feedback:
          'Synthetic published feedback: sound analysis, with one rubric band to review.',
        expectedEligibilityVersion: closed.eligibilityVersion,
        expectedMaximumScore: 100,
      });
      const confirmed = await grades.confirmDraft(teacher, draft.id, {
        expectedVersion: draft.version,
        expectedEligibilityVersion: closed.eligibilityVersion,
        expectedMaximumScore: 100,
      });
      // SRS M03-03: the offering's independent course coordinator approves the
      // exact confirmed mark before the instructor can release it.
      const approved = await grades.approveDraft(
        await academic.login(coordinator),
        confirmed.id,
        { expectedVersion: confirmed.version },
      );
      await grades.publish(teacher, confirmed.id, {
        expectedVersion: approved.version,
        expectedEligibilityVersion: closed.eligibilityVersion,
        expectedMaximumScore: 100,
      });
      const managed = await assignments.managed(teacher, {
        offeringId: offering.id,
        limit: 50,
      });
      const currentState = managed.items.find(
        (item) => item.id === current.id,
      )!;
      await grades.createDraft(ta, {
        assignmentId: current.id,
        enrollmentId: second.enrollmentId,
        attemptId: pendingDraftAttempt.attemptId,
        score: 65,
        feedback: 'Synthetic draft feedback: not released to the student.',
        expectedEligibilityVersion: currentState.eligibilityVersion,
        expectedMaximumScore: 100,
      });
      let amendmentId: string | undefined;
      if (index === 0) {
        const proposed = await amendments.request(teacher, {
          gradeId: draft.gradeId,
          expectedRevision: 1,
          attemptId: selected.attemptId,
          proposedScore: 82,
          proposedFeedback:
            'Synthetic corrected feedback: the second rubric band earns four additional marks.',
          reason:
            'Synthetic demonstration: the second answer was initially marked against the wrong rubric band.',
        });
        const decided = await amendments.decide(
          await academic.login(coordinator),
          proposed.item.id,
          { decision: 'APPROVE', expectedVersion: proposed.item.version },
        );
        if (decided.item.status !== 'APPROVED')
          throw new Error('Synthetic amendment was not approved.');
        amendmentId = decided.item.id;
      }
      fixtures.push({
        offeringId: offering.id,
        materialId: material.id,
        announcementId: announcement.id,
        currentAssignmentId: current.id,
        completedAssignmentId: completed.id,
        publishedPersonId: first.student.personId,
        draftPersonId: second.student.personId,
        amendmentId,
      });
    }
    return fixtures;
  } finally {
    await pool.end();
  }
}
