import Link from 'next/link';
import type { ReactNode } from 'react';

export function AccountShell({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <main className="account-page">
      <header>
        <span className="mark" aria-hidden="true">
          A
        </span>
        <Link href="/">Aegis LMS</Link>
        <span className="badge">LOCAL · SYNTHETIC DATA</span>
      </header>
      <section className="intro">
        <p className="eyebrow">MANAGED ACCOUNTS</p>
        <h1>{title}</h1>
        <aside aria-label="Local demonstration notice">
          This is a synthetic-data demonstration only. No public registration or
          real-user access. Activation does not sign you in; MFA is required
          before learning access.
          <p lang="ar" dir="rtl">
            عرض محلي ببيانات اصطناعية فقط. لا يوجد تسجيل عام أو وصول لمستخدمين
            حقيقيين. تفعيل الحساب لا يسجل دخولك؛ المصادقة متعددة العوامل مطلوبة
            قبل الوصول إلى المحتوى التعليمي.
          </p>
        </aside>
      </section>
      <section className="account-panel" aria-label={title}>
        {children}
      </section>
    </main>
  );
}
