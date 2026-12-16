import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import { markdownUrlTransform, resolveSandboxAttachment } from '../links';
import { MediaContext } from '~/Providers';
import MarkdownLite from '../MarkdownLite';
import Markdown from '../Markdown';

jest.mock('../Parts/LogLink', () => ({
  __esModule: true,
  default: ({
    href,
    filename,
    file_id,
    user,
    source,
    children,
  }: {
    href: string;
    filename: string;
    file_id?: string;
    user?: string;
    source?: string;
    children: React.ReactNode;
  }) => (
    <a
      href={href}
      data-filename={filename}
      data-file-id={file_id}
      data-user={user}
      data-source={source}
    >
      {children}
    </a>
  ),
}));

const attachment = (file_id: string, filename: string, filepath: string): TAttachment =>
  ({
    file_id,
    filename,
    filepath,
    user: 'user-1',
    source: 'local',
    messageId: 'message-1',
    toolCallId: 'tool-1',
    conversationId: 'conversation-1',
  }) as TAttachment;

const withAttachments = (children: React.ReactNode, attachments: TAttachment[]) => (
  <RecoilRoot>
    <MediaContext.Provider value={{ attachments }}>{children}</MediaContext.Provider>
  </RecoilRoot>
);

const renderWithAttachments = (children: React.ReactNode, attachments: TAttachment[]) =>
  render(withAttachments(children, attachments));

describe('sandbox markdown images', () => {
  const chart = attachment('chart', 'chart 1.png', '/images/user-1/chart.png');
  const source = 'sandbox:/mnt/data/plots/chart%201.png';
  const content = `Before\n\n![Figure 1](${source} "Results")\n\n[Download](${source})`;

  it('preserves sandbox image sources only for the Markdown image renderer', () => {
    expect(markdownUrlTransform(source, 'src', { tagName: 'img' })).toBe(source);
    expect(markdownUrlTransform(source, 'src', { tagName: 'video' })).toBe('');
    expect(markdownUrlTransform(source, 'src')).toBe('');
  });

  it.each([
    ['Markdown', <Markdown key="full" content={content} isLatestMessage={false} />],
    ['MarkdownLite', <MarkdownLite key="lite" content={content} />],
  ])('renders an inline image and its separate download link through %s', (_name, component) => {
    renderWithAttachments(component, [chart]);
    const image = screen.getByRole('img', { name: 'Figure 1' });
    expect(image).toHaveAttribute('src', chart.filepath);
    expect(image).toHaveAttribute('title', 'Results');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', chart.filepath);
  });

  it('updates a completed block when its image arrives or the message changes', () => {
    const message = <Markdown content={content} isLatestMessage={true} />;
    const { rerender } = render(withAttachments(message, []));
    expect(screen.getByText('Figure 1')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();

    rerender(withAttachments(message, [chart]));
    expect(screen.getByRole('img')).toHaveAttribute('src', chart.filepath);

    const other = attachment('other', 'chart 1.png', '/images/user-1/other.png');
    rerender(withAttachments(message, [other]));
    expect(screen.getByRole('img')).toHaveAttribute('src', other.filepath);
  });

  it('keeps the description for ambiguous, invalid and non-image references', () => {
    const markdown = [
      '![Ambiguous](sandbox:/mnt/data/plots/chart%201.png)',
      '![Outside](sandbox:/etc/photo.png)',
      '![Traversal](sandbox:/mnt/data/%2e%2e/photo.png)',
      '![Document](sandbox:/mnt/data/report.pdf)',
      '![Invalid](javascript:alert(1))',
    ].join('\n\n');
    const { container } = renderWithAttachments(<MarkdownLite content={markdown} />, [
      chart,
      attachment('second', 'other/chart 1.png', '/images/user-1/second.png'),
      attachment('photo', 'photo.png', '/images/user-1/photo.png'),
      attachment('doc', 'report.pdf', '/api/files/download/user-1/doc'),
    ]);
    expect(container.querySelector('img')).toBeNull();
    for (const label of ['Ambiguous', 'Outside', 'Traversal', 'Document', 'Invalid']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});

describe('sandbox markdown links', () => {
  it.each([
    [
      'Markdown',
      () => <Markdown content="[Download](sandbox:/mnt/data/deck.pptx)" isLatestMessage={false} />,
    ],
    ['MarkdownLite', () => <MarkdownLite content="[Download](sandbox:/mnt/data/deck.pptx)" />],
  ])('preserves and resolves sandbox links through %s', (_name, createComponent) => {
    renderWithAttachments(createComponent(), [
      attachment('file-1', 'deck.pptx', '/api/files/download/user-1/file-1'),
    ]);

    const link = screen.getByRole('link', { name: 'Download' });
    expect(link).toHaveAttribute('href', '/api/files/download/user-1/file-1');
    expect(link).toHaveAttribute('data-file-id', 'file-1');
    expect(link).toHaveAttribute('data-user', 'user-1');
    expect(link).toHaveAttribute('data-source', 'local');
  });

  it('resolves a nested sandbox path by a unique current-message basename', () => {
    const file = attachment('file-2', 'render.json', '/api/files/download/user-1/file-2');
    expect(
      resolveSandboxAttachment('sandbox:/mnt/data/marmottes_valais_preview_v2/render.json', [file]),
    ).toBe(file);
  });

  it('resolves URL-encoded sandbox filenames', () => {
    const file = attachment('file-2', 'deck final.pptx', '/api/files/download/user-1/file-2');
    expect(resolveSandboxAttachment('sandbox:/mnt/data/deck%20final.pptx', [file])).toBe(file);
  });

  it('prefers an exact nested path over another attachment with the same basename', () => {
    const exact = attachment('file-1', 'current/render.json', '/api/files/download/user-1/file-1');
    const other = attachment('file-2', 'previous/render.json', '/api/files/download/user-1/file-2');
    expect(resolveSandboxAttachment('sandbox:/mnt/data/current/render.json', [other, exact])).toBe(
      exact,
    );
  });

  it('leaves missing and ambiguous attachments disabled', () => {
    renderWithAttachments(
      <Markdown content="[Missing](sandbox:/mnt/data/missing.pdf)" isLatestMessage={false} />,
      [],
    );
    expect(screen.queryByRole('link', { name: 'Missing' })).not.toBeInTheDocument();
    expect(screen.getByText('Missing')).toHaveAttribute('aria-disabled', 'true');

    renderWithAttachments(
      <MarkdownLite content="[Report](sandbox:/mnt/data/current/render.json)" />,
      [
        attachment('file-1', 'first/render.json', '/api/files/download/user-1/file-1'),
        attachment('file-2', 'second/render.json', '/api/files/download/user-1/file-2'),
      ],
    );
    expect(screen.queryByRole('link', { name: 'Report' })).not.toBeInTheDocument();
    expect(screen.getByText('Report')).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps resolution scoped to attachments supplied by the current message', () => {
    const first = attachment('file-1', 'report.pdf', '/api/files/download/user-1/file-1');
    const second = attachment('file-2', 'report.pdf', '/api/files/download/user-1/file-2');

    expect(resolveSandboxAttachment('sandbox:/mnt/data/report.pdf', [first])).toBe(first);
    expect(resolveSandboxAttachment('sandbox:/mnt/data/report.pdf', [second])).toBe(second);
  });

  it('continues to reject unsupported and out-of-sandbox protocols', () => {
    expect(markdownUrlTransform('javascript:alert(1)', 'href')).toBe('');
    expect(markdownUrlTransform('sandbox:/mnt/data/deck.pptx', 'src', { tagName: 'img' })).toBe('');

    renderWithAttachments(
      <MarkdownLite content="[Outside](sandbox:/etc/passwd) [Traversal](sandbox:/mnt/data/../secret.txt)" />,
      [],
    );
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByText('Outside')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Traversal')).toHaveAttribute('aria-disabled', 'true');
  });
});
