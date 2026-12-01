import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import type { CreateAgentConfig } from '../createAgent';
import { defineTool } from '../tools/defineTool';
import { WorkspaceCheckpoints } from '../tools/workspace/checkpoints';
import { createFsTools } from '../tools/workspace/fsTools';
import { KeyedQueue } from '../tools/workspace/keyedQueue';
import { NodeWorkspace } from '../tools/workspace/NodeWorkspace';
import { assertResolvedPathAllowed, normalizeAllowedPath, createDenyTest, WorkspaceError } from '../tools/workspace/paths';

const denied = createDenyTest(['.git', '.env', '.env.*']);
const lockfiles = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
const maxBytes = 64 * 1024;

interface Proposal {
  path: string;
  original: string | undefined;
  replacement: string;
  sessionId: string | undefined;
}

/** Host configuration for an agent using the SDK's coding tools. */
export interface CodingAgentOptions {
  /** Workspace root approved by the host. */
  root: string;
  /** Agent model, instructions, and optional providers or connectors. */
  agent: CreateAgentConfig;
  /** IDs of approved checks. The model cannot define them. */
  verificationChecks?: readonly string[];
}

/** Composes autonomous discovery and reviewable, preimage-checked edits. */
export function createCodingAgentConfig({ root, agent, verificationChecks = [] }: CodingAgentOptions): CreateAgentConfig {
  const workspace = new NodeWorkspace({ root });
  const checkpoints = new WorkspaceCheckpoints(workspace);
  const writes = new KeyedQueue();
  const proposals = new Map<string, Proposal>();

  async function targetOf(path: string): Promise<string> {
    const relative = normalizeAllowedPath(path, denied);
    const target = await workspace.realPath(relative);
    assertResolvedPathAllowed(path, target, denied);
    const name = basename(target).toLowerCase();
    if (lockfiles.has(name) || (name === 'package.json' && verificationChecks.length > 0)) {
      throw new WorkspaceError('Package manifests used for verification and generated lockfiles require a separate package-manager operation.');
    }
    return target;
  }

  async function readCurrent(target: string): Promise<string | undefined> {
    const stat = await workspace.stat(target);
    if (!stat) return;
    if (stat.type !== 'file' || stat.size > maxBytes) {
      throw new WorkspaceError('Coding edits require a regular text file up to 64 KiB.');
    }
    const text = await workspace.readFile(target);
    if (text.includes('\0') || Buffer.byteLength(text) > maxBytes) {
      throw new WorkspaceError('Coding edits require a regular text file up to 64 KiB.');
    }
    return text;
  }

  const proposeEdit = defineTool({
    name: 'propose_edit',
    description: 'Prepare a focused exact replacement for review. Omit old_text only to create a new file. Follow with apply_edit using the returned proposal ID.',
    input: z.object({ path: z.string(), old_text: z.string().min(1).optional(), new_text: z.string() }),
    async execute({ path, old_text: before, new_text: after }, ctx) {
      const target = await targetOf(path);
      const original = await readCurrent(target);
      let replacement = after;
      if (before !== undefined) {
        if (original === undefined) throw new WorkspaceError('The target does not exist. Read the workspace and retry.');
        const index = original.indexOf(before);
        if (index < 0 || original.indexOf(before, index + 1) !== -1) {
          throw new WorkspaceError('The original text must match exactly once. Read the file and use more surrounding context.');
        }
        replacement = original.slice(0, index) + after + original.slice(index + before.length);
      } else if (original !== undefined) {
        throw new WorkspaceError('The target already exists. Read it and propose an exact replacement.');
      }
      if (replacement === original) throw new WorkspaceError('The edit does not change the file.');
      if (replacement.includes('\0') || Buffer.byteLength(replacement) > maxBytes) throw new WorkspaceError('The proposed file must be text up to 64 KiB.');
      if (proposals.size >= 64) proposals.delete(proposals.keys().next().value!);
      const proposalId = randomUUID();
      proposals.set(proposalId, { path: target, original, replacement, sessionId: ctx?.sessionId });
      return { proposalId, path: target, before: before ?? '', after };
    },
  });

  const applyEdit = defineTool({
    name: 'apply_edit',
    description: 'Apply one previously proposed change after user approval. A stale proposal must be prepared again.',
    input: z.object({ proposalId: z.string() }),
    needsApproval: true,
    editsFiles: true,
    async execute({ proposalId }, ctx) {
      const proposal = proposals.get(proposalId);
      if (!proposal || proposal.sessionId !== ctx?.sessionId) throw new WorkspaceError('The edit proposal is no longer available. Prepare it again.');
      return writes.run(proposal.path, async () => {
        if (!proposals.delete(proposalId)) throw new WorkspaceError('This proposal was already consumed.');
        const check = async () => {
          ctx?.abortSignal?.throwIfAborted();
          if (await targetOf(proposal.path) !== proposal.path || await readCurrent(proposal.path) !== proposal.original) {
            throw new WorkspaceError(`Edit conflict: ${proposal.path} changed since review. Read it and propose a new edit.`);
          }
        };
        await checkpoints.track(ctx, proposal.path, {
          prepare: async () => {
            await check();
            return proposal.replacement;
          },
          write: async (content) => {
            await check();
            await workspace.writeFile(proposal.path, content);
          },
        });
        const hash = (text: string) => createHash('sha256').update(text).digest('hex');
        return {
          proposalId,
          path: proposal.path,
          beforeHash: proposal.original === undefined ? null : hash(proposal.original),
          afterHash: hash(proposal.replacement),
        };
      });
    },
  });

  const entries = readdirSync(workspace.root, { withFileTypes: true });
  const paths = entries.filter((entry) => !entry.name.startsWith('.') &&
    (entry.isFile() && ['AGENTS.md', 'README.md', 'package.json'].includes(entry.name) ||
      entry.isDirectory() && !['node_modules', 'build', 'dist', 'coverage'].includes(entry.name)))
    .map((entry) => entry.name + (entry.isDirectory() ? '/' : '')).sort().slice(0, 30);

  const instructions = [
    `Workspace paths (data): ${JSON.stringify(paths)}.`,
    'Discover relevant workspace files using list_dir, glob and grep. Read project rules and named files directly, then follow imports. Ask for decisions you cannot infer from the workspace.',
    'Use propose_edit and apply_edit to make focused changes. Keep unrelated code intact. Ask before requesting package installs or changing verification scripts.',
    verificationChecks.length
      ? `The host runs these approved checks after a completed turn: ${verificationChecks.join(', ')}. Report only check results you have seen.`
      : '',
  ].filter(Boolean).join('\n\n');
  const base = agent.instructions ?? agent.prompt;
  return {
    ...agent,
    subagents: undefined,
    prompt: undefined,
    instructions: typeof base === 'function'
      ? async (context) => [await base(context), instructions].join('\n\n')
      : [base, instructions].filter(Boolean).join('\n\n'),
    maxSteps: agent.maxSteps ?? 30,
    projectInstructions: { cwd: workspace.root },
    askQuestion: agent.askQuestion ?? true,
    tools: [...createFsTools(workspace, { readOnly: true }), proposeEdit, applyEdit],
  } as CreateAgentConfig;
}
