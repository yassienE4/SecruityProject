import { isRoleActionAllowed } from './permission-catalog';

/**
 * Which pages the side navigation offers a signed-in person.
 *
 * This is a display hint, not authorization. Every page still asks its own
 * route, and that route re-checks the session, the grant, the scope and any
 * membership. A page listed here can still answer "unavailable" (for example a
 * student with no current enrollment), and hiding a page never protects it.
 *
 * Each rule mirrors the first gate of the page's own service: a live grant for
 * one of the named actions, on a role the reviewed catalog makes eligible for
 * that action.
 */
export type LiveGrant = { role: string; action: string; scope: string };

type Rule = (grants: readonly LiveGrant[]) => boolean;

const any =
  (...actions: string[]): Rule =>
  (grants) =>
    grants.some((grant) => actions.includes(grant.action));

export const navigationRules: Record<string, Rule> = {
  '/announcements': any('learning.read', 'announcement.create'),
  '/materials': any('learning.read', 'material.create'),
  '/assignments': any('assignment.read', 'assignment.create'),
  '/submissions': any('attempt.upload', 'marking.read'),
  '/results': (grants) =>
    grants.some(
      (grant) => grant.role === 'student' && grant.action === 'grade.read',
    ),
  '/grades': any('grade.draft'),
  '/approvals': any('grade.approve'),
  '/amendments': any(
    'amendment.request',
    'amendment.approve',
    'amendment.reject',
  ),
  '/enrollment': any('enrollment.enroll', 'teaching.assign'),
  '/catalog': any('organization.read', 'catalog.read'),
  '/privileges': any('grant.request', 'grant.approve'),
  '/recovery': any(
    'recovery.read',
    'recovery.initiate',
    'account.suspend',
    'account.close',
  ),
  '/reports': any('report.aggregate', 'report.identifiable', 'report.export'),
  '/privacy': any('privacy.read', 'privacy.record', 'retention.operate'),
  '/notifications': any('security.events.read'),
  '/invitations': any('invitation.create'),
  '/security': (grants) =>
    grants.some(
      (grant) =>
        grant.action === 'security.events.read' && grant.scope === 'UNIVERSITY',
    ),
  '/private-files': any('attempt.upload'),
  // Every signed-in account owns these.
  '/passkeys': () => true,
  '/my-data': () => true,
};

export function navigablePages(grants: readonly LiveGrant[]) {
  const eligible = grants.filter((grant) =>
    isRoleActionAllowed(grant.role, grant.action),
  );
  return Object.entries(navigationRules)
    .filter(([, rule]) => rule(eligible))
    .map(([page]) => page);
}
