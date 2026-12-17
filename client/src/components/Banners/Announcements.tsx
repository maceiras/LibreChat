import { useRef, useMemo, useState, useContext, createContext } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService, isDocsPath, MutationKeys } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogContent,
  useToastContext,
} from '@librechat/client';
import type { TPopupResponse, TInterfaceConfig } from 'librechat-data-provider';
import type { ReactNode, RefObject } from 'react';
import {
  CONFIG_HTML_LINK_ATTR,
  CONFIG_HTML_RICH_TEXT_TAGS,
  createConfigHtmlSanitizer,
} from '~/utils/configHtml';
import useLocalize from '~/hooks/useLocalize';
import { openInNewTab } from '~/utils/links';

const sanitize = createConfigHtmlSanitizer({
  allowedTags: [...CONFIG_HTML_RICH_TEXT_TAGS, 'h2', 'video'],
  allowedAttr: [...CONFIG_HTML_LINK_ATTR, 'src', 'poster'],
  allowUrl: isDocsPath,
});

type MenuAction = { label: string; open: (trigger: RefObject<HTMLButtonElement>) => void };
const AnnouncementContext = createContext<MenuAction | null>(null);

export const useAnnouncementMenu = () => useContext(AnnouncementContext);

export default function Announcements({
  userId,
  options,
  children,
}: {
  userId?: string;
  options?: TInterfaceConfig['announcements'];
  children: ReactNode;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const queryClient = useQueryClient();
  const [trigger, setTrigger] = useState<RefObject<HTMLButtonElement>>();
  const queryKey = [QueryKeys.popup, userId];
  const enabled = !!userId && options != null;
  const query = useQuery(queryKey, dataService.getPopup, {
    enabled,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  const dismiss = useMutation({
    mutationKey: [MutationKeys.dismissPopup, userId],
    mutationFn: dataService.dismissPopup,
    retry: 1,
    onError: () => {
      showToast({ message: localize('com_ui_announcement_save_error'), status: 'error' });
    },
  });

  // Wait for this account's fresh receipt before showing a previously cached announcement.
  const popup = enabled && query.isFetchedAfterMount && query.isSuccess ? query.data.popup : null;
  const html = useMemo(() => sanitize(popup?.message).trim(), [popup?.message]);
  const archive = options?.archiveUrl && isDocsPath(options.archiveUrl) ? options.archiveUrl : null;
  const label = options?.menuLabel || localize('com_nav_announcements');
  const menu =
    enabled && (html || archive)
      ? {
          label,
          open: (ref: RefObject<HTMLButtonElement>) => {
            if (html && popup && (!popup.displayTo || Date.parse(popup.displayTo) > Date.now())) {
              setTrigger(ref);
            } else if (archive) {
              openInNewTab(archive);
            }
          },
        }
      : null;

  return (
    <AnnouncementContext.Provider value={menu}>
      {children}
      {popup && html && (!popup.dismissed || trigger) && (
        <Announcement
          key={popup.bannerId}
          title={label}
          html={html}
          triggerRef={trigger}
          onClose={() => {
            setTrigger(undefined);
            if (popup.dismissed) {
              return;
            }
            queryClient.setQueryData<TPopupResponse>(queryKey, {
              popup: { ...popup, dismissed: true },
            });
            dismiss.mutate(popup.bannerId);
          }}
        />
      )}
    </AnnouncementContext.Provider>
  );
}

function Announcement({
  html,
  title,
  triggerRef,
  onClose,
}: {
  html: string;
  title: string;
  triggerRef?: RefObject<HTMLButtonElement>;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const content = useRef<HTMLDivElement>(null);
  const [videoFailed, setVideoFailed] = useState(false);

  return (
    <OGDialog open onOpenChange={(open) => !open && onClose()} triggerRef={triggerRef}>
      <OGDialogContent
        ref={content}
        tabIndex={-1}
        focusOutline="hidden"
        aria-describedby={undefined}
        className="w-11/12 max-w-2xl gap-5"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus();
        }}
      >
        <OGDialogTitle className="sr-only">{title}</OGDialogTitle>
        <div
          className="text-text-primary [&_a]:text-link min-w-0 space-y-4 leading-relaxed wrap-anywhere [&_a]:underline [&_a]:underline-offset-4 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-balance [&_ol]:list-inside [&_ol]:list-decimal [&_ul]:list-inside [&_ul]:list-disc [&_video]:aspect-video [&_video]:w-full [&_video]:rounded-xl [&>:first-child]:me-10"
          onErrorCapture={(event) => {
            if (event.target instanceof HTMLVideoElement) {
              event.target.hidden = true;
              setVideoFailed(true);
            }
          }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
        {videoFailed && <p role="status">{localize('com_ui_announcement_video_error')}</p>}
        <OGDialogClose asChild>
          <Button className="sm:justify-self-end">{localize('com_ui_continue')}</Button>
        </OGDialogClose>
      </OGDialogContent>
    </OGDialog>
  );
}
