export declare const INPUT_SCHEMA: Record<string, unknown>
export declare const SERVER_TEXT: string
export declare function serveHttp(
  options?: { version?: string; token?: string }
): Promise<{ url: string; close(): Promise<unknown> }>
