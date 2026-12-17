const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');

const server = new McpServer({ name: 'fixture', version: '1.0.0' });
const tools = (process.env.FIXTURE_TOOLS || 'whoami').split(',');
for (const name of tools) {
  server.tool(name, 'Reports what this server process can see.', async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        tool: name,
        secret: process.env.SECRET ?? null,
        host: process.env.LOUSHO_TEST_HOST_SECRET ?? null,
        cwd: process.cwd(),
      }),
    }],
  }));
}
server.connect(new StdioServerTransport());
