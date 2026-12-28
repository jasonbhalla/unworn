/** A running server of the compatibility pages. */
export interface CompatServer {
  /** The address of the index page, ending in a slash. */
  url: string;
  /** Every path that has been asked for, in order. */
  requests: string[];
  close(): Promise<void>;
}

/** Start the server. Port 0 takes any free port. */
export function startServer(options?: { port?: number; host?: string }): Promise<CompatServer>;
