/** Only same-origin static documentation assets. No escapes, hidden files or traversal. */
export function isDocsPath(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length <= 1024 &&
    !value.includes('..') &&
    /^\/docs\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/?$/.test(value)
  );
}

export type TPopup = {
  bannerId: string;
  message: string;
  dismissed: boolean;
  displayFrom: string;
  displayTo?: string;
};

export type TPopupResponse = { popup: TPopup | null };
export type TDismissPopupResponse = { ok: true };
