import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const mode = process.argv[2] ?? 'normal';
const log = (line) => process.stderr.write(`[fake] ${line}\n`);

if (mode === 'exit-before-initialize') {
  log('exiting before initialize');
  process.exit(3);
}

if (mode === 'stubborn' || mode === 'deaf') {
  process.on('SIGTERM', () => log('ignoring SIGTERM'));
  setInterval(() => {}, 1000);
}

const sessions = new Map();
let nextSession = 0;
const children = [];

function session(sessionId) {
  const state = sessions.get(sessionId);
  if (!state) throw acp.RequestError.sessionNotFound(sessionId);
  return state;
}

function textOf(prompt) {
  const block = prompt.find((item) => item.type === 'text');
  return block ? block.text : '';
}

async function say(client, sessionId, text) {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
}

function untilCancelled(state) {
  return new Promise((resolve) => {
    state.onCancel = resolve;
  });
}

async function askPermission(client, sessionId) {
  return client.request(acp.methods.client.session.requestPermission, {
    sessionId,
    toolCall: { toolCallId: 'call-1', title: 'Write file', kind: 'edit', status: 'pending' },
    options: [
      { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
  });
}

async function errorCode(call) {
  try {
    await call();
    return 'ok';
  } catch (error) {
    return String(error?.code ?? error?.message);
  }
}

async function runPrompt(client, sessionId, text, state) {
  const [command, arg] = text.split(':');
  switch (command) {
    case 'stream': {
      const count = Number(arg ?? '3');
      for (let index = 0; index < count; index += 1) await say(client, sessionId, `c${index}`);
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'in_progress' },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'plan', entries: [{ content: 'step', priority: 'high', status: 'pending' }] },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: 'code' },
      });
      return 'end_turn';
    }
    case 'permission': {
      await say(client, sessionId, 'before');
      const response = await askPermission(client, sessionId);
      await say(client, sessionId, `outcome:${JSON.stringify(response.outcome)}`);
      return state.cancelled ? 'cancelled' : 'end_turn';
    }
    case 'permission-twice': {
      const [first, second] = await Promise.all([askPermission(client, sessionId), askPermission(client, sessionId)]);
      await say(client, sessionId, `outcome:${JSON.stringify([first.outcome, second.outcome])}`);
      return 'end_turn';
    }
    case 'exit-mid-prompt':
      await say(client, sessionId, 'partial');
      setTimeout(() => process.exit(7), 20);
      return new Promise(() => {});
    case 'exit-mid-approval':
      void askPermission(client, sessionId).catch(() => {});
      setTimeout(() => process.exit(9), 50);
      return new Promise(() => {});
    case 'orphan-stdout': {
      const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true });
      orphan.unref();
      await say(client, sessionId, `orphan:${orphan.pid}`);
      void askPermission(client, sessionId).catch(() => {});
      setTimeout(() => process.exit(5), 100);
      return new Promise(() => {});
    }
    case 'wait':
      await say(client, sessionId, 'waiting');
      await untilCancelled(state);
      return 'cancelled';
    case 'spawn-tree': {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      children.push(child);
      await say(client, sessionId, `pid:${child.pid}`);
      if (mode === 'stubborn') return new Promise(() => {});
      await untilCancelled(state);
      return 'cancelled';
    }
    case 'stderr-secret':
      log(`token=sk-${'a1'.repeat(20)} auth=Bearer abcdefghijklmnopqrstuvwxyz123456`);
      return 'end_turn';
    case 'stderr-flood':
      process.stderr.write(`${'x'.repeat(200_000)}\n`);
      return 'end_turn';
    case 'env':
      await say(client, sessionId, `env:${JSON.stringify(Object.keys(process.env).sort())}`);
      return 'end_turn';
    case 'fs': {
      const read = await errorCode(() => client.request(acp.methods.client.fs.readTextFile, { sessionId, path: '/etc/hosts' }));
      const term = await errorCode(() => client.request(acp.methods.client.terminal.create, { sessionId, command: 'ls' }));
      await say(client, sessionId, `codes:${read},${term}`);
      return 'end_turn';
    }
    case 'big-frame': {
      const frame = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'y'.repeat(Number(arg ?? '200000')) } } } };
      process.stdout.write(`${JSON.stringify(frame)}\n`);
      return new Promise(() => {});
    }
    case 'edit': {
      // Reports an edit of `arg` (a claim: nothing is written), then answers.
      const update = (fields) => client.notify(acp.methods.client.session.update, { sessionId, update: fields });
      await update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: `Edit ${arg}`, kind: 'edit', status: 'in_progress', locations: [{ path: arg }] });
      await update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' });
      await say(client, sessionId, `Edited ${arg}.`);
      return 'end_turn';
    }
    case 'remember':
      state.remembered = arg;
      await say(client, sessionId, 'noted');
      return 'end_turn';
    case 'recall':
      await say(client, sessionId, `recalled:${state.remembered ?? 'nothing'}`);
      return 'end_turn';
    case 'refuse':
      await say(client, sessionId, 'I will not do that.');
      return 'refusal';
    case 'slow':
      await new Promise((resolve) => setTimeout(resolve, Number(arg ?? '1000')));
      return 'end_turn';
    default:
      await say(client, sessionId, `echo:${text}`);
      return 'end_turn';
  }
}

const app = acp
  .agent({ name: 'fake-agent' })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    log(`method initialize v${params.protocolVersion} caps=${JSON.stringify(params.clientCapabilities ?? {})}`);
    if (mode === 'hang-initialize') return new Promise(() => {});
    return {
      protocolVersion: mode === 'protocol-2' ? 2 : acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: mode !== 'no-load' },
      agentInfo: { name: 'fake-agent', version: '0.0.1' },
      authMethods: [],
    };
  })
  .onRequest(acp.methods.agent.session.new, () => {
    log('method session/new');
    if (mode === 'hang-new') return new Promise(() => {});
    nextSession += 1;
    const sessionId = `remote-${nextSession}`;
    sessions.set(sessionId, { cancelled: false });
    if (mode === 'deaf') {
      setImmediate(() => {
        process.stdin.resume = () => process.stdin;
        process.stdin.pause();
      });
    }
    return { sessionId };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    log(`method session/load ${params.sessionId}`);
    sessions.set(params.sessionId, { cancelled: false });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } },
    });
    await say(client, params.sessionId, 'earlier answer');
    return {};
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const text = textOf(params.prompt);
    log(`method session/prompt ${text}`);
    const state = session(params.sessionId);
    state.cancelled = false;
    const stopReason = await runPrompt(client, params.sessionId, text, state);
    return { stopReason };
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    log(`method session/cancel ${params.sessionId}`);
    if (mode === 'stubborn') return;
    const state = sessions.get(params.sessionId);
    if (!state) return;
    state.cancelled = true;
    state.onCancel?.();
  });

const connection = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
void connection.closed.then(() => {
  log('connection closed');
  if (mode !== 'stubborn' && mode !== 'deaf') process.exit(0);
});
