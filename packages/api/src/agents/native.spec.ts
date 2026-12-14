import { Types } from 'mongoose';
import { Readable } from 'node:stream';
import { CustomOpenAIClient } from '@librechat/agents/llm/openai';
import type { IMongoFile } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import { IMPORT_COMMONS_IMAGE_TOOL_NAME, SEARCH_COMMONS_IMAGES_TOOL_NAME } from './commons';
import { createOpenAIResources } from './native';

function fixture() {
  const id = new Types.ObjectId();
  const skill = {
    _id: id,
    name: 'office',
    body: 'Use Office resources.',
    fileCount: 1,
    version: 1,
  };
  let uploads = 0;
  const fetch = jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      uploads++;
      return new Response(
        JSON.stringify({
          id: `cfile_${uploads}`,
          object: 'container.file',
          bytes: 100,
          container_id: 'cntr_current',
          created_at: 1,
          source: 'user',
          path: `/mnt/data/provider-prefix-resource-${uploads}.zip`,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ data: [], object: 'list', has_more: false }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  const client = new CustomOpenAIClient({ apiKey: 'test-key', fetch, maxRetries: 0 });
  const ensure = jest.fn(async () => 'cntr_current');
  const req = {
    user: { id: new Types.ObjectId().toString(), tenantId: 'tenant-1' },
  } as ServerRequest;
  const getSkillByName = jest.fn(async (_name: string, ids: Types.ObjectId[]) =>
    ids.some((candidate) => candidate.equals(id)) ? skill : null,
  );
  const listSkillFiles = jest.fn(async () => [
    {
      relativePath: 'scripts/example.py',
      filename: 'example.py',
      filepath: '/stored/example.py',
      source: 'local',
      bytes: 12,
    },
  ]);
  const getFiles = jest.fn(async (): Promise<IMongoFile[]> => []);
  const getDownloadStream = jest.fn(async (_req: ServerRequest, _path: string) =>
    Readable.from('print(42)\n'),
  );
  const resources = createOpenAIResources({
    req,
    getSkillByName,
    listSkillFiles,
    getFiles,
    getStrategyFunctions: () => ({ getDownloadStream }),
  });
  const preparation = {
    container: { ensure, client: () => client },
    agent: {
      id: 'primary',
      accessibleSkillIds: [id],
      tools: [{ type: 'code_interpreter', container: { type: 'auto' } }],
    },
    conversationId: 'conversation-1',
    history: [],
    payload: [],
    signal: new AbortController().signal,
  };
  return {
    resources,
    req,
    getDownloadStream,
    prepareWorkspace: (agentId = 'primary', file_ids: string[] = []) =>
      resources.loadTools(['prepare_workspace'], agentId)[0].invoke({ file_ids }),
    preparation,
    skill,
    ensure,
    getSkillByName,
    listSkillFiles,
    getFiles,
    fetch,
  };
}

describe('native OpenAI resource wiring', () => {
  it('stages the exact manually selected skill only after a workspace request', async () => {
    const f = fixture();
    await f.resources.prepare({
      ...f.preparation,
      agent: { ...f.preparation.agent, manualSkillPrimes: [f.skill] },
    });
    expect(f.ensure).not.toHaveBeenCalled();
    expect(f.listSkillFiles).not.toHaveBeenCalled();
    const instructions = await f.prepareWorkspace();
    expect(f.getSkillByName).toHaveBeenCalledWith('office', [f.skill._id]);
    expect(instructions).toContain('/mnt/data/provider-prefix-resource-1.zip');
    expect(instructions).not.toContain('print(42)');
    expect(f.listSkillFiles).toHaveBeenCalledWith(f.skill._id);
    expect(f.ensure).toHaveBeenCalledTimes(1);
  });

  it('restages a historical skill in the current container', async () => {
    const f = fixture();
    await f.resources.prepare({
      ...f.preparation,
      payload: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              tool_call: {
                name: 'skill',
                args: { skillName: 'office' },
              },
            },
          ],
        },
      ],
    });
    expect(f.ensure).not.toHaveBeenCalled();
    const instructions = await f.prepareWorkspace();
    expect(instructions).toContain('/mnt/data/provider-prefix-resource-1.zip');
    expect(f.getSkillByName).toHaveBeenCalledWith('office', [f.skill._id]);
    expect(f.ensure).toHaveBeenCalledTimes(1);
  });

  it('does not transfer stale history outside the current agent skill scope', async () => {
    const f = fixture();
    const instructions = await f.resources.prepare({
      ...f.preparation,
      agent: { ...f.preparation.agent, accessibleSkillIds: [] },
      payload: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              tool_call: {
                name: 'skill',
                args: { skillName: 'office' },
              },
            },
          ],
        },
      ],
    });
    expect(instructions).toContain('prepare_workspace');
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.listSkillFiles).not.toHaveBeenCalled();
    expect(f.ensure).not.toHaveBeenCalled();
  });

  it('does not acquire a workspace for an instruction-only selected skill', async () => {
    const f = fixture();
    f.listSkillFiles.mockResolvedValueOnce([]);

    const instructions = await f.resources.prepare({
      ...f.preparation,
      agent: { ...f.preparation.agent, manualSkillPrimes: [f.skill] },
    });

    expect(instructions).toContain('prepare_workspace');
    expect(f.listSkillFiles).not.toHaveBeenCalled();
    expect(f.ensure).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('supports autonomous loading but never shares the primary workspace with another agent', async () => {
    const f = fixture();
    await expect(f.resources.prepare(f.preparation)).resolves.toContain('prepare_workspace');
    expect(f.ensure).not.toHaveBeenCalled();
    expect(await f.resources.primeSkill(f.skill, 'secondary')).toBeUndefined();
    expect(await f.resources.primeSkill(f.skill)).toBeUndefined();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await f.resources.primeSkill(f.skill, 'primary')).toContain('prepare_workspace');
    expect(f.ensure).not.toHaveBeenCalled();
    expect(await f.prepareWorkspace()).toContain('/mnt/data/');
    expect(f.ensure).toHaveBeenCalledTimes(1);
    await expect(
      f.resources.primeSkill({ ...f.skill, _id: new Types.ObjectId() }, 'primary'),
    ).rejects.toThrow('not accessible');
  });

  it('keeps concurrently prepared agents in separate containers with separate access scopes', async () => {
    const f = fixture();
    const ensureSecondary = jest.fn(async () => 'cntr_secondary');
    const ensureRestricted = jest.fn(async () => 'cntr_restricted');
    await Promise.all([
      f.resources.prepare({ ...f.preparation, agent: { ...f.preparation.agent } }),
      f.resources.prepare({
        ...f.preparation,
        agent: { ...f.preparation.agent, id: 'secondary' },
        container: { ...f.preparation.container, ensure: ensureSecondary },
      }),
      f.resources.prepare({
        ...f.preparation,
        agent: { ...f.preparation.agent, id: 'restricted', accessibleSkillIds: [] },
        container: { ...f.preparation.container, ensure: ensureRestricted },
      }),
    ]);
    expect(f.ensure).not.toHaveBeenCalled();
    expect(ensureSecondary).not.toHaveBeenCalled();
    expect(ensureRestricted).not.toHaveBeenCalled();
    await f.resources.primeSkill(f.skill, 'primary');
    await f.resources.primeSkill(f.skill, 'secondary');
    await expect(f.prepareWorkspace()).resolves.toContain('/mnt/data/');
    await expect(f.prepareWorkspace('secondary')).resolves.toContain('/mnt/data/');
    await expect(f.resources.primeSkill(f.skill, 'restricted')).rejects.toThrow('not accessible');
    expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(ensureSecondary).toHaveBeenCalledTimes(1);
    expect(ensureRestricted).not.toHaveBeenCalled();
    const uploadedUrls = f.fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([url]) => String(url));
    expect(uploadedUrls).toEqual([
      expect.stringContaining('/containers/cntr_current/files'),
      expect.stringContaining('/containers/cntr_secondary/files'),
    ]);
  });

  it('preserves the unavailable state for unmanaged native containers', async () => {
    const f = fixture();
    const agent = {
      ...f.preparation.agent,
      tools: [{ type: 'code_interpreter', container: 'cntr_external' }],
      toolDefinitions: [],
      toolRegistry: new Map(),
      activeSkillNames: new Set(['images-commons']),
    };
    const instructions = await f.resources.prepare({
      ...f.preparation,
      container: { ensure: jest.fn(async () => undefined), client: () => undefined },
      agent,
    });
    expect(instructions).toContain('unmanaged');
    await expect(f.resources.primeSkill(f.skill, 'primary')).rejects.toThrow('unavailable');
    expect(agent.toolDefinitions).toEqual([]);
    expect(f.resources.loadTools([SEARCH_COMMONS_IMAGES_TOOL_NAME], 'primary')).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.getFiles).not.toHaveBeenCalled();
  });

  it('shares the first acquired workspace across concurrent skill demand', async () => {
    const f = fixture();
    await f.resources.prepare(f.preparation);

    await f.prepareWorkspace();
    const results = await Promise.all([
      f.resources.primeSkill(f.skill, 'primary'),
      f.resources.primeSkill(f.skill, 'primary'),
    ]);

    expect(results).toEqual([
      expect.stringContaining('/mnt/data/'),
      expect.stringContaining('/mnt/data/'),
    ]);
    expect(f.ensure).toHaveBeenCalledTimes(1);
    const uploadedUrls = f.fetch.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([url]) => String(url));
    expect(uploadedUrls.length).toBeGreaterThan(0);
    for (const url of uploadedUrls) {
      expect(url).toContain('/containers/cntr_current/files');
    }
  });

  it('preserves the unavailable manifest for a persisted reference with no record', async () => {
    const f = fixture();
    const history = [
      {
        messageId: 'reply-1',
        parentMessageId: null,
        conversationId: f.preparation.conversationId,
        isCreatedByUser: false,
        text: 'Missing file.',
        files: [{ file_id: 'missing-file' }],
      },
    ] as never;

    const instructions = await f.resources.prepare({ ...f.preparation, history });

    expect(f.getFiles).toHaveBeenCalledTimes(1);
    expect(instructions).toContain('record-missing');
    await expect(f.prepareWorkspace('primary', ['missing-file'])).resolves.toContain('unavailable');
    expect(f.ensure).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('loads selected originals on demand, including later and concurrent requests', async () => {
    const f = fixture();
    const files = ['report.pdf', 'data.csv', 'draft.docx', 'foreign.xlsx'].map(
      (filename) =>
        ({
          file_id: filename,
          filename,
          source: 'local',
          filepath: '/storage/' + filename,
          bytes: 10,
          user: new Types.ObjectId(f.req.user?.id),
          tenantId: filename === 'foreign.xlsx' ? 'another' : 'tenant-1',
          type: 'application/octet-stream',
        }) as IMongoFile,
    );
    f.getFiles.mockResolvedValue(files);
    const history = [
      {
        messageId: 'user-1',
        parentMessageId: null,
        conversationId: f.preparation.conversationId,
        isCreatedByUser: true,
        text: 'Summarize this report',
        files: files.map(({ file_id }) => ({ file_id })),
      },
    ] as TMessage[];
    const inventory = await f.resources.prepare({ ...f.preparation, history });
    expect(inventory).toContain('report.pdf');
    expect(inventory).not.toContain('foreign.xlsx');
    expect(inventory).not.toContain('/storage/');
    expect(f.getDownloadStream).not.toHaveBeenCalled();
    await expect(f.prepareWorkspace('primary', ['foreign.xlsx'])).resolves.toContain('unavailable');
    expect(f.ensure).not.toHaveBeenCalled();

    const repeated = await Promise.all([
      f.prepareWorkspace('primary', ['report.pdf']),
      f.prepareWorkspace('primary', ['report.pdf']),
    ]);
    expect(repeated).toEqual([
      expect.stringContaining('/mnt/data/'),
      expect.stringContaining('/mnt/data/'),
    ]);
    await f.prepareWorkspace('primary', ['data.csv']);
    expect(f.getDownloadStream.mock.calls.map(([, path]) => path)).toEqual([
      '/storage/report.pdf',
      '/storage/data.csv',
    ]);
    expect(f.ensure).toHaveBeenCalledTimes(1);
    expect(f.preparation.agent.tools).toHaveLength(1);
    f.getFiles.mockResolvedValue([]);
    await expect(f.prepareWorkspace('primary', ['draft.docx'])).resolves.toContain('unavailable');
    expect(f.getDownloadStream).toHaveBeenCalledTimes(2);
  });

  it('performs no storage or provider work when native Code Interpreter is disabled', async () => {
    const f = fixture();
    const instructions = await f.resources.prepare({
      ...f.preparation,
      container: { ensure: jest.fn(async () => undefined), client: () => undefined },
      agent: { ...f.preparation.agent, tools: [], manualSkillPrimes: [f.skill] },
    });
    expect(instructions).toBe('');
    expect(await f.resources.primeSkill(f.skill, 'primary')).toBeUndefined();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.getFiles).not.toHaveBeenCalled();
  });

  it('exposes Commons callbacks only in the prepared agent workspace', async () => {
    const f = fixture();
    const agent = {
      ...f.preparation.agent,
      tools: [{ type: 'code_interpreter', container: 'cntr_current' }],
      toolDefinitions: [],
      toolRegistry: new Map(),
      activeSkillNames: new Set(['images-commons']),
    };
    await f.resources.prepare({
      ...f.preparation,
      agent,
    });

    expect(f.ensure).not.toHaveBeenCalled();

    expect(agent.toolDefinitions.map(({ name }) => name)).toEqual([
      SEARCH_COMMONS_IMAGES_TOOL_NAME,
      IMPORT_COMMONS_IMAGE_TOOL_NAME,
      'prepare_workspace',
    ]);
    expect([...agent.toolRegistry.keys()]).toEqual([
      SEARCH_COMMONS_IMAGES_TOOL_NAME,
      IMPORT_COMMONS_IMAGE_TOOL_NAME,
      'prepare_workspace',
    ]);
    expect(
      f.resources.loadTools(
        [SEARCH_COMMONS_IMAGES_TOOL_NAME, IMPORT_COMMONS_IMAGE_TOOL_NAME],
        'primary',
      ),
    ).toHaveLength(2);
    expect(f.resources.loadTools([SEARCH_COMMONS_IMAGES_TOOL_NAME], 'secondary')).toEqual([]);
    expect(f.resources.loadTools([SEARCH_COMMONS_IMAGES_TOOL_NAME])).toEqual([]);
    expect(f.ensure).not.toHaveBeenCalled();
  });
});
