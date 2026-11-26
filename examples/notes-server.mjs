// A small MCP server to try writegate-mcp with: a note list in memory, one
// read tool and two write tools.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const notes = [];
const server = new McpServer({ name: "notes", version: "1.0.0" });

server.registerTool(
  "list_notes",
  { description: "List the notes", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
  async () => ({ content: [{ type: "text", text: JSON.stringify(notes) }] }),
);

server.registerTool(
  "add_note",
  { description: "Add a note", inputSchema: z.object({ text: z.string() }) },
  async ({ text }) => {
    notes.push(text);
    return { content: [{ type: "text", text: `Added note ${notes.length}.` }] };
  },
);

server.registerTool(
  "clear_notes",
  { description: "Delete every note", inputSchema: z.object({}), annotations: { destructiveHint: true } },
  async () => {
    notes.length = 0;
    return { content: [{ type: "text", text: "Deleted every note." }] };
  },
);

await server.connect(new StdioServerTransport());
