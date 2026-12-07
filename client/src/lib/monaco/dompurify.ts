import createDOMPurify from 'dompurify';

/**
 * Monaco adds and removes hooks around every sanitization. Keep those hooks on an instance that
 * Monaco alone owns so `removeAllHooks()` cannot clear a sanitizer used elsewhere in LibreChat.
 */
const monacoDOMPurify = typeof window === 'undefined' ? createDOMPurify() : createDOMPurify(window);

export default monacoDOMPurify;
