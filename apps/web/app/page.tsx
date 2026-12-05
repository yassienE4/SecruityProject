import Link from 'next/link';
import { Arabic } from './language';
import { navigation } from './navigation';
import { FoundationCheck } from './status';

export default function HomePage() {
  return (
    <main className="home">
      <section className="hero" aria-labelledby="title">
        <p className="eyebrow">Simpsons University</p>
        <h1 id="title">Aegis LMS</h1>
        <p className="lead">
          Students read course materials, hand in work and see their marks.
          Staff set assignments, mark work and publish results. Simpsons
          University is fictional, and every account here is a test account.
        </p>
        <Arabic>
          يقرأ الطلاب المواد الدراسية ويسلّمون أعمالهم ويطّلعون على درجاتهم.
          ويضع الموظفون المهام ويصحّحون الأعمال وينشرون النتائج. جامعة سيمبسون
          جامعة خيالية، وكل حساب هنا حساب تجريبي.
        </Arabic>
        <p className="hero-actions">
          <Link className="button-link" href="/sign-in">
            Sign in
          </Link>
          <Link className="button-link secondary" href="/verify">
            Verify a transcript
          </Link>
        </p>
      </section>

      <section className="section-grid" aria-label="What you can do">
        {navigation.map((group) => (
          <article key={group.title} className="section-card">
            <h2>{group.title}</h2>
            <ul>
              {group.links.map((link) => (
                <li key={link.href}>
                  <Link href={link.href}>{link.label}</Link>
                  <span>{link.summary}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </section>

      <section className="panel" aria-labelledby="check-title">
        <div>
          <h2 id="check-title">Service check</h2>
          <p>
            This button asks the server whether it and its database are up, and
            sends one request protected against cross-site request forgery. It
            does not sign you in.
          </p>
        </div>
        <FoundationCheck />
      </section>

      <footer>
        <span>Aegis LMS · Simpsons University · synthetic data only</span>
        <span>English, with Arabic notices from the header button</span>
      </footer>
    </main>
  );
}
