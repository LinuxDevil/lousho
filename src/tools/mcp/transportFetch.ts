import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpHttpServerSpec } from '../../spec/schema';

const fetches = new WeakMap<McpHttpServerSpec, FetchLike>();

export function withTransportFetch<T extends McpHttpServerSpec>(spec: T, fetch: FetchLike): T {
  fetches.set(spec, fetch);
  return spec;
}

export function transportFetch(spec: McpHttpServerSpec): FetchLike | undefined {
  return fetches.get(spec);
}
