import createDOMPurify from 'dompurify';
import monacoDOMPurify from './dompurify';

describe('Monaco DOMPurify instance', () => {
  it('keeps Monaco hook cleanup isolated from other sanitizers', () => {
    const applicationDOMPurify = createDOMPurify(window);
    const applicationHook = jest.fn();

    applicationDOMPurify.addHook('uponSanitizeElement', applicationHook);
    monacoDOMPurify.addHook('uponSanitizeElement', jest.fn());
    monacoDOMPurify.removeAllHooks();
    applicationDOMPurify.sanitize('<p>safe</p>');

    expect(monacoDOMPurify).not.toBe(applicationDOMPurify);
    expect(monacoDOMPurify.version).toBe(createDOMPurify.version);
    expect(applicationHook).toHaveBeenCalled();
  });
});
