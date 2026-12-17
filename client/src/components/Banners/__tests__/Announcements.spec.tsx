import { useRef } from 'react';
import { ToastContext } from '@librechat/client';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TPopup } from 'librechat-data-provider';
import Announcements, { useAnnouncementMenu } from '../Announcements';
import * as links from '~/utils/links';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return { ...original, dataService: { ...original.dataService } };
});

jest.mock('~/hooks/useLocalize', () => () => (key: string) => key);

const showToast = jest.fn();
const options = { menuLabel: 'Nouveautés', archiveUrl: '/docs/documentation/nouveautes-v2/' };
const popup: TPopup = {
  bannerId: 'release-v2',
  displayFrom: '2026-01-01T00:00:00.000Z',
  message: `<h2>Bienvenue sur EPTM CHAT V2</h2>
    <p>Découvrez les nouveautés en une minute.</p>
    <video src="/docs/assets/videos/nouveautes-v2.mp4" poster="/docs/assets/videos/nouveautes-v2.jpg"></video>
    <a href="${options.archiveUrl}">Lire le guide</a>`,
  dismissed: false,
};

function Menu() {
  const menu = useAnnouncementMenu();
  const trigger = useRef<HTMLButtonElement>(null);
  return menu ? (
    <button ref={trigger} onClick={() => menu.open(trigger)}>
      {menu.label}
    </button>
  ) : null;
}

function App({
  client,
  ready = true,
  account = 'a',
}: {
  client: QueryClient;
  ready?: boolean;
  account?: string;
}) {
  return (
    <QueryClientProvider client={client}>
      <ToastContext.Provider value={{ showToast }}>
        <Announcements key={account} userId={account} options={ready ? options : undefined}>
          <Menu />
        </Announcements>
      </ToastContext.Provider>
    </QueryClientProvider>
  );
}

const newClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retryDelay: 0 },
      mutations: { retryDelay: 0 },
    },
  });
const close = () => fireEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));

it('waits for the host, renders the inline player and persists a single dismissal across replays', async () => {
  const client = newClient();
  const get = jest.spyOn(dataService, 'getPopup').mockResolvedValue({ popup });
  const dismiss = jest.spyOn(dataService, 'dismissPopup').mockResolvedValue({ ok: true });
  const { rerender } = render(<App client={client} ready={false} />);
  expect(get).not.toHaveBeenCalled();
  expect(screen.queryByText(options.menuLabel)).not.toBeInTheDocument();
  rerender(<App client={client} />);
  const dialog = await screen.findByRole('dialog', { name: options.menuLabel });
  expect(dialog).toHaveTextContent('Découvrez les nouveautés en une minute.');
  const video = dialog.querySelector('video');
  expect(video).toHaveAttribute('src', '/docs/assets/videos/nouveautes-v2.mp4');
  expect(video).toHaveAttribute('poster', '/docs/assets/videos/nouveautes-v2.jpg');
  expect(video).toHaveAttribute('controls');
  expect(video).toHaveAttribute('playsinline');
  expect(video).toHaveAttribute('preload', 'none');
  expect(video).not.toHaveAttribute('autoplay');
  expect(screen.getByRole('link')).toHaveAttribute('href', options.archiveUrl);
  close();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await waitFor(() =>
    expect(client.getQueryData([QueryKeys.popup, 'a'])).toMatchObject({
      popup: { dismissed: true },
    }),
  );
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith(popup.bannerId));
  fireEvent.click(screen.getByText(options.menuLabel));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  close();
  await waitFor(() => expect(screen.getByText(options.menuLabel)).toHaveFocus());
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it('never flashes a stale popup and keeps the dismissal scoped to the account', async () => {
  const client = newClient();
  client.setQueryData([QueryKeys.popup, 'a'], { popup });
  const get = jest
    .spyOn(dataService, 'getPopup')
    .mockResolvedValueOnce({ popup: { ...popup, dismissed: true } })
    .mockResolvedValueOnce({ popup });
  const { rerender } = render(<App client={client} />);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await waitFor(() =>
    expect(client.getQueryData([QueryKeys.popup, 'a'])).toMatchObject({
      popup: { dismissed: true },
    }),
  );
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(<App account="b" client={client} />);
  expect(await screen.findByRole('dialog')).toBeVisible();
  expect(get).toHaveBeenCalledTimes(2);
});

it('filters popup HTML and keeps a close action if media fails', async () => {
  jest.spyOn(dataService, 'dismissPopup').mockResolvedValue({ ok: true });
  jest.spyOn(dataService, 'getPopup').mockResolvedValue({
    popup: {
      ...popup,
      message: `<em>text</em><script>alert(1)</script>
        <video src="/docs/test.mp4" autoplay poster="/docs/../hidden" onplay="alert(1)"></video>
        <video src="//other.test/file.mp4"></video><a href="//other.test">unsafe</a>`,
    },
  });
  render(<App client={newClient()} />);
  const dialog = await screen.findByRole('dialog', { name: options.menuLabel });
  expect(dialog.querySelector('em')).toHaveTextContent('text');
  expect(dialog.querySelector('script')).toBeNull();
  expect(dialog.querySelectorAll('video')).toHaveLength(1);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  const video = dialog.querySelector('video')!;
  expect(video).not.toHaveAttribute('poster');
  expect(video).not.toHaveAttribute('autoplay');
  expect(video).not.toHaveAttribute('onplay');
  fireEvent.error(video);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_announcement_video_error');
  close();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it.each([null, { ...popup, message: '<video src="//invalid.test/a.mp4"></video>' }])(
  'keeps the archive accessible without a displayable announcement',
  async (record) => {
    const client = newClient();
    jest.spyOn(dataService, 'getPopup').mockResolvedValue({ popup: record });
    const open = jest.spyOn(links, 'openInNewTab').mockImplementation(() => undefined);
    render(<App client={client} />);
    await waitFor(() =>
      expect(client.getQueryData([QueryKeys.popup, 'a'])).toEqual({ popup: record }),
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(options.menuLabel));
    expect(open).toHaveBeenCalledWith(options.archiveUrl);
  },
);

it('lets the user continue when the receipt cannot be saved', async () => {
  const failure = new Error('offline');
  jest.spyOn(console, 'error').mockImplementationOnce((error) => expect(error).toBe(failure));
  jest.spyOn(dataService, 'getPopup').mockResolvedValue({ popup });
  jest.spyOn(dataService, 'dismissPopup').mockRejectedValue(failure);
  render(<App client={newClient()} />);
  await screen.findByRole('dialog');
  close();
  await waitFor(() =>
    expect(showToast).toHaveBeenCalledWith({
      message: 'com_ui_announcement_save_error',
      status: 'error',
    }),
  );
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
