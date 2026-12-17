/**
 * The session modes `serveAcp()` offers: Lousho's permission modes, as a `mode` config option and as legacy session
 * modes. The agent's own mode is the ceiling: a client may pick it or any stricter mode, never a wider one.
 */
import type { SessionConfigOption, SessionModeState } from '@agentclientprotocol/sdk';
import { stricterPermissionMode, type PermissionMode } from '../execution/permissions';

/** The id of the mode config option. */
export const MODE_CONFIG_ID = 'mode';

/** Every permission mode, widest first, with what a client shows for it. */
const MODES: ReadonlyArray<{ id: PermissionMode; name: string; description: string }> = [
  { id: 'bypassPermissions', name: 'Bypass permissions', description: 'Runs every tool call that would ask, except enforced asks and questions.' },
  { id: 'acceptEdits', name: 'Accept edits', description: 'Runs file edits without asking; other tool calls ask as usual.' },
  { id: 'default', name: 'Default', description: 'Asks before tool calls that need approval.' },
  { id: 'dontAsk', name: "Don't ask", description: 'Refuses every tool call that would ask.' },
  { id: 'plan', name: 'Plan', description: 'Read-only: refuses every tool that is not read-only.' },
];

/** The modes a session whose agent runs in `ceiling` may switch to: `ceiling` and every stricter mode, widest first. */
export function modesWithin(ceiling: PermissionMode): PermissionMode[] {
  return MODES.filter(({ id }) => stricterPermissionMode(id, ceiling) === id).map(({ id }) => id);
}

/** Whether `mode` names a mode the session may switch to. */
export function isModeWithin(mode: unknown, ceiling: PermissionMode): mode is PermissionMode {
  return typeof mode === 'string' && (modesWithin(ceiling) as string[]).includes(mode);
}

const described = (ceiling: PermissionMode) => MODES.filter(({ id }) => isModeWithin(id, ceiling));

/** The session's config options: its permission mode as a select. */
export function configOptionsOf(current: PermissionMode, ceiling: PermissionMode): SessionConfigOption[] {
  return [{
    id: MODE_CONFIG_ID,
    name: 'Mode',
    description: 'How the agent treats tool calls that need approval.',
    category: 'mode',
    type: 'select',
    currentValue: current,
    options: described(ceiling).map(({ id, name, description }) => ({ value: id, name, description })),
  }];
}

/** The session's legacy mode state, for clients that do not read config options. */
export function modeStateOf(current: PermissionMode, ceiling: PermissionMode): SessionModeState {
  return { currentModeId: current, availableModes: described(ceiling) };
}
