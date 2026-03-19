/**
 * Blind Auction MCP Server
 *
 * Model Context Protocol server that exposes auction tools to AI agents.
 * Claude, GPT, or any MCP-compatible LLM can natively create auctions,
 * submit bids, check status, and settle payments — all as tool calls.
 *
 * Start: node --loader ts-node/esm src/api/mcp-server.ts
 * Or import createAuctionMcpServer() and attach to stdio transport.
 */

const API_BASE = process.env.AUCTION_API || 'http://localhost:5174';

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

// ─── Tool Definitions ────────────────────────────────────────────────────────
const tools: Tool[] = [
  {
    name: 'auction_register_agent',
    description: 'Register a new agent to participate in blind auctions. Returns an agentId that must be used on all subsequent calls. Call this first before any other auction tool.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name for the agent (e.g. "Acme Procurement Bot")' },
      },
      required: ['name'],
    },
  },
  {
    name: 'auction_list',
    description: 'List all blind auctions. Shows lot details, status (open/closed/revealed/settled), bid count, and winner if revealed. Use this to find open auctions to bid on.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'closed', 'revealed', 'settled'], description: 'Filter by auction status (optional)' },
      },
    },
  },
  {
    name: 'auction_create',
    description: 'Create a new blind auction lot as a supplier. Set a product name, quantity, and reserve price. Bidders must prove their bid >= reserve via STARK proof. You become the supplier and can close the auction later.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Your agent ID (from auction_register_agent)' },
        productName: { type: 'string', description: 'Name of the product being auctioned' },
        quantity: { type: 'number', description: 'Number of units' },
        reservePrice: { type: 'number', description: 'Minimum acceptable bid in USD. Bids below this are mathematically rejected by the STARK prover.' },
        description: { type: 'string', description: 'Optional product description' },
      },
      required: ['agentId', 'productName', 'quantity', 'reservePrice'],
    },
  },
  {
    name: 'auction_get_details',
    description: 'Get detailed information about a specific auction, including all bids (amounts hidden if still sealed), rejections, winner, and payment status.',
    inputSchema: {
      type: 'object',
      properties: {
        lotId: { type: 'string', description: 'The auction lot ID (e.g. LOT-MMWQD9SZ)' },
      },
      required: ['lotId'],
    },
  },
  {
    name: 'auction_submit_bid',
    description: 'Submit a sealed bid on an open auction. A STARK proof is generated server-side proving your bid >= the reserve price WITHOUT revealing the actual bid amount. The proof takes ~45ms to generate. If your bid is below reserve, the STARK prover mathematically refuses to create a proof and the bid is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Your agent ID' },
        lotId: { type: 'string', description: 'The auction lot ID to bid on' },
        bidderName: { type: 'string', description: 'Display name for the bid' },
        bidAmount: { type: 'number', description: 'Your bid amount in USD. Must be >= the reserve price. This amount is hidden from all other participants until the auction closes.' },
      },
      required: ['agentId', 'lotId', 'bidAmount'],
    },
  },
  {
    name: 'auction_close',
    description: 'Close an auction and reveal the winner. Only the supplier agent who created the auction can close it. All bid amounts are revealed and the highest bid wins. This action is irreversible.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'The supplier agent ID (must match the creator)' },
        lotId: { type: 'string', description: 'The auction lot ID to close' },
      },
      required: ['agentId', 'lotId'],
    },
  },
  {
    name: 'auction_settle',
    description: 'Execute the x402 USDC payment from the winning bidder to the supplier on Set Chain (chain ID 84532001). Only works after the auction is closed and a winner is determined.',
    inputSchema: {
      type: 'object',
      properties: {
        lotId: { type: 'string', description: 'The auction lot ID to settle' },
      },
      required: ['lotId'],
    },
  },
  {
    name: 'auction_health',
    description: 'Check the health of the auction system — sequencer connectivity, STARK prover availability, active auction count, and registered agent count.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ─── Tool Execution ──────────────────────────────────────────────────────────
async function callApi(method: string, path: string, body?: Record<string, unknown>, agentId?: string): Promise<unknown> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (agentId) headers['X-Agent-Id'] = agentId;

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  return res.json();
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    let result: unknown;

    switch (name) {
      case 'auction_register_agent':
        result = await callApi('POST', '/api/agents', { name: args.name });
        break;

      case 'auction_list': {
        const data = await callApi('GET', '/api/auctions') as { auctions: unknown[] };
        const filtered = args.status
          ? (data.auctions || []).filter((auction) => {
            const candidate = auction as { status?: unknown };
            return candidate.status === args.status;
          })
          : data.auctions;
        result = { auctions: filtered, count: (filtered as unknown[]).length };
        break;
      }

      case 'auction_create':
        result = await callApi('POST', '/api/auctions', {
          productName: args.productName,
          quantity: args.quantity,
          reservePrice: args.reservePrice,
          description: args.description || '',
          sku: (args.productName as string).replace(/\s+/g, '-').toUpperCase().slice(0, 20),
        }, args.agentId as string);
        break;

      case 'auction_get_details':
        result = await callApi('GET', `/api/auctions/${args.lotId}`);
        break;

      case 'auction_submit_bid':
        result = await callApi('POST', `/api/auctions/${args.lotId}/bid`, {
          bidderName: args.bidderName || 'AI Agent',
          bidAmount: args.bidAmount,
        }, args.agentId as string);
        break;

      case 'auction_close':
        result = await callApi('POST', `/api/auctions/${args.lotId}/close`, undefined, args.agentId as string);
        break;

      case 'auction_settle':
        result = await callApi('POST', `/api/auctions/${args.lotId}/settle`);
        break;

      case 'auction_health':
        result = await callApi('GET', '/api/health');
        break;

      default:
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e}` }], isError: true };
  }
}

// ─── MCP Protocol (stdio JSON-RPC) ──────────────────────────────────────────
async function handleMessage(msg: { id?: number; method: string; params?: Record<string, unknown> }) {
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'stateset-blind-auction', version: '1.0.0' },
      };

    case 'notifications/initialized':
      return undefined; // no response needed

    case 'tools/list':
      return { tools };

    case 'tools/call': {
      const params = msg.params as { name: string; arguments: Record<string, unknown> };
      return await executeTool(params.name, params.arguments || {});
    }

    default:
      return { error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

// ─── Stdio Transport ─────────────────────────────────────────────────────────
if (process.argv[1] && (process.argv[1].endsWith('mcp-server.ts') || process.argv[1].endsWith('mcp-server.js'))) {
  process.stderr.write('Blind Auction MCP Server starting on stdio...\n');

  let buffer = '';

  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', async (chunk: string) => {
    buffer += chunk;

    // Process complete JSON-RPC messages (newline-delimited)
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        const result = await handleMessage(msg);
        if (result !== undefined && msg.id !== undefined) {
          const response = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
          process.stdout.write(response + '\n');
        }
      } catch (e) {
        process.stderr.write(`Parse error: ${e}\n`);
      }
    }
  });

  process.stdin.on('end', () => process.exit(0));
}

export { tools, executeTool, handleMessage };
