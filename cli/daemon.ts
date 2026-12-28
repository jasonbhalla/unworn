/**
 * Keeping a page open between commands.
 *
 * `unworn open …` starts a small background process that holds the browser;
 * each later command (`unworn look …`, `unworn screenshot …`) hands it one
 * request over a local socket and prints the answer. `unworn close` ends it,
 * and it ends by itself after half an hour with nothing to do.
 *
 * The socket is a file in a folder only this user can enter (on Windows, a
 * named pipe with the user's name in it); nothing listens on the network.
 */

import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { ToolError, type Toolbox, type ToolResult } from './tools.js';

const IDLE_MS = 30 * 60_000;

/** Where the background process of a session listens, and where it logs. */
export function sessionPaths(session: string): { socket: string; log: string | null } {
  const safe = session.replace(/[^A-Za-z0-9_.-]/g, '_') || 'default';
  let user = 'user';
  try {
    user = userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_');
  } catch {
    // No such user record (some containers): the name only keeps users apart.
  }
  if (process.platform === 'win32')
    return { socket: `\\\\.\\pipe\\unworn-${user}-${safe}`, log: null };
  const folder = join(tmpdir(), `unworn-${user}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The temporary folder may be shared: use ours only if it really is ours.
  const made = lstatSync(folder);
  if (!made.isDirectory() || (process.getuid && made.uid !== process.getuid()))
    throw new Error(`${folder} exists and does not belong to this user. Remove it and try again.`);
  chmodSync(folder, 0o700);
  const socket = join(folder, `${safe}.sock`);
  // The system's limit on the length of a socket's path (104 bytes on macOS, 108 on Linux).
  if (Buffer.byteLength(socket) > 100)
    throw new Error(`The session name "${session}" is too long. Use a shorter one.`);
  return { socket, log: join(folder, `${safe}.log`) };
}

export interface WireRequest {
  tool: string;
  args: unknown;
}

export type WireAnswer =
  | { ok: true; value: unknown; pictures: { mimeType: string; data: string }[] }
  | { ok: false; error: string; usage: boolean };

function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end !== -1) resolve(text.slice(0, end));
    });
    socket.on('error', reject);
    socket.on('end', () => reject(new Error('The connection closed before an answer came.')));
  });
}

/** Run as the background process: answer requests until the last page is closed. */
export function runDaemon(toolbox: Toolbox, session: string): Promise<void> {
  const { socket: path } = sessionPaths(session);
  return new Promise((resolve, reject) => {
    let idle: NodeJS.Timeout;
    let busy = 0;
    const stop = async () => {
      clearTimeout(idle);
      server.close();
      await toolbox.closeAll();
      if (process.platform !== 'win32') rmSync(path, { force: true });
      resolve();
    };
    const rest = () => {
      clearTimeout(idle);
      idle = setTimeout(() => void stop(), IDLE_MS);
    };

    const server = createServer((socket) => {
      busy++;
      clearTimeout(idle);
      void (async () => {
        let answer: WireAnswer;
        let request: WireRequest | null = null;
        try {
          request = JSON.parse(await readLine(socket)) as WireRequest;
          const result: ToolResult = await toolbox.call(request.tool, request.args);
          answer = {
            ok: true,
            value: result.value,
            pictures: (result.pictures ?? []).map((p) => ({
              mimeType: p.mimeType,
              data: p.data.toString('base64'),
            })),
          };
        } catch (error) {
          answer = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            usage: error instanceof ToolError,
          };
        }
        socket.end(JSON.stringify(answer) + '\n');
        busy--;
        // With the last page closed there is nothing left to keep.
        if (busy === 0 && toolbox.openPages === 0 && request?.tool === 'close') void stop();
        else if (busy === 0) rest();
      })();
    });
    server.on('error', reject);
    if (process.platform !== 'win32') rmSync(path, { force: true });
    server.listen(path, () => rest());
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void stop());
  });
}

function request(path: string, message: WireRequest): Promise<WireAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.write(JSON.stringify(message) + '\n');
      readLine(socket).then((line) => {
        socket.destroy();
        resolve(JSON.parse(line) as WireAnswer);
      }, reject);
    });
    socket.once('error', reject);
  });
}

/** True if a background process is listening for this session. */
export function isRunning(session: string): Promise<boolean> {
  const { socket: path } = sessionPaths(session);
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Hand a request to the session's background process. With `start`, one is
 * started first if none is running; `command` is how to start this program
 * again (`[node, script]`).
 */
export async function ask(
  session: string,
  message: WireRequest,
  start: { command: string[] } | null,
): Promise<WireAnswer> {
  const { socket: path, log } = sessionPaths(session);
  if (!(await isRunning(session))) {
    if (!start) {
      return {
        ok: false,
        usage: true,
        error: 'No page is open. Open one first: unworn open <address of the page>',
      };
    }
    const [program, ...words] = start.command;
    const out = log ? openSync(log, 'a') : 'ignore';
    const child = spawn(program, [...words, 'daemon', '--session', session], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
    child.unref();
    const deadline = Date.now() + 15_000;
    while (!(await isRunning(session))) {
      if (Date.now() > deadline) {
        throw new Error(
          'The background process that keeps the browser did not start.' +
            (log ? ` Its log is ${log}.` : ''),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return request(path, message);
}
