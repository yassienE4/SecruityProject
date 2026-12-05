import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { AmendmentReviewWorkflow } from './amendment-review';

export const metadata: Metadata = { title: 'Corrections · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function AmendmentsPage() {
  return (
    <AccountShell
      title="Corrections"
      intro={
        <>
          <p>
            Review requests to correct a published mark. A different person from
            the one who asked must decide each request.
          </p>
          <Arabic>
            راجع طلبات تصحيح الدرجات المنشورة. يجب أن يقرر كل طلب شخصٌ غير الشخص
            الذي قدّمه.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Nobody can edit a published result. A correction request names the
            exact published revision, the attempt, the new score, the new
            feedback and a reason. Approving it adds the corrected revision as
            the next revision. Every earlier revision stays readable. Rejecting
            it publishes nothing and keeps the request as the record of the
            rejection.
          </p>
          <p>
            The server compares people, not accounts. A second account belonging
            to the requester or the student cannot approve. The server refuses a
            decision that arrives after the request expired, after the requester
            lost the right to ask, or after a newer revision was published. If
            two reviewers decide at the same moment, only one decision counts.
          </p>
          <p>
            You cannot edit a request. Changing it means making a new request.
            Teaching assistants can neither request nor approve corrections.
          </p>
          <Arabic>
            لا يمكن تعديل النتيجة المنشورة. يحدد طلب التصحيح الإصدار المنشور
            والمحاولة والدرجة الجديدة والملاحظات والسبب. الموافقة تضيف الإصدار
            المصحّح وتبقى الإصدارات السابقة مقروءة. يقارن الخادم الأشخاص لا
            الحسابات، ويُحتسب قرار واحد فقط إذا قرر مراجعان في اللحظة نفسها.
          </Arabic>
        </>
      }
    >
      <AmendmentReviewWorkflow />
    </AccountShell>
  );
}
