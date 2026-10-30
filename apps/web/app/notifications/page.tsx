import { AccountShell } from '../account-shell';
import { NotificationStatus } from './notification-status';

export const dynamic = 'force-dynamic';

export default function NotificationsPage() {
  return (
    <AccountShell title="Notification delivery status">
      <p>
        Synthetic fixtures only. Every invitation, recovery link and account
        notice is one server-created row with one lifecycle: queued, then sent,
        expired, revoked or failed. This page is a read-only operator view. It
        shows that a notification is still owed, was delivered, or stopped and
        why — never the recipient, the address, the mail body or the action
        token. There is no button to send, retry or reveal anything: a terminal
        notification stays terminal, and a renewed action needs a fresh business
        decision rather than an operator nudge.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. كل دعوة ورابط استعادة وإشعار أمني هو صفٌّ واحد
        يُنشئه الخادم بدورة حياة واحدة: في الانتظار، ثم مُرسل أو منتهٍ أو ملغى
        أو فاشل. هذه الصفحة عرض قراءة فقط للمشغّل، تُبيّن أن الإشعار ما زال
        مطلوبًا أو أُرسل أو توقف ولماذا — دون المستلم أو عنوانه أو نص الرسالة أو
        رمز الإجراء. لا يوجد زر إرسال أو إعادة محاولة أو كشف.
      </p>
      <NotificationStatus />
    </AccountShell>
  );
}
