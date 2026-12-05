/**
 * The site map shown in the side navigation and on the home page.
 *
 * Every page is listed for everyone. A link is not permission: each page asks
 * the API, and the API decides what the signed-in person may see or change.
 */
export type NavigationLink = { href: string; label: string; summary: string };
export type NavigationGroup = { title: string; links: NavigationLink[] };

export const navigation: NavigationGroup[] = [
  {
    title: 'Learning',
    links: [
      {
        href: '/announcements',
        label: 'Announcements',
        summary: 'Read news from the courses you take or teach.',
      },
      {
        href: '/materials',
        label: 'Materials',
        summary: 'Download course PDFs that passed the virus scan.',
      },
      {
        href: '/assignments',
        label: 'Assignments',
        summary: 'See deadlines. Staff set assignments and extensions.',
      },
      {
        href: '/submissions',
        label: 'Submissions',
        summary: 'Upload your work and check its scan result.',
      },
      {
        href: '/results',
        label: 'Results',
        summary: 'See your published marks and download a transcript.',
      },
    ],
  },
  {
    title: 'Teaching',
    links: [
      {
        href: '/grades',
        label: 'Grade drafts',
        summary: 'Mark submissions and sign off drafts.',
      },
      {
        href: '/approvals',
        label: 'Grade approvals',
        summary: 'Approve confirmed marks before they are published.',
      },
      {
        href: '/amendments',
        label: 'Corrections',
        summary: 'Review requests to correct a published mark.',
      },
      {
        href: '/enrollment',
        label: 'Enrollment',
        summary: 'Enroll students and assign teaching staff.',
      },
    ],
  },
  {
    title: 'Administration',
    links: [
      {
        href: '/catalog',
        label: 'Catalog',
        summary: 'Manage departments, terms, courses and offerings.',
      },
      {
        href: '/privileges',
        label: 'Privilege requests',
        summary: 'Request a role. A second person must approve it.',
      },
      {
        href: '/recovery',
        label: 'Account recovery',
        summary: 'Help a person who lost access, and close accounts.',
      },
      {
        href: '/reports',
        label: 'Reports',
        summary: 'Read cohort counts and export approved reports.',
      },
      {
        href: '/privacy',
        label: 'Privacy requests',
        summary: 'Record access and erasure requests and retention.',
      },
      {
        href: '/notifications',
        label: 'Email delivery',
        summary: 'Check whether invitation and recovery emails went out.',
      },
      {
        href: '/invitations',
        label: 'Invitations',
        summary: 'Invite a person to create an account.',
      },
    ],
  },
  {
    title: 'Security',
    links: [
      {
        href: '/security',
        label: 'Security dashboard',
        summary: 'Watch sign-in failures, alerts and backup health.',
      },
      {
        href: '/verify',
        label: 'Verify a transcript',
        summary: 'Check that a transcript PDF is genuine. No account needed.',
      },
    ],
  },
  {
    title: 'Your account',
    links: [
      {
        href: '/passkeys',
        label: 'Passkeys',
        summary: 'Sign in with a passkey or security key.',
      },
      {
        href: '/my-data',
        label: 'Your data',
        summary: 'Download a copy of the personal data held about you.',
      },
      {
        href: '/private-files',
        label: 'Private files',
        summary: 'Upload a private PDF for a course you take.',
      },
    ],
  },
];
