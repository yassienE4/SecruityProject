import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { NotificationStatus } from './notification-status';

export const metadata: Metadata = { title: 'Email delivery · Aegis LMS' };

export const dynamic = 'force-dynamic';

export default function NotificationsPage() {
  return (
    <AccountShell
      title="Email delivery"
      intro={
        <>
          <p>
            Check whether each invitation, recovery link and account notice was
            sent. The list shows its state and the reason it stopped, if it did.
          </p>
          <Arabic>
            تحقّق مما إذا أُرسلت كل دعوة ورابط استعادة وإشعار حساب. تعرض القائمة
            الحالة وسبب التوقف إن وُجد.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            Each notification is queued first, then sent, expired, revoked or
            failed. This page is read-only. It never shows the recipient, their
            address, the message or the link in it.
          </p>
          <p>
            There is no button to send again. A notification that stopped stays
            stopped. To send a new invitation or recovery link, start a new
            request.
          </p>
          <Arabic>
            هذه الصفحة للقراءة فقط ولا تعرض المستلم أو عنوانه أو نص الرسالة أو
            الرابط. لا يوجد زر لإعادة الإرسال، ولإرسال رابط جديد ابدأ طلبًا
            جديدًا.
          </Arabic>
        </>
      }
    >
      <NotificationStatus />
    </AccountShell>
  );
}
