/**
 * A Model Context Protocol server over standard input and output, written
 * against the specification with no SDK: https://modelcontextprotocol.io/specification
 *
 * It speaks both eras of the protocol on one process, as the specification's
 * versioning page allows a server to:
 *
 * - 2026-07-28: no handshake. Every request carries its protocol version and
 *   the client's capabilities in `params._meta`; `server/discover` says what
 *   the server is.
 * - 2025-11-25 and earlier: the client opens with `initialize`, the server
 *   answers with a version both speak, and requests carry nothing extra.
 *
 * Which one a client speaks is told by how it opens.
 */

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { format } from './print.js';
import { GUIDE, ToolError, toolSpecs, type Toolbox } from './tools.js';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [MODERN_VERSION, ...LEGACY_VERSIONS];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_VERSION = -32022;

type Id = string | number | null;

interface Request {
  jsonrpc?: unknown;
  id?: Id;
  method?: unknown;
  params?: Record<string, unknown>;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface ServerInfo {
  name: string;
  title: string;
  version: string;
}

export class McpServer {
  /** True once a client has opened with `initialize`: it speaks the older protocol. */
  private legacy = false;

  constructor(
    private readonly toolbox: Toolbox,
    private readonly info: ServerInfo,
  ) {}

  /**
   * Answer one line from the client. Returns the line to write back, or null
   * if the message wants no answer (a notification).
   */
  async handleLine(line: string): Promise<string | null> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify(this.failure(null, new RpcError(PARSE_ERROR, 'Parse error: not JSON')));
    }
    const answer = await this.handle(message);
    return answer === null ? null : JSON.stringify(answer);
  }

  /** Answer one message. Returns null for a notification. */
  async handle(message: unknown): Promise<object | null> {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return this.failure(
        null,
        new RpcError(INVALID_REQUEST, 'Invalid Request: a single JSON-RPC message is expected'),
      );
    }
    const request = message as Request;
    if (typeof request.method !== 'string') {
      // An answer to something we never asked: nothing to do.
      if ('result' in request || 'error' in request) return null;
      return this.failure(
        request.id ?? null,
        new RpcError(INVALID_REQUEST, 'Invalid Request: no method'),
      );
    }
    // A message without an id is a notification: it is never answered.
    if (request.id === undefined) return null;
    try {
      const result = await this.dispatch(request.method, request.params ?? {});
      return { jsonrpc: '2.0', id: request.id, result };
    } catch (error) {
      if (error instanceof RpcError) return this.failure(request.id, error);
      const text = error instanceof Error ? error.message : String(error);
      return this.failure(request.id, new RpcError(INTERNAL_ERROR, `Internal error: ${text}`));
    }
  }

  private failure(id: Id, error: RpcError): object {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      },
    };
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<object> {
    if (method === 'initialize') return this.initialize(params);
    if (this.legacy) {
      if (method === 'ping') return {};
      return this.serve(method, params, false);
    }

    // The newer protocol: the request says which version it speaks.
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const version = meta[META_VERSION];
    if (version === undefined) {
      throw new RpcError(
        INVALID_PARAMS,
        `Invalid params: the request carries no params._meta["${META_VERSION}"]. ` +
          `Send it with every request (protocol ${MODERN_VERSION}), or open with "initialize" ` +
          `(protocol ${LEGACY_VERSIONS[0]} and earlier).`,
        { supported: SUPPORTED_VERSIONS },
      );
    }
    if (version !== MODERN_VERSION) {
      throw new RpcError(UNSUPPORTED_VERSION, 'Unsupported protocol version', {
        supported: SUPPORTED_VERSIONS,
        requested: version,
      });
    }
    const result = await this.serve(method, params, true);
    return {
      resultType: 'complete',
      ...result,
      _meta: { [META_SERVER]: { name: this.info.name, version: this.info.version } },
    };
  }

  private initialize(params: Record<string, unknown>): object {
    this.legacy = true;
    const asked = params.protocolVersion;
    // The client's version if we speak it, and otherwise the newest of that era that we do.
    const version = (LEGACY_VERSIONS as readonly unknown[]).includes(asked)
      ? (asked as string)
      : LEGACY_VERSIONS[0];
    return {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: this.info,
      instructions: GUIDE,
    };
  }

  private async serve(
    method: string,
    params: Record<string, unknown>,
    modern: boolean,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case 'server/discover':
        return {
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: {} },
          instructions: GUIDE,
        };
      case 'tools/list':
        return {
          tools: toolSpecs.map((spec) => ({
            name: spec.name,
            title: spec.title,
            description: spec.description,
            inputSchema: spec.inputSchema,
            annotations: {
              title: spec.title,
              readOnlyHint: spec.readOnly,
              destructiveHint: false,
              openWorldHint: spec.openWorld,
            },
          })),
          // The list never changes while the server runs.
          ...(modern ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}),
        };
      case 'tools/call':
        return this.callTool(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private async callTool(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = params.name;
    if (typeof name !== 'string') {
      throw new RpcError(INVALID_PARAMS, 'Invalid params: tools/call needs the name of a tool');
    }
    if (!toolSpecs.some((spec) => spec.name === name)) {
      throw new RpcError(INVALID_PARAMS, `Unknown tool: ${name}`);
    }
    try {
      const result = await this.toolbox.call(name, params.arguments ?? {});
      return {
        content: [
          { type: 'text', text: format(result.value) },
          ...(result.pictures ?? []).map((picture) => ({
            type: 'image',
            data: picture.data.toString('base64'),
            mimeType: picture.mimeType,
          })),
        ],
        isError: false,
      };
    } catch (error) {
      // Arguments that do not fit and things that could not be done are for the model to read and act on.
      if (error instanceof ToolError) {
        return { content: [{ type: 'text', text: error.message }], isError: true };
      }
      throw error;
    }
  }
}

/**
 * Serve on a pair of streams until the input ends. One JSON message a line;
 * nothing but messages is ever written to the output.
 */
export function serveStdio(server: McpServer, input: Readable, output: Writable): Promise<void> {
  return new Promise((resolve) => {
    const lines = createInterface({ input, crlfDelay: Infinity });
    let running = 0;
    let ended = false;
    const finish = () => {
      if (ended && running === 0) resolve();
    };
    lines.on('line', (line) => {
      if (!line.trim()) return;
      running++;
      // Requests are answered as they finish: a long one does not hold up the next.
      server
        .handleLine(line)
        .then((answer) => {
          if (answer !== null) output.write(answer + '\n');
        })
        .finally(() => {
          running--;
          finish();
        });
    });
    lines.on('close', () => {
      ended = true;
      finish();
    });
  });
}
