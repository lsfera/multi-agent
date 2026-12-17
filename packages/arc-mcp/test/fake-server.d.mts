export declare const INPUT_SCHEMA: Record<string, unknown>
export declare const SERVER_TEXT: string
export declare function serveHttp(
  options?: { version?: string; token?: string }
): Promise<{
  url: string
  /** The Idempotency-Key header of every tool call that arrived. */
  keys: Array<string | null>
  /** How many requests of this JSON-RPC method arrived. */
  seen(method: string): number
  /** While on, every request loses its socket. */
  cut(on: boolean): void
  close(): Promise<unknown>
}>
