import { navigablePages, navigationRules } from '../../src/navigation';
import { roleActions } from '../../src/permission-catalog';

/** Every live grant a holder of `role` would carry at the given scope. */
function grantsOf(role: keyof typeof roleActions, scope = 'OFFERING') {
  return roleActions[role].map((action) => ({ role, action, scope }));
}

describe('side navigation pages (display hint only)', () => {
  it('shows a student learning pages and hides staff and administration pages', () => {
    const pages = navigablePages(grantsOf('student'));
    expect(pages).toEqual(
      expect.arrayContaining([
        '/announcements',
        '/materials',
        '/assignments',
        '/submissions',
        '/results',
        '/private-files',
        '/passkeys',
        '/my-data',
      ]),
    );
    for (const hidden of [
      '/catalog',
      '/grades',
      '/approvals',
      '/enrollment',
      '/reports',
      '/security',
      '/privacy',
      '/recovery',
      '/notifications',
      '/invitations',
    ])
      expect(pages).not.toContain(hidden);
  });

  it('shows a registrar the catalog and enrollment but not grading', () => {
    const pages = navigablePages(grantsOf('registrar', 'ORG_UNIT'));
    expect(pages).toEqual(
      expect.arrayContaining(['/catalog', '/enrollment', '/invitations']),
    );
    expect(pages).not.toContain('/grades');
    expect(pages).not.toContain('/results');
  });

  it('shows results only to a student, not to staff who also hold grade.read', () => {
    expect(navigablePages(grantsOf('instructor'))).not.toContain('/results');
    expect(navigablePages(grantsOf('instructor'))).toContain('/grades');
  });

  it('shows the security dashboard only for a university-wide grant', () => {
    expect(
      navigablePages(grantsOf('security_officer', 'ORG_UNIT')),
    ).not.toContain('/security');
    expect(
      navigablePages(grantsOf('security_officer', 'UNIVERSITY')),
    ).toContain('/security');
  });

  it('ignores a grant whose role is not eligible for the action', () => {
    expect(
      navigablePages([
        { role: 'student', action: 'catalog.read', scope: 'UNIVERSITY' },
      ]),
    ).not.toContain('/catalog');
  });

  it('names only pages the web application serves', () => {
    for (const page of Object.keys(navigationRules))
      expect(page).toMatch(/^\/[a-z-]+$/);
  });
});
