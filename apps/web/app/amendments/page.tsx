import { AccountShell } from '../account-shell';
import { AmendmentReviewWorkflow } from './amendment-review';

export const dynamic = 'force-dynamic';

export default function AmendmentsPage() {
  return (
    <AccountShell title="Correction requests">
      <p>
        Synthetic fixtures only. A published result is immutable. The one
        exception is a reasoned correction: an eligible academic person proposes
        one exact published revision, one exact attempt, one exact score, one
        exact plain-text feedback body and a reason, and a{' '}
        <strong>different</strong> eligible person decides it. This page is the
        reviewer surface for that decision. It reads{' '}
        <code>GET /api/amendments</code>, which returns only the requests the
        caller may read, and it offers a decision only where the server already
        said one is legitimate — never because a button was drawn.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. النتيجة المنشورة غير قابلة للتعديل. الاستثناء
        الوحيد هو تصحيح مُعلَّل: يقترح شخص أكاديمي مؤهل إصداراً منشوراً بعينه
        ومحاولة بعينها ودرجة بعينها وملاحظات نصية بعينها وسبباً، ويقرره{' '}
        <strong>شخص آخر</strong> مؤهل. هذه الصفحة هي واجهة المراجع لهذا القرار،
        تقرأ <code>GET /api/amendments</code> الذي لا يعيد إلا الطلبات المسموح
        بقراءتها، ولا تعرض قراراً إلا حيث قال الخادم إنه مشروع.
      </p>
      <p>
        Independence is re-checked in the committing transaction, against people
        rather than accounts: a second account of the requester or of the
        student is not an independent reviewer, and both of those people are
        refused even while holding a genuine approval action. A decision that
        arrives after the request expired, after the requester lost the
        authority they proposed under, or after the corrected revision stopped
        being the latest one is a refusal, not a reinterpretation. Two
        simultaneous decisions produce exactly one winner: the loser is told the
        request moved and no second revision is appended.
      </p>
      <p>
        Approving appends exactly the payload the reviewer read as the next
        immutable revision, carries the frozen denominator and the deadline
        forward unchanged, and writes its audit record in the same transaction.
        Rejecting publishes nothing and keeps the request as the reasoned record
        of the rejection. A proposal cannot be edited: a changed payload is a
        new request. A teaching assistant holds neither action.
      </p>
      <p lang="ar" dir="rtl">
        يُعاد التحقق من الاستقلال داخل المعاملة نفسها، على مستوى الأشخاص لا
        الحسابات: الحساب الثاني للمقترح أو للطالب ليس مراجعاً مستقلاً، ويُرفض
        كلاهما حتى مع صلاحية اعتماد حقيقية. القرار الذي يصل بعد انتهاء الطلب أو
        بعد فقدان المقترح لأهليته أو بعد أن يتوقف الإصدار المصحَّح عن كونه
        الأحدث يُرفض ولا يُعاد تفسيره. والقراران المتزامنان ينتجان فائزاً واحداً
        فقط: من يخسر يُبلَّغ بأن الطلب تغيّر ولا يُضاف إصدار ثانٍ.
      </p>
      <AmendmentReviewWorkflow />
    </AccountShell>
  );
}
