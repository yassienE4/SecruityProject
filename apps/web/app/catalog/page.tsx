import type { Metadata } from 'next';
import { AccountShell } from '../account-shell';
import { Arabic } from '../language';
import { CatalogWorkflow } from './catalog-workflow';

export const metadata: Metadata = { title: 'Catalog · Aegis LMS' };

export default function CatalogPage() {
  return (
    <AccountShell
      title="Catalog"
      intro={
        <>
          <p>
            Manage departments, terms, courses and the offerings of each course
            in a term.
          </p>
          <Arabic>
            أدر الأقسام والفصول الدراسية والمقررات وعروض كل مقرر في كل فصل.
          </Arabic>
        </>
      }
      about={
        <>
          <p>
            You can change only the parts of the organization delegated to you.
            The server checks that scope on every change and records each change
            in the audit log. Archived offerings are read-only.
          </p>
          <p>
            Times are shown in the term's own time zone, not your browser's.
          </p>
          <Arabic>
            لا يمكنك تغيير إلا الأجزاء المفوَّضة إليك، ويتحقق الخادم من ذلك
            ويسجّل كل تغيير. العروض المؤرشفة للقراءة فقط، وتظهر الأوقات بالمنطقة
            الزمنية للفصل.
          </Arabic>
        </>
      }
    >
      <CatalogWorkflow />
    </AccountShell>
  );
}
