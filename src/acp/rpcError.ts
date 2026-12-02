export type Json = Record<string, unknown>;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Json
  ) {
    super(message);
  }
}
