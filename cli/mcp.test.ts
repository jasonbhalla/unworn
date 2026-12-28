import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LEGACY_VERSIONS,
  McpServer,
  MODERN_VERSION,
  serveStdio,
  SUPPORTED_VERSIONS,
} from './mcp.js';
import { Toolbox, toolSpecs, type PageLike } from './tools.js';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** A page that records what it is asked and answers at once. */
function fakePage(calls: unknown[][]): PageLike {
  let errors: string[] = [];
  return {
    async command(name, params) {
      calls.push(['command', name, params]);
      if (name === 'look') errors = ['TypeError: boom'];
      return { did: name, ...params };
    },
    async enterXR(options) {
      calls.push(['enterXR', options]);
      return { mode: 'immersive-vr', clicked: 'ENTER VR' };
    },
    async exitXR() {
      calls.push(['exitXR']);
    },
    async presenting() {
      return false;
    },
    async screenshot(request) {
      calls.push(['screenshot', request]);
      return { data: PNG, mimeType: 'image/png' };
    },
    async startRecording(request) {
      calls.push(['startRecording', request]);
      return { width: 640, height: 700, fps: request?.fps ?? 30, codec: 'vp9' };
    },
    async stopRecording(options) {
      calls.push(['stopRecording', options]);
      return {
        ...(options?.animation
          ? {
              animation: {
                data: Buffer.from('an animation'),
                mimeType: 'image/webp' as const,
                width: 320,
                height: 350,
                frames: 16,
                fps: 15,
              },
            }
          : {}),
        video: Buffer.from('a video'),
        mimeType: 'video/webm',
        codec: 'vp9',
        view: 'wearer',
        width: 640,
        height: 700,
        frames: 31,
        seconds: 1.033,
        strip: PNG,
        stripTimes: [0, 0.5, 1],
      };
    },
    async evaluate(expression) {
      calls.push(['evaluate', expression]);
      if (expression === 'throw') throw new Error('ReferenceError: nope is not defined');
      return 42;
    },
    logs: () => [{ index: 1, kind: 'log', text: 'hello' }],
    newErrors() {
      const fresh = errors;
      errors = [];
      return fresh;
    },
    async url() {
      return 'http://localhost:5173/';
    },
    async close() {
      calls.push(['close']);
    },
  };
}

function server() {
  const calls: unknown[][] = [];
  const opened: unknown[] = [];
  const toolbox = new Toolbox({
    async open(options) {
      opened.push(options);
      if (options.url === 'http://localhost:1/') {
        throw new Error('Could not open http://localhost:1/: net::ERR_CONNECTION_REFUSED.');
      }
      return fakePage(calls);
    },
  });
  const mcp = new McpServer(toolbox, { name: 'unworn', title: 'Unworn', version: '1.2.3' });
  return { mcp, calls, opened, toolbox };
}

const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
};
let nextId = 1;
const modern = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: nextId++,
  method,
  params: { ...params, _meta: META },
});
const legacy = (method: string, params?: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: nextId++,
  method,
  ...(params ? { params } : {}),
});
const call = (name: string, args: Record<string, unknown> = {}) => ({ name, arguments: args });

describe('the MCP server, protocol 2026-07-28 (no handshake)', () => {
  it('describes itself to server/discover', async () => {
    const { mcp } = server();
    const answer: any = await mcp.handle(modern('server/discover'));
    expect(answer.result.resultType).toBe('complete');
    expect(answer.result.supportedVersions).toEqual(SUPPORTED_VERSIONS);
    expect(answer.result.capabilities).toEqual({ tools: {} });
    expect(answer.result.instructions).toContain('open');
    expect(answer.result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
      name: 'unworn',
      version: '1.2.3',
    });
  });

  it('lists the tools with schemas a client can use as they are', async () => {
    const { mcp } = server();
    const answer: any = await mcp.handle(modern('tools/list'));
    const tools = answer.result.tools as any[];
    expect(tools.map((t) => t.name)).toEqual(toolSpecs.map((t) => t.name));
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['open', 'enter_xr', 'look', 'walk', 'click', 'screenshot', 'status']),
    );
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
    }
    expect(tools.find((t) => t.name === 'status').annotations.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'open').annotations.openWorldHint).toBe(true);
    expect(tools.find((t) => t.name === 'look').inputSchema.properties.page).toBeDefined();
  });

  it('opens a page and runs tools against it', async () => {
    const { mcp, calls, opened } = server();
    const open: any = await mcp.handle(
      modern('tools/call', call('open', { url: 'http://localhost:5173/', device: 'glasses' })),
    );
    expect(open.result.isError).toBe(false);
    expect(JSON.parse(open.result.content[0].text)).toMatchObject({
      page: 'page-1',
      url: 'http://localhost:5173/',
    });
    expect(opened[0]).toMatchObject({
      url: 'http://localhost:5173/',
      device: 'glasses',
      headless: true,
    });

    const look: any = await mcp.handle(modern('tools/call', call('look', { yaw: 30 })));
    expect(calls.at(-1)).toEqual(['command', 'look', { yaw: 30 }]);
    // What the page reported while the tool ran comes back with its result.
    expect(JSON.parse(look.result.content[0].text)).toEqual({
      did: 'look',
      yaw: 30,
      pageErrors: ['TypeError: boom'],
    });

    const shot: any = await mcp.handle(
      modern('tools/call', call('screenshot', { view: 'outside' })),
    );
    expect(shot.result.content[1]).toEqual({
      type: 'image',
      data: PNG.toString('base64'),
      mimeType: 'image/png',
    });
  });

  it('records a run: the film strip comes back as a picture, the video goes to a file', async () => {
    const { mcp, calls } = server();
    await mcp.handle(modern('tools/call', call('open', { url: 'http://localhost:5173/' })));
    const started: any = await mcp.handle(modern('tools/call', call('record_start', { fps: 15 })));
    expect(JSON.parse(started.result.content[0].text)).toMatchObject({ recording: true, fps: 15 });
    expect(calls.at(-1)).toEqual(['startRecording', { fps: 15 }]);

    // With nowhere to put it, the video is not kept, and the answer says how to keep it.
    const unsaved: any = await mcp.handle(modern('tools/call', call('record_stop')));
    expect(unsaved.result.isError).toBe(false);
    const told = JSON.parse(unsaved.result.content[0].text);
    expect(told).toMatchObject({ frames: 31, seconds: 1.033, stripTimes: [0, 0.5, 1] });
    expect(told.note).toContain('give "out"');
    expect(told.file).toBeUndefined();
    expect(unsaved.result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });

    const folder = mkdtempSync(join(tmpdir(), 'unworn-mcp-test-'));
    try {
      const out = join(folder, 'runs', 'first.webm');
      const saved: any = await mcp.handle(
        modern('tools/call', call('record_stop', { out, stripFrames: 3 })),
      );
      expect(calls.at(-1)).toEqual(['stopRecording', { stripFrames: 3 }]);
      const result = JSON.parse(saved.result.content[0].text);
      expect(result.file).toBe(out);
      expect(result.strip).toBe(join(folder, 'runs', 'first.png'));
      expect(result.note).toBeUndefined();
      expect(readFileSync(out, 'utf8')).toBe('a video');
      expect(readFileSync(result.strip)).toEqual(PNG);

      // A path that ends in .webp asks for an animated picture, and that is what is saved.
      const moving = join(folder, 'runs', 'first.webp');
      const animated: any = await mcp.handle(
        modern('tools/call', call('record_stop', { out: moving, animationWidth: 320 })),
      );
      expect(calls.at(-1)).toEqual(['stopRecording', { animation: { width: 320 } }]);
      expect(JSON.parse(animated.result.content[0].text)).toMatchObject({
        mimeType: 'image/webp',
        width: 320,
        frames: 16,
        framesPerSecond: 15,
        file: moving,
        strip: join(folder, 'runs', 'first.png'),
      });
      expect(readFileSync(moving, 'utf8')).toBe('an animation');

      // Any other ending is refused before anything is stopped.
      const before = calls.length;
      const refused: any = await mcp.handle(
        modern('tools/call', call('record_stop', { out: join(folder, 'first.gif') })),
      );
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0].text).toContain('.webm (a video) or .webp');
      expect(calls).toHaveLength(before);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('keeps pages apart by their ids', async () => {
    const { mcp, calls } = server();
    await mcp.handle(modern('tools/call', call('open', { url: 'http://localhost:5173/' })));
    await mcp.handle(modern('tools/call', call('open', { url: 'http://localhost:5173/' })));
    const closed: any = await mcp.handle(modern('tools/call', call('close', { page: 'page-1' })));
    expect(JSON.parse(closed.result.content[0].text)).toEqual({
      closed: 'page-1',
      openPages: ['page-2'],
    });
    expect(calls.at(-1)).toEqual(['close']);
    const missing: any = await mcp.handle(modern('tools/call', call('status', { page: 'page-1' })));
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toContain('The open pages are: page-2.');
  });

  it('reports what a tool could not do as a result the model can read', async () => {
    const { mcp } = server();
    const none: any = await mcp.handle(modern('tools/call', call('look', { yaw: 30 })));
    expect(none.result.isError).toBe(true);
    expect(none.result.content[0].text).toContain('No page is open');

    const refused: any = await mcp.handle(
      modern('tools/call', call('open', { url: 'http://localhost:1/' })),
    );
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('ERR_CONNECTION_REFUSED');

    await mcp.handle(modern('tools/call', call('open', { url: 'http://localhost:5173/' })));
    const wrong: any = await mcp.handle(modern('tools/call', call('look', { yaw: 'left' })));
    expect(wrong.result.isError).toBe(true);
    expect(wrong.result.content[0].text).toBe('look: yaw must be a number, but is a string.');

    const thrown: any = await mcp.handle(
      modern('tools/call', call('evaluate', { expression: 'throw' })),
    );
    expect(thrown.result.isError).toBe(true);
    expect(thrown.result.content[0].text).toContain('nope is not defined');
  });

  it('answers protocol mistakes with the codes the specification gives', async () => {
    const { mcp } = server();
    const unknownTool: any = await mcp.handle(modern('tools/call', call('fly')));
    expect(unknownTool.error.code).toBe(-32602);

    const unknownMethod: any = await mcp.handle(modern('resources/list'));
    expect(unknownMethod.error.code).toBe(-32601);

    const noVersion: any = await mcp.handle(legacy('tools/list'));
    expect(noVersion.error.code).toBe(-32602);

    const badVersion: any = await mcp.handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/list',
      params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
    });
    expect(badVersion.error).toEqual({
      code: -32022,
      message: 'Unsupported protocol version',
      data: { supported: SUPPORTED_VERSIONS, requested: '1900-01-01' },
    });

    expect(JSON.parse((await mcp.handleLine('{not json'))!).error.code).toBe(-32700);
    expect(((await mcp.handle([1, 2])) as any).error.code).toBe(-32600);
    expect(((await mcp.handle({ jsonrpc: '2.0', id: 1 })) as any).error.code).toBe(-32600);
  });

  it('never answers a notification', async () => {
    const { mcp } = server();
    expect(
      await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }),
    ).toBeNull();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'no/such/thing' })).toBeNull();
  });
});

describe('the MCP server, protocol 2025-11-25 and earlier (initialize)', () => {
  it('agrees on the version the client asks for when it speaks it', async () => {
    for (const version of LEGACY_VERSIONS) {
      const { mcp } = server();
      const answer: any = await mcp.handle(
        legacy('initialize', {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        }),
      );
      expect(answer.result.protocolVersion).toBe(version);
      expect(answer.result.capabilities).toEqual({ tools: {} });
      expect(answer.result.serverInfo).toEqual({
        name: 'unworn',
        title: 'Unworn',
        version: '1.2.3',
      });
      expect(answer.result.instructions).toContain('open');
    }
  });

  it('offers its newest version of that era to a client that asks for another', async () => {
    const { mcp } = server();
    const answer: any = await mcp.handle(
      legacy('initialize', { protocolVersion: '2030-01-01', capabilities: {} }),
    );
    expect(answer.result.protocolVersion).toBe(LEGACY_VERSIONS[0]);
  });

  it('then serves requests that carry nothing extra', async () => {
    const { mcp, calls } = server();
    await mcp.handle(legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {} }));
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(((await mcp.handle(legacy('ping'))) as any).result).toEqual({});

    const list: any = await mcp.handle(legacy('tools/list'));
    expect(list.result.tools).toHaveLength(toolSpecs.length);
    // Nothing of the newer protocol in an answer to an older client.
    expect(list.result.resultType).toBeUndefined();
    expect(list.result._meta).toBeUndefined();

    await mcp.handle(
      legacy('tools/call', call('open', { url: 'http://localhost:5173/', enter: true })),
    );
    expect(calls.at(-1)).toEqual(['enterXR', undefined]);
    const status: any = await mcp.handle(legacy('tools/call', call('status')));
    expect(status.result.isError).toBe(false);
    expect(JSON.parse(status.result.content[0].text)).toEqual({ did: 'status' });
  });
});

describe('serveStdio', () => {
  it('reads a message a line and writes an answer a line, until the input ends', async () => {
    const { mcp } = server();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const done = serveStdio(mcp, input, output);
    input.write(JSON.stringify(modern('server/discover')) + '\n');
    input.write('\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }) + '\n');
    input.write(JSON.stringify(modern('tools/list')) + '\n');
    input.end();
    await done;
    const lines = chunks.join('').trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
  });
});
