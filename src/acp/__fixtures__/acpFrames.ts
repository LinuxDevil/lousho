import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import schema from '@agentclientprotocol/sdk/schema/v1/schema.json';
import { serveAcp, type ServeAcpOptions } from '../serveAcp';

type Json = Record<string, unknown>;
type Validate = ((data: unknown) => boolean) & { errors?: unknown };
interface Ajv {
  addSchema(schema: object, key: string): void;
  getSchema(ref: string): Validate | undefined;
}

const defs = (schema as { $defs: Record<string, Json> }).$defs;
const mcpRequire = createRequire(createRequire(__filename).resolve('@modelcontextprotocol/sdk/server/mcp.js'));
const Ajv2020 = (mcpRequire('ajv/dist/2020') as { default: new (options: object) => Ajv }).default;
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(schema, 'acp');

const defOf = (method: string, side: string, suffix: string) =>
  Object.keys(defs).find((name) => defs[name]['x-method'] === method && defs[name]['x-side'] === side && name.endsWith(suffix));

function check(def: string, value: unknown): string | undefined {
  const validate = ajv.getSchema(`acp#/$defs/${def}`);
  if (!validate) return `no schema for ${def}`;
  return validate(value) ? undefined : `${def}: ${JSON.stringify(validate.errors)}`;
}

const propertiesOf = (def: Json): string[] => [
  ...Object.keys((def.properties as Json | undefined) ?? {}),
  ...((def.allOf as Json[] | undefined) ?? []).flatMap((part) => propertiesOf(defs[String(part.$ref).split('/').pop()!] ?? part)),
];

function inventedUpdateFields(update: Json): string | undefined {
  const variant = (defs.SessionUpdate.oneOf as Json[]).find((option) => ((option.properties as Json).sessionUpdate as Json).const === update.sessionUpdate);
  if (!variant) return `unknown session update '${String(update.sessionUpdate)}'`;
  const allowed = new Set(propertiesOf(variant));
  const extra = Object.keys(update).filter((key) => !allowed.has(key));
  return extra.length ? `session update '${String(update.sessionUpdate)}' invents ${extra.join(', ')}` : undefined;
}

/** Why `frame`, a message the agent sent, breaks the pinned ACP v1 schema; `methods` maps the client's request ids to their methods. */
export function acpFrameProblem(frame: Json, methods: ReadonlyMap<unknown, string>): string | undefined {
  if (frame.jsonrpc !== '2.0') return 'jsonrpc must be "2.0"';
  const { id, method, params, result, error } = frame;
  if (typeof method === 'string') {
    if (method.startsWith('_')) return params === undefined || (typeof params === 'object' && params !== null && !Array.isArray(params)) ? undefined : `${method}: params must be an object`;
    const def = defOf(method, 'client', id === undefined ? 'Notification' : 'Request');
    if (!def) return `the agent sent '${method}', which the schema has no ${id === undefined ? 'notification' : 'request'} for`;
    const problem = check(def, params);
    if (problem) return problem;
    return method === 'session/update' ? inventedUpdateFields((params as Json).update as Json) : undefined;
  }
  if (error !== undefined) return check('Error', error);
  if (!('result' in frame)) return 'a response needs a result or an error';
  const requested = methods.get(id);
  if (requested === undefined || requested.startsWith('_')) return undefined;
  const def = defOf(requested, 'agent', 'Response');
  return def ? check(def, result) : `no response schema for '${requested}'`;
}

const problems: string[] = [];

function parse(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined;
  } catch {
    return undefined;
  }
}

/** Wraps serveAcp options so every frame the agent writes is checked against the pinned schema. */
export function schemaChecked<T extends Pick<ServeAcpOptions, 'input' | 'write'>>(options: T): T {
  const methods = new Map<unknown, string>();
  const input = options.input;
  return {
    ...options,
    input: (async function* () {
      for await (const line of input) {
        const message = parse(line);
        if (typeof message?.method === 'string' && message.id !== undefined) methods.set(message.id, message.method);
        yield line;
      }
    })(),
    write: (line: string) => {
      const problem = acpFrameProblem(JSON.parse(line) as Json, methods);
      if (problem) problems.push(`${problem} in ${line}`);
      options.write(line);
    },
  };
}

/** The schema problems found since the last call, cleared. */
export function takeSchemaProblems(): string[] {
  return problems.splice(0);
}

/** A frame the agent sent, parsed. */
export interface AcpFrame {
  id?: number | string;
  method?: string;
  params?: Json & { sessionId?: string; update?: Json; toolCall?: Json; _meta?: Json };
  result?: Json;
  error?: { code: number; message: string; data?: Json };
}

/** Serves `source` over an in-memory schema-checked connection, as a client would see it. */
export function connectAcp(source: Parameters<typeof serveAcp>[0], options: Partial<ServeAcpOptions> = {}) {
  const input = new PassThrough();
  const lines = createInterface({ input });
  const replies = new Map<number | string, (frame: AcpFrame) => void>();
  const received: AcpFrame[] = [];
  let onRequest: (frame: AcpFrame) => void = () => undefined;
  let next = 1;
  const serving = serveAcp(source, schemaChecked({
    ...options,
    input: lines,
    write(line: string) {
      const frame = JSON.parse(line) as AcpFrame;
      received.push(frame);
      if (frame.method && frame.id !== undefined) onRequest(frame);
      else if (frame.id !== undefined) replies.get(frame.id)?.(frame);
    },
  }));
  const send = (message: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let ended: Promise<void> | undefined;
  return {
    received,
    send,
    onRequest: (handler: (frame: AcpFrame) => void) => void (onRequest = handler),
    call: (method: string, params?: object) => new Promise<AcpFrame>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      send({ id, method, params });
    }),
    choose: (request: AcpFrame, optionId: string) => send({ id: request.id, result: { outcome: { outcome: 'selected', optionId } } }),
    end: () => (ended ??= (async () => {
      input.end();
      await serving;
      lines.close();
    })()),
  };
}

/** The `session/update` payloads `sessionId` received, in order. */
export const sessionUpdates = (frames: readonly AcpFrame[], sessionId: string): Json[] =>
  frames.filter((frame) => frame.method === 'session/update' && frame.params?.sessionId === sessionId).map((frame) => frame.params!.update!);
