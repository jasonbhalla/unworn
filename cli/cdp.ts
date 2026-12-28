/**
 * A client for the Chrome DevTools Protocol over the browser's debugging pipe.
 *
 * Chrome started with `--remote-debugging-pipe` reads commands on file
 * descriptor 3 and writes answers and events on file descriptor 4, each a JSON
 * message ended by a zero byte. Nothing listens on a network port, so no other
 * program on the machine can take hold of the browser.
 *
 * https://chromedevtools.github.io/devtools-protocol/
 */

import type { Readable, Writable } from 'node:stream';

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

export class CdpError extends Error {
  override name = 'CdpError';
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private chunks: Buffer[] = [];
  private closedWith: Error | null = null;

  /** `toBrowser` is the browser's file descriptor 3, `fromBrowser` its file descriptor 4. */
  constructor(
    private readonly toBrowser: Writable,
    fromBrowser: Readable,
  ) {
    fromBrowser.on('data', (chunk: Buffer) => this.receive(chunk));
    fromBrowser.on('close', () => this.fail(new CdpError('The browser closed.')));
    fromBrowser.on('error', (error) => this.fail(error));
    toBrowser.on('error', (error) => this.fail(error));
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  /** Send a command and wait for its answer. `sessionId` addresses one page. */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    const message = JSON.stringify(
      sessionId ? { id, method, params, sessionId } : { id, method, params },
    );
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      this.toBrowser.write(message + '\0');
    });
  }

  /** Be told of every event. Returns a function that stops it. */
  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Wait for an event that `test` accepts, or reject after `timeoutMs`. */
  waitFor(test: (event: CdpEvent) => boolean, timeoutMs: number, what: string): Promise<CdpEvent> {
    return new Promise((resolve, reject) => {
      const stop = this.on((event) => {
        if (!test(event)) return;
        clearTimeout(timer);
        stop();
        resolve(event);
      });
      const timer = setTimeout(() => {
        stop();
        reject(new CdpError(`Timed out after ${timeoutMs / 1000} s waiting for ${what}.`));
      }, timeoutMs);
    });
  }

  /** Stop: every command still waiting is rejected. */
  close(): void {
    this.fail(new CdpError('The connection to the browser was closed.'));
  }

  private receive(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end === -1) break;
      this.chunks.push(chunk.subarray(start, end));
      const text = Buffer.concat(this.chunks).toString('utf8');
      this.chunks = [];
      start = end + 1;
      this.dispatch(text);
    }
    if (start < chunk.length) this.chunks.push(chunk.subarray(start));
  }

  private dispatch(text: string): void {
    let message: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
      result?: unknown;
      error?: { message?: string; data?: string };
    };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) {
        const detail = message.error.data ? ` (${message.error.data})` : '';
        waiting.reject(
          new CdpError(`${waiting.method}: ${message.error.message ?? 'failed'}${detail}`),
        );
      } else {
        waiting.resolve(message.result);
      }
    } else if (message.method) {
      const event: CdpEvent = {
        method: message.method,
        params: message.params ?? {},
        sessionId: message.sessionId,
      };
      for (const listener of [...this.listeners]) listener(event);
    }
  }

  private fail(error: Error): void {
    if (this.closedWith) return;
    this.closedWith = error;
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
    this.listeners.clear();
  }
}
