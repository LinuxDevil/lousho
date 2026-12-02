import { spawn } from 'node:child_process';
import * as acp from '@agentclientprotocol/sdk';

const config = JSON.parse(process.argv[2] ?? '{}');
const waiting = new Map();
const cancelWaiters = [];
let lastClientId = 0;
let ownId = 100_000;
let sessions = 0;
let reading = true;

if (config.ignoreTerm) process.on('SIGTERM', () => process.stderr.write('ignoring SIGTERM\n'));

const write = (data) => process.stdout.write(data);
const send = (message) => write(`${JSON.stringify(message)}\n`);

function subst(value, ctx) {
  if (typeof value === 'string') {
    if (value === '$REQ') return ctx.req;
    if (value === '$NEXT') return lastClientId + 1;
    return value.replaceAll('$SID', ctx.sid ?? '').replaceAll('$N', String(ctx.n ?? ''));
  }
  if (Array.isArray(value)) return value.map((item) => subst(item, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, subst(item, ctx)]));
  return value;
}

function say(sid, text) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
}

function request(method, params) {
  ownId += 1;
  const id = ownId;
  const response = new Promise((resolve) => waiting.set(id, resolve));
  send({ jsonrpc: '2.0', id, method, params });
  return response;
}

async function run(steps, ctx) {
  for (const raw of steps) {
    const step = subst(raw, ctx);
    if (step.send) send(step.send);
    else if (step.say !== undefined) say(step.to ?? ctx.sid, step.say);
    else if (step.junk !== undefined) write('x'.repeat(step.junk));
    else if (step.deep !== undefined) {
      const head = `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${ctx.sid}","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"deep"},"_meta":{"x":`;
      write(`${head}${'['.repeat(step.deep)}${']'.repeat(step.deep)}}}}}\n`);
    } else if (step.raw !== undefined) write(step.raw);
    else if (step.bytes) write(Buffer.from(step.bytes));
    else if (step.repeat) {
      for (let index = 0; index < step.repeat.times; index += 1) send(step.repeat.send);
    } else if (step.sleep !== undefined) await new Promise((resolve) => setTimeout(resolve, step.sleep));
    else if (step.request) {
      const response = await request(step.request.method, step.request.params);
      if (step.report !== false) say(step.reportTo ?? ctx.sid, `resp:${JSON.stringify(response)}`);
    } else if (step.requestRaw) {
      const response = new Promise((resolve) => waiting.set(step.requestRaw.id, resolve));
      send({ jsonrpc: '2.0', ...step.requestRaw });
      if (step.await !== false) {
        const answer = await response;
        if (step.report !== false) say(ctx.sid, `resp:${JSON.stringify(answer)}`);
      }
    } else if (step.exit !== undefined) process.exit(step.exit);
    else if (step.stderr !== undefined) process.stderr.write(step.stderr);
    else if (step.stderrEnv !== undefined) process.stderr.write(`${step.stderrEnv}=${process.env[step.stderrEnv]}\n`);
    else if (step.errorEnv !== undefined) {
      send({ jsonrpc: '2.0', id: ctx.req, error: { code: -32000, message: `failed with ${process.env[step.errorEnv]}`, data: { key: process.env[step.errorEnv] } } });
      ctx.responded = true;
    } else if (step.background) void run(step.background, { ...ctx });
    else if (step.result !== undefined) {
      send({ jsonrpc: '2.0', id: ctx.req, result: step.result });
      ctx.responded = true;
    } else if (step.error !== undefined) {
      send({ jsonrpc: '2.0', id: ctx.req, error: step.error });
      ctx.responded = true;
    } else if (step.spawnChild) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: step.spawnChild === 'detached' });
      child.unref();
      say(ctx.sid, `pid:${child.pid}`);
    } else if (step.env) say(ctx.sid, `env:${JSON.stringify(process.env)}`);
    else if (step.argv) say(ctx.sid, `argv:${JSON.stringify(process.argv.slice(3))}`);
    else if (step.stopReading) {
      reading = false;
      process.stdin.pause();
      process.stdin.removeAllListeners('data');
    } else if (step.closeStdout) process.stdout.end();
    else if (step.waitCancel) await new Promise((resolve) => cancelWaiters.push(resolve));
    else if (step.hang) {
      ctx.hang = true;
      return;
    }
  }
}

async function handleRequest(message) {
  if (typeof message.id === 'number') lastClientId = Math.max(lastClientId, message.id);
  const ctx = { req: message.id, sid: message.params?.sessionId, responded: false, hang: false };
  if (message.method === 'initialize') {
    await run(config.initialize ?? [{ result: { protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } } }], ctx);
    return;
  }
  if (message.method === 'session/new') {
    sessions += 1;
    ctx.n = sessions;
    ctx.sid = `s${sessions}`;
    const steps = config.newSession?.[sessions - 1] ?? config.newSessionAll ?? [{ result: { sessionId: '$SID' } }];
    await run(steps, ctx);
    return;
  }
  if (message.method === 'session/prompt') {
    const text = message.params.prompt.find((block) => block.type === 'text')?.text ?? '';
    let steps = [];
    try {
      steps = text.startsWith('[') ? JSON.parse(text) : [];
    } catch {
      steps = [];
    }
    await run(steps, ctx);
    if (!ctx.responded && !ctx.hang) send({ jsonrpc: '2.0', id: ctx.req, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (!reading) return;
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method && message.id !== undefined) void handleRequest(message);
    else if (message.method === 'session/cancel') {
      process.stderr.write(`cancel ${message.params.sessionId}\n`);
      if (!config.ignoreCancel) for (const resolve of cancelWaiters.splice(0)) resolve();
    } else if (message.id !== undefined) waiting.get(message.id)?.(message);
  }
});
process.stdin.on('end', () => {
  if (!config.stayAlive) process.exit(0);
});
if (config.stayAlive) setInterval(() => {}, 1000);
if (config.onStart) void run(config.onStart, {});
