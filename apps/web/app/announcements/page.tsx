import { AccountShell } from '../account-shell';
import { AnnouncementWorkflow } from './announcement-workflow';

export default function AnnouncementsPage() {
  return (
    <AccountShell title="Announcements">
      <p>
        Synthetic fixtures only. This page lists the announcements you may
        currently read: published announcements of offerings you are presently
        enrolled in or teaching. Announcements are in the application only —
        they are never emailed or pushed as notifications. The Nest API is the
        only authority: it rechecks your current organization/offering authority
        and membership on every request, so a withdrawn enrollment or an ended
        teaching duty removes access on your next request, not at your next
        sign-in.
      </p>
      <p lang="ar" dir="rtl">
        بيانات اصطناعية فقط. تعرض هذه الصفحة الإعلانات التي يحق لك قراءتها
        حاليًا: الإعلانات المنشورة للعروض الدراسية المسجَّل بها أو التي
        تُدرِّسها الآن. الإعلانات داخل التطبيق فقط ولا تُرسل بالبريد أو
        كإشعارات. الخادم هو المرجع الوحيد للصلاحيات، ويعيد فحص صلاحيتك وعضويتك
        الحالية في كل طلب.
      </p>
      <p>
        Announcement text is stored and displayed as plain text. Any angle
        brackets, quotes or script-like characters an author typed are shown
        literally and are never interpreted as markup.
      </p>
      <p lang="ar" dir="rtl">
        يُخزَّن نص الإعلان ويُعرض كنص عادي. أي أقواس زاوية أو علامات اقتباس أو
        رموز شبيهة بالبرامج النصية كتبها المؤلف تظهر كما هي ولا تُفسَّر إطلاقًا
        كترميز قابل للتنفيذ.
      </p>
      <AnnouncementWorkflow />
    </AccountShell>
  );
}
