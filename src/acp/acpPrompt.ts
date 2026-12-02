import type { PromptCapabilities } from '@agentclientprotocol/sdk';
import { RpcError, type Json } from './rpcError';

export const PROMPT_CAPABILITIES: PromptCapabilities = { image: false, audio: false, embeddedContext: true };

const MAX_PROMPT_CHARS = 1_000_000;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = (message: string) => new RpcError(-32602, `session/prompt: ${message}`);
const optional = (value: unknown, field: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  return value;
};
const required = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value) throw invalid(`${field} must be a non-empty string.`);
  return value;
};
const attribute = (name: string, value: string | undefined) => (value === undefined ? '' : ` ${name}=${JSON.stringify(value)}`);

function resourceLink(block: Json): string {
  const uri = required(block.uri, 'a resource_link uri');
  const name = optional(block.name, 'a resource_link name');
  const mimeType = optional(block.mimeType, 'a resource_link mimeType');
  const title = optional(block.title, 'a resource_link title');
  return `<resource_link${attribute('uri', uri)}${attribute('name', name)}${attribute('title', title)}${attribute('mimeType', mimeType)} fetched="false" />`;
}

function embedded(block: Json): string {
  const { resource } = block;
  if (!isObject(resource)) throw invalid('a resource block needs a resource object.');
  const uri = required(resource.uri, 'an embedded resource uri');
  const mimeType = optional(resource.mimeType, 'an embedded resource mimeType');
  if (typeof resource.text === 'string') {
    return `<resource${attribute('uri', uri)}${attribute('mimeType', mimeType)} role="user-supplied context">\n${resource.text}\n</resource>`;
  }
  if (typeof resource.blob === 'string') {
    return `<resource${attribute('uri', uri)}${attribute('mimeType', mimeType)} omitted="binary contents are not read by this agent" />`;
  }
  throw invalid(`the embedded resource '${uri}' needs text or blob contents.`);
}

function blockText(block: unknown): string {
  if (!isObject(block)) throw invalid('every prompt entry must be a content block object.');
  switch (block.type) {
    case 'text':
      if (typeof block.text !== 'string') throw invalid('a text block needs a text string.');
      return block.text;
    case 'resource_link':
      return resourceLink(block);
    case 'resource':
      return embedded(block);
    default:
      throw invalid(`'${String(block.type)}' content blocks are not supported by this agent; it accepts text, resource_link and resource blocks.`);
  }
}

export function promptText(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) throw invalid('prompt must be a non-empty array of content blocks.');
  const joined = blocks.map(blockText).filter((part) => part.trim()).join('\n\n');
  if (!joined) throw invalid('the prompt has no text, resource_link or resource content.');
  if (joined.length > MAX_PROMPT_CHARS) throw invalid(`the prompt is ${joined.length} characters; at most ${MAX_PROMPT_CHARS} are accepted.`);
  return joined;
}
