/** Why an ACP client operation failed. */
export type AcpClientErrorCode =
  | 'invalid_definition'
  | 'spawn_failed'
  | 'startup_timeout'
  | 'request_timeout'
  | 'turn_timeout'
  | 'unsupported_protocol'
  | 'unsupported'
  | 'busy'
  | 'remote_error'
  | 'process_exited'
  | 'frame_too_large'
  | 'protocol_error'
  | 'closed'
  | 'event_queue_overflow';

/** Error raised by `AcpClient`; `code` says what failed. */
export class AcpClientError extends Error {
  /** What failed. */
  readonly code: AcpClientErrorCode;
  /** Agent definition id. */
  readonly agentId?: string;
  /** ACP method that was pending. */
  readonly method?: string;
  /** Exit code when the agent process exited. */
  readonly exitCode?: number | null;
  /** Signal when the agent process was killed. */
  readonly signal?: string | null;
  /** JSON-RPC error code from the agent. */
  readonly rpcCode?: number;
  /** Redacted tail of the agent's stderr. */
  readonly stderr?: string;

  constructor(
    code: AcpClientErrorCode,
    message: string,
    details: Partial<Pick<AcpClientError, 'agentId' | 'method' | 'exitCode' | 'signal' | 'rpcCode' | 'stderr' | 'cause'>> = {}
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'AcpClientError';
    this.code = code;
    this.agentId = details.agentId;
    this.method = details.method;
    this.exitCode = details.exitCode;
    this.signal = details.signal;
    this.rpcCode = details.rpcCode;
    this.stderr = details.stderr;
  }
}
