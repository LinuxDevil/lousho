/**
 * Lousho's own ACP server on stdio, with a scripted model and a file-backed session store,
 * so `AcpClient` tests can drive a real `serveAcp()` across process restarts.
 * Usage: node --import tsx loushoAgent.ts <sessions-dir> <workspace-root>
 */
import { createInterface } from 'node:readline';
import { createAgent } from '../../../createAgent';
import { fileStore } from '../../../storage/fileStore';
import { mockModel } from '../../../testing';
import { serveAcp } from '../../serveAcp';

const [dir, root] = process.argv.slice(2);
if (!dir || !root) {
  process.stderr.write('usage: loushoAgent.ts <sessions-dir> <workspace-root>\n');
  process.exit(2);
}
const agent = createAgent({
  provider: mockModel(['First reply.', 'Second reply.', 'Third reply.', 'Fourth reply.']),
  store: fileStore(dir),
  projectInstructions: { cwd: root },
});
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
void serveAcp(agent, { input, write: (line) => void process.stdout.write(`${line}\n`) }).finally(async () => {
  input.close();
  await agent.close();
});
