import { popup, dismissPopup } from './api-endpoints';
import { isDocsPath } from './announcements';
import { interfaceSchema } from './config';

describe('announcement settings', () => {
  it('opts in explicitly and keeps the menu archive local', () => {
    expect(interfaceSchema.parse({}).announcements).toBeUndefined();
    const announcements = {
      menuLabel: 'Nouveautés',
      archiveUrl: '/docs/documentation/nouveautes-v2/',
    };
    expect(interfaceSchema.parse({ announcements }).announcements).toEqual(announcements);
    expect(isDocsPath('/docs/assets/videos/nouveautes-v2.mp4')).toBe(true);
    expect(isDocsPath('/docs/assets/videos/nouveautes-v2.jpg')).toBe(true);
  });

  it.each([
    '/docs/',
    '/docs/.hidden',
    '/docs/../private',
    '/docs/%2e%2e/private',
    '/docs/a//b',
    '/docs/a\\b',
    '/docs/a?next=elsewhere',
    '/docs/a#file',
    '/docs/' + 'a'.repeat(1024),
    '//other.test/docs/file',
    'https://other.test/file',
    'javascript:alert(1)',
  ])('rejects %s', (archiveUrl) => {
    expect(isDocsPath(archiveUrl)).toBe(false);
    expect(interfaceSchema.safeParse({ announcements: { archiveUrl } }).success).toBe(false);
  });

  it('keeps the announcement id in a single path segment', () => {
    expect(popup()).toMatch(/\/api\/banner\/popup$/);
    expect(dismissPopup('x/y?#')).toBe(`${popup()}/x%2Fy%3F%23/dismiss`);
  });
});
