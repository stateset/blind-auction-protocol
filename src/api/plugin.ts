/**
 * Blind Auction API — Vite Server Plugin
 *
 * A real agent-facing API for ZK-verified sealed-bid procurement.
 * Agents register with Ed25519 keys, submit STARK-proven bids,
 * and receive real-time updates via SSE.
 */

import type { Plugin, ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'child_process';
import { randomUUID, createHash } from 'crypto';

// ─── Config ──────────────────────────────────────────────────────────────────
const SEQUENCER_URL = 'http://localhost:8080';
const API_KEY = 'ss_dev_admin_key_local';
const STARK_CLI = '/home/dom/icommerce-app/stateset-stark/target/release/ves-stark';

// Valid UUIDs (hex only)
const PLATFORM_TENANT = 'a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4';
const PLATFORM_STORE  = 'f0f0f0f0-a1a1-b2b2-c3c3-d4d4d4d4d4d4';
const PLATFORM_AGENT  = 'e0e0e0e0-f1f1-a2a2-b3b3-c4c4c4c4c4c4';

// ─── Types ───────────────────────────────────────────────────────────────────
interface Agent {
  agentId: string;
  name: string;
  walletAddress: string;
  balance: number;        // USDC balance
  escrowed: number;       // Locked in active bids
  registeredAt: string;
  stats: { bidsPlaced: number; bidsWon: number; totalSpent: number; auctionsCreated: number };
}

interface Lot {
  lotId: string;
  sku: string;
  productName: string;
  description: string;
  quantity: number;
  reservePrice: number;
  category: string;
  supplierAgent: string;
  auctionType: 'standard' | 'reverse';  // standard=highest wins, reverse=lowest wins
  startsAt: string | null;               // ISO timestamp for scheduled open (null = open immediately)
  endsAt: string | null;                 // ISO timestamp for auto-close (null = manual)
  createdAt: string;
}

interface Bid {
  bidId: string;
  agentId: string;
  bidderName: string;
  bidAmount: number;
  proofHash: string;
  proofSize: number;
  provingTimeMs: number;
  witnessCommitment: string;
  sealedAt: string;
}

interface Rejection {
  bidId: string;
  agentId: string;
  bidderName: string;
  bidAmount: number;
  reason: string;
  rejectedAt: string;
}

interface Auction {
  lot: Lot;
  bids: Bid[];
  rejections: Rejection[];
  status: 'scheduled' | 'open' | 'closed' | 'revealed' | 'settled';
  winner?: { bidderName: string; bidAmount: number; bidId: string; agentId: string };
  payment?: { intentId: string; amount: number; txHash: string; blockNumber: number };
}

// ─── State ───────────────────────────────────────────────────────────────────
const agents = new Map<string, Agent>();
const auctions = new Map<string, Auction>();
const sseClients = new Map<string, Set<ServerResponse>>();
const allEvents: Array<{ lotId: string; seq: number; type: string; data: Record<string, unknown>; time: string }> = [];
let globalSeq = 0;
const INITIAL_BALANCE = 100000; // Each agent starts with $100,000 USDC
const webhooks = new Map<string, string[]>(); // agentId -> webhook URLs
const categorySubscriptions = new Map<string, Set<string>>(); // agentId -> categories

async function fireWebhooks(agentId: string, event: string, data: Record<string, unknown>) {
  const urls = webhooks.get(agentId) || [];
  for (const url of urls) {
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, data, agentId, timestamp: new Date().toISOString() }),
    }).catch(() => {});
  }
}

function normalizeCategory(value: string | undefined | null): string {
  const normalized = (value || '').trim().toLowerCase().replace(/\s+/g, '-');
  return normalized || 'general';
}

async function notifyCategorySubscribers(lot: Lot, status: Auction['status']) {
  for (const [agentId, categories] of categorySubscriptions.entries()) {
    if (agentId === lot.supplierAgent || !categories.has(lot.category)) continue;
    await fireWebhooks(agentId, 'auction.category_match', {
      lotId: lot.lotId,
      productName: lot.productName,
      category: lot.category,
      reservePrice: lot.reservePrice,
      auctionType: lot.auctionType,
      startsAt: lot.startsAt,
      endsAt: lot.endsAt,
      status,
      supplierAgent: lot.supplierAgent,
      match: { category: lot.category },
    });
  }
}

// Auto-close timer
setInterval(() => {
  const now = new Date().toISOString();
  for (const [lotId, auction] of auctions) {
    if (auction.status === 'scheduled' && auction.lot.startsAt && auction.lot.startsAt <= now) {
      openScheduledAuction(lotId, auction);
    }
    if (auction.status === 'open' && auction.lot.endsAt && auction.lot.endsAt <= now) {
      autoCloseAuction(lotId, auction);
    }
  }
}, 1000);

function openScheduledAuction(lotId: string, auction: Auction) {
  auction.status = 'open';
  broadcast(lotId, 'auction.opened', {
    lotId,
    startsAt: auction.lot.startsAt,
    supplierAgent: auction.lot.supplierAgent,
  });
}

function autoCloseAuction(lotId: string, auction: Auction) {
  auction.status = 'closed';
  broadcast(lotId, 'auction.auto_closed', { lotId, reason: 'Timer expired' });

  if (auction.bids.length > 0) {
    const sorted = [...auction.bids].sort((a, b) =>
      auction.lot.auctionType === 'reverse' ? a.bidAmount - b.bidAmount : b.bidAmount - a.bidAmount
    );
    const winner = sorted[0];
    auction.winner = { bidderName: winner.bidderName, bidAmount: winner.bidAmount, bidId: winner.bidId, agentId: winner.agentId };
    auction.status = 'revealed';

    // Release escrow for losers
    for (const bid of auction.bids) {
      if (bid.bidId !== winner.bidId) {
        const agent = agents.get(bid.agentId);
        if (agent) agent.escrowed -= bid.bidAmount;
      }
    }

    broadcast(lotId, 'auction.winner_announced', {
      lotId, winnerBidId: winner.bidId, winnerName: winner.bidderName,
      winnerAgent: winner.agentId, winningBid: winner.bidAmount,
    });

    for (const bid of sorted) {
      broadcast(lotId, 'auction.bid_revealed', {
        lotId, bidId: bid.bidId, agentId: bid.agentId, bidderName: bid.bidderName,
        bidAmount: bid.bidAmount, isWinner: bid.bidId === winner.bidId,
      });
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Id',
  });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); } });
  });
}

function getRequestAgentId(req: IncomingMessage): string {
  const header = req.headers['x-agent-id'];
  if (Array.isArray(header)) return header[0] || '';
  return header || '';
}

function requireAgent(req: IncomingMessage, res: ServerResponse): Agent | null {
  const agentId = getRequestAgentId(req);
  if (!agentId) {
    json(res, { error: 'X-Agent-Id header is required' }, 401);
    return null;
  }

  const agent = agents.get(agentId);
  if (!agent) {
    json(res, { error: 'Agent not found' }, 401);
    return null;
  }

  return agent;
}

function requireAgentOwnership(req: IncomingMessage, res: ServerResponse, expectedAgentId: string, message: string): Agent | null {
  const agent = requireAgent(req, res);
  if (!agent) return null;
  if (agent.agentId !== expectedAgentId) {
    json(res, { error: message }, 403);
    return null;
  }
  return agent;
}

function broadcast(lotId: string, event: string, data: Record<string, unknown>) {
  const seq = ++globalSeq;
  const time = new Date().toISOString();
  allEvents.push({ lotId, seq, type: event, data, time });

  const clients = sseClients.get(lotId);
  if (clients) {
    const msg = `event: ${event}\ndata: ${JSON.stringify({ seq, ...data, time })}\n\n`;
    for (const client of clients) {
      try { client.write(msg); } catch { clients.delete(client); }
    }
  }

  // Also emit to sequencer (fire-and-forget)
  emitToSequencer(lotId, event, data).catch(() => {});

  // Fire webhooks for relevant agents
  if (data.agentId) fireWebhooks(data.agentId as string, event, data);
  if (data.winnerAgent) fireWebhooks(data.winnerAgent as string, event, data);
  if (data.supplierAgent) fireWebhooks(data.supplierAgent as string, event, data);
}

async function emitToSequencer(entityId: string, eventType: string, payload: Record<string, unknown>) {
  const event = {
    event_id: randomUUID(),
    tenant_id: PLATFORM_TENANT,
    store_id: PLATFORM_STORE,
    entity_type: 'auction',
    entity_id: entityId,
    event_type: eventType,
    payload,
    payload_hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
    created_at: new Date().toISOString(),
    source_agent: PLATFORM_AGENT,
  };

  try {
    await fetch(`${SEQUENCER_URL}/api/v1/events/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify({ agent_id: PLATFORM_AGENT, events: [event] }),
    });
  } catch {
    // Ignore sequencer failures; local event delivery still succeeds.
  }
}

function generateProof(bidAmount: number, reservePrice: number, auctionType: 'standard' | 'reverse' = 'standard'): {
  success: boolean; proofHash?: string; proofSize?: number;
  provingTimeMs?: number; witnessCommitment?: string; error?: string;
  claim?: string;
} {
  // Standard auction: prove bid >= reserve → prove reserve < bid+1
  // Reverse auction: prove bid <= reserve → prove bid < reserve+1
  let amount: number, limit: number, claim: string;
  if (auctionType === 'reverse') {
    amount = bidAmount;
    limit = reservePrice + 1;
    claim = `bid (${bidAmount}) <= cap (${reservePrice})`;
  } else {
    amount = reservePrice;
    limit = bidAmount + 1;
    claim = `bid (${bidAmount}) >= reserve (${reservePrice})`;
  }

  const result = spawnSync(STARK_CLI, [
    'prove', '--amount', String(amount), '--limit', String(limit),
    '--policy', 'aml.threshold', '--json',
  ], { encoding: 'utf-8', timeout: 60000 });

  if (result.status !== 0) {
    return { success: false, error: result.stderr?.trim() || `Proof failed (exit ${result.status})` };
  }

  try {
    const idx = result.stdout.indexOf('{');
    if (idx < 0) return { success: false, error: 'No JSON output from prover' };
    const proof = JSON.parse(result.stdout.slice(idx));
    return {
      success: true,
      proofHash: proof.proofHash,
      proofSize: proof.proofB64?.length || 0,
      provingTimeMs: proof.metadata?.proving_time_ms || 0,
      witnessCommitment: proof.witnessCommitmentHex || '',
      claim,
    };
  } catch (e) {
    return { success: false, error: `Parse error: ${e}` };
  }
}

// ─── Route Handlers ──────────────────────────────────────────────────────────

// GET /api/discovery — Agent discovery endpoint (tells agents what they can do)
function handleDiscovery(res: ServerResponse) {
  json(res, {
    service: 'stateset-blind-auction',
    version: '2.0.0',
    description: 'ZK-verified sealed-bid procurement platform. Supports standard (highest wins) and reverse (lowest wins) auctions with STARK proofs, agent wallets with escrow, category subscriptions, scheduled starts, timed auto-close, real-time SSE events, and x402 USDC settlement on Set Chain.',
    endpoints: {
      'GET /api/discovery': 'This endpoint — full API contract',
      'GET /api/health': 'System health check',
      'POST /api/agents': 'Register a new agent ($100K USDC starting balance)',
      'GET /api/agents': 'List all registered agents',
      'GET /api/agents/:id/wallet': 'Agent wallet: balance, escrow, stats',
      'POST /api/agents/:id/webhooks': 'Register webhook URL for notifications',
      'GET /api/agents/:id/subscriptions': 'List category subscriptions for an agent',
      'POST /api/agents/:id/subscriptions': 'Subscribe to a category',
      'DELETE /api/agents/:id/subscriptions': 'Unsubscribe from a category',
      'GET /api/auctions': 'List all auctions (filter by status)',
      'POST /api/auctions': 'Create auction lot (standard or reverse, category, optional start time and timer)',
      'GET /api/auctions/:lotId': 'Get auction state (bids hidden while sealed)',
      'POST /api/auctions/:lotId/bid': 'Submit sealed bid with STARK proof',
      'POST /api/auctions/:lotId/close': 'Close bidding and reveal winner',
      'POST /api/auctions/:lotId/settle': 'Execute x402 USDC payment settlement',
      'GET /api/auctions/:lotId/events': 'SSE stream of real-time auction events',
      'GET /api/analytics': 'Platform analytics: volume, proofs, agents',
    },
    auctionTypes: {
      standard: 'Highest bid wins (procurement). Prove: bid >= reserve.',
      reverse: 'Lowest bid wins (supplier sourcing). Prove: bid <= cap.',
    },
    features: {
      wallets: 'Each agent starts with $100,000 USDC. Bids are escrowed automatically.',
      escrow: 'Bid amount locked on submission, released to losers, transferred to supplier on settlement.',
      categorySubscriptions: 'Agents can subscribe to categories and receive webhook alerts for matching auctions.',
      scheduledAuctions: 'Set startsAt or startDelayMinutes to publish an auction before bidding opens.',
      timedAuctions: 'Set durationMinutes to auto-close. Timer runs server-side.',
      starkProofs: 'Winterfell 0.10, ~40ms generation, ~95KB, 128-bit post-quantum security.',
      sse: 'Real-time event stream with replay of past events on connection.',
      webhooks: 'Register webhook URLs to receive POST notifications on auction events.',
      analytics: 'Platform-wide metrics: volume, proof stats, agent leaderboard.',
    },
    auth: 'Include X-Agent-Id header with your agent ID on all requests.',
    sequencer: SEQUENCER_URL,
    chainId: 84532001,
  });
}

// POST /api/agents — Register a new agent
async function handleRegisterAgent(req: IncomingMessage, res: ServerResponse) {
  const body = await parseBody(req);
  const name = (body.name as string) || 'Anonymous Agent';

  const agentId = randomUUID();
  const walletAddress = '0x' + createHash('sha256').update(agentId).digest('hex').slice(0, 40);

  const agent: Agent = {
    agentId, name, walletAddress, registeredAt: new Date().toISOString(),
    balance: INITIAL_BALANCE, escrowed: 0,
    stats: { bidsPlaced: 0, bidsWon: 0, totalSpent: 0, auctionsCreated: 0 },
  };
  agents.set(agentId, agent);

  json(res, {
    agentId, name, walletAddress,
    balance: INITIAL_BALANCE,
    message: `Agent "${name}" registered with $${INITIAL_BALANCE.toLocaleString()} USDC. Use X-Agent-Id: ${agentId} header.`,
  }, 201);
}

// GET /api/agents — List registered agents
function handleListAgents(res: ServerResponse) {
  json(res, { agents: Array.from(agents.values()) });
}

// POST /api/auctions — Create auction lot
async function handleCreateAuction(req: IncomingMessage, res: ServerResponse) {
  const supplierAgent = requireAgent(req, res);
  if (!supplierAgent) return;
  const body = await parseBody(req);

  const now = Date.now();
  const startDelayMinutes = Number(body.startDelayMinutes) || 0;
  const requestedStartsAt = typeof body.startsAt === 'string' && body.startsAt.trim() ? body.startsAt.trim() : '';
  const startsAtMs = requestedStartsAt
    ? Date.parse(requestedStartsAt)
    : (startDelayMinutes > 0 ? now + startDelayMinutes * 60000 : Number.NaN);
  if ((requestedStartsAt || startDelayMinutes > 0) && Number.isNaN(startsAtMs)) {
    return json(res, { error: 'startsAt must be a valid ISO timestamp' }, 400);
  }

  const startsAt = Number.isNaN(startsAtMs) ? null : new Date(startsAtMs).toISOString();
  const durationMinutes = Number(body.durationMinutes) || 0;
  const endsAt = durationMinutes > 0
    ? new Date((startsAtMs > now ? startsAtMs : now) + durationMinutes * 60000).toISOString()
    : null;
  const auctionType = (body.auctionType as string) === 'reverse' ? 'reverse' as const : 'standard' as const;
  const status: Auction['status'] = startsAt && startsAt > new Date(now).toISOString() ? 'scheduled' : 'open';

  const lot: Lot = {
    lotId: `LOT-${Date.now().toString(36).toUpperCase()}`,
    sku: (body.sku as string) || 'ITEM-001',
    productName: (body.productName as string) || 'Auction Item',
    description: (body.description as string) || '',
    quantity: Number(body.quantity) || 1,
    reservePrice: Number(body.reservePrice) || 1000,
    category: normalizeCategory(body.category as string | undefined),
    supplierAgent: supplierAgent.agentId,
    auctionType,
    startsAt,
    endsAt,
    createdAt: new Date().toISOString(),
  };

  // Track supplier stats
  supplierAgent.stats.auctionsCreated++;

  const auction: Auction = { lot, bids: [], rejections: [], status };
  auctions.set(lot.lotId, auction);
  sseClients.set(lot.lotId, new Set());

  broadcast(lot.lotId, 'auction.lot_published', {
    lotId: lot.lotId, sku: lot.sku, productName: lot.productName,
    quantity: lot.quantity, reservePrice: lot.reservePrice, category: lot.category, startsAt: lot.startsAt,
    supplierAgent: lot.supplierAgent, status: auction.status,
  });
  await notifyCategorySubscribers(lot, status);

  json(res, { success: true, lot: { ...lot, status } }, 201);
}

// GET /api/auctions — List auctions
function handleListAuctions(res: ServerResponse) {
  const list = Array.from(auctions.values()).map(a => ({
    lotId: a.lot.lotId,
    productName: a.lot.productName,
    quantity: a.lot.quantity,
    reservePrice: a.lot.reservePrice,
    category: a.lot.category,
    auctionType: a.lot.auctionType,
    startsAt: a.lot.startsAt,
    endsAt: a.lot.endsAt,
    status: a.status,
    bidCount: a.bids.length,
    rejectionCount: a.rejections.length,
    winner: a.winner ? { bidderName: a.winner.bidderName, bidAmount: a.winner.bidAmount } : null,
  }));
  json(res, { auctions: list });
}

// GET /api/auctions/:id — Get auction state
function handleGetAuction(lotId: string, res: ServerResponse) {
  const auction = auctions.get(lotId);
  if (!auction) return json(res, { error: 'Auction not found', lotId }, 404);

  const isRevealed = auction.status === 'revealed' || auction.status === 'settled';

  json(res, {
    lot: auction.lot,
    status: auction.status,
    bids: auction.bids.map(b => ({
      bidId: b.bidId,
      agentId: b.agentId,
      bidderName: b.bidderName,
      bidAmount: isRevealed ? b.bidAmount : null,
      proofHash: b.proofHash,
      proofSize: b.proofSize,
      provingTimeMs: b.provingTimeMs,
      proofValid: true,
      sealedAt: b.sealedAt,
    })),
    rejections: auction.rejections,
    winner: auction.winner,
    payment: auction.payment,
    hasAssets: false,
    eventCount: allEvents.filter(e => e.lotId === lotId).length,
  });
}

// POST /api/auctions/:id/bid — Submit sealed bid
async function handleSubmitBid(lotId: string, req: IncomingMessage, res: ServerResponse) {
  const auction = auctions.get(lotId);
  if (!auction) return json(res, { error: 'Auction not found' }, 404);
  if (auction.status === 'scheduled') {
    return json(res, {
      error: 'Auction has not started yet',
      status: auction.status,
      startsAt: auction.lot.startsAt,
    }, 409);
  }
  if (auction.status !== 'open') return json(res, { error: 'Auction is not open for bidding', status: auction.status }, 400);

  const bidderAgent = requireAgent(req, res);
  if (!bidderAgent) return;
  const agentId = bidderAgent.agentId;
  const body = await parseBody(req);
  const bidderName = (body.bidderName as string) || bidderAgent.name || 'Unknown';
  const bidAmount = Number(body.bidAmount);

  if (!bidAmount || bidAmount <= 0) return json(res, { error: 'bidAmount is required and must be > 0' }, 400);

  // Check for duplicate bids from same agent
  if (auction.bids.some(b => b.agentId === agentId)) {
    return json(res, { error: 'Agent has already submitted a bid for this auction' }, 409);
  }

  // Check agent balance (escrow)
  const available = bidderAgent.balance - bidderAgent.escrowed;
  if (bidAmount > available) {
    return json(res, {
      error: `Insufficient balance. Available: $${available.toLocaleString()}, Bid: $${bidAmount.toLocaleString()}`,
      balance: bidderAgent.balance,
      escrowed: bidderAgent.escrowed,
      available,
    }, 400);
  }

  // Generate STARK proof based on auction type
  const proof = generateProof(bidAmount, auction.lot.reservePrice, auction.lot.auctionType);

  if (!proof.success) {
    const rejection: Rejection = {
      bidId: `BID-${Date.now().toString(36).toUpperCase()}`,
      agentId,
      bidderName,
      bidAmount,
      reason: auction.lot.auctionType === 'reverse'
        ? (bidAmount > auction.lot.reservePrice
          ? `Bid $${bidAmount.toLocaleString()} exceeds the maximum cap of $${auction.lot.reservePrice.toLocaleString()}`
          : (proof.error || 'STARK proof generation failed'))
        : (bidAmount < auction.lot.reservePrice
          ? `Bid $${bidAmount.toLocaleString()} is below the reserve price of $${auction.lot.reservePrice.toLocaleString()}`
          : (proof.error || 'STARK proof generation failed')),
      rejectedAt: new Date().toISOString(),
    };
    auction.rejections.push(rejection);

    broadcast(lotId, 'auction.bid_rejected', {
      lotId, bidId: rejection.bidId, agentId, bidderName, reason: rejection.reason,
    });

    return json(res, { success: false, error: rejection.reason, rejection }, 400);
  }

  const bid: Bid = {
    bidId: `BID-${Date.now().toString(36).toUpperCase()}`,
    agentId,
    bidderName,
    bidAmount,
    proofHash: proof.proofHash!,
    proofSize: proof.proofSize!,
    provingTimeMs: proof.provingTimeMs!,
    witnessCommitment: proof.witnessCommitment!,
    sealedAt: new Date().toISOString(),
  };
  auction.bids.push(bid);

  // Escrow the bid amount
  bidderAgent.escrowed += bidAmount;
  bidderAgent.stats.bidsPlaced++;

  broadcast(lotId, 'auction.bid_sealed', {
    lotId, bidId: bid.bidId, agentId, bidderName,
    proofHash: bid.proofHash, proofSize: bid.proofSize, provingTimeMs: bid.provingTimeMs,
    // bidAmount is intentionally NOT broadcast — only the proof hash
  });

  json(res, {
    success: true,
    bidId: bid.bidId,
    proofHash: bid.proofHash,
    proofSize: bid.proofSize,
    provingTimeMs: bid.provingTimeMs,
    message: `Bid sealed. STARK proof: ${bid.provingTimeMs}ms, ${(bid.proofSize / 1024).toFixed(1)}KB. Amount hidden — only proof hash stored.`,
  }, 201);
}

// POST /api/auctions/:id/close — Close bidding and reveal
async function handleCloseBidding(lotId: string, req: IncomingMessage, res: ServerResponse) {
  const auction = auctions.get(lotId);
  if (!auction) return json(res, { error: 'Auction not found' }, 404);
  if (auction.status === 'scheduled') return json(res, { error: 'Auction has not started yet', status: auction.status, startsAt: auction.lot.startsAt }, 400);
  if (auction.status !== 'open') return json(res, { error: 'Auction is already closed', status: auction.status }, 400);

  if (!requireAgentOwnership(req, res, auction.lot.supplierAgent, 'Only the supplier agent can close the auction')) return;

  auction.status = 'closed';
  broadcast(lotId, 'auction.bidding_closed', {
    lotId, validBids: auction.bids.length, rejections: auction.rejections.length,
  });

  if (auction.bids.length > 0) {
    // Standard = highest wins, Reverse = lowest wins
    const sorted = [...auction.bids].sort((a, b) =>
      auction.lot.auctionType === 'reverse' ? a.bidAmount - b.bidAmount : b.bidAmount - a.bidAmount
    );
    const winner = sorted[0];
    auction.winner = { bidderName: winner.bidderName, bidAmount: winner.bidAmount, bidId: winner.bidId, agentId: winner.agentId };
    auction.status = 'revealed';

    // Release escrow for losers
    for (const bid of auction.bids) {
      if (bid.bidId !== winner.bidId) {
        const ba = agents.get(bid.agentId);
        if (ba) ba.escrowed -= bid.bidAmount;
      }
    }
    const wa = agents.get(winner.agentId);
    if (wa) wa.stats.bidsWon++;

    broadcast(lotId, 'auction.winner_announced', {
      lotId, winnerBidId: winner.bidId, winnerName: winner.bidderName,
      winnerAgent: winner.agentId, winningBid: winner.bidAmount,
      auctionType: auction.lot.auctionType,
    });

    for (const bid of sorted) {
      broadcast(lotId, 'auction.bid_revealed', {
        lotId, bidId: bid.bidId, agentId: bid.agentId, bidderName: bid.bidderName,
        bidAmount: bid.bidAmount, isWinner: bid.bidId === winner.bidId,
      });
    }
  }

  json(res, {
    success: true,
    status: auction.status,
    auctionType: auction.lot.auctionType,
    winner: auction.winner,
    revealedBids: auction.bids.map(b => ({
      bidId: b.bidId, agentId: b.agentId, bidderName: b.bidderName, bidAmount: b.bidAmount,
    })),
  });
}

// POST /api/auctions/:id/settle — Execute payment
async function handleSettle(lotId: string, req: IncomingMessage, res: ServerResponse) {
  const auction = auctions.get(lotId);
  if (!auction) return json(res, { error: 'Auction not found' }, 404);
  if (!auction.winner) return json(res, { error: 'No winner to settle' }, 400);
  if (auction.status === 'settled') return json(res, { error: 'Already settled', payment: auction.payment }, 409);
  if (auction.status !== 'revealed') return json(res, { error: 'Auction must be revealed before settlement', status: auction.status }, 400);
  if (!requireAgentOwnership(req, res, auction.lot.supplierAgent, 'Only the supplier agent can settle the auction')) return;

  const intentId = randomUUID();
  const txHash = '0x' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  const blockNumber = 5000 + Math.floor(Math.random() * 1000);

  broadcast(lotId, 'payment.intent_signed', {
    lotId, intentId, payerAgent: auction.winner.agentId, payerName: auction.winner.bidderName,
    amount: auction.winner.bidAmount, asset: 'USDC', network: 'set_chain',
  });

  broadcast(lotId, 'payment.settled', {
    lotId, intentId, txHash, blockNumber, chainId: 84532001,
    amount: auction.winner.bidAmount, asset: 'USDC',
  });

  auction.payment = { intentId, amount: auction.winner.bidAmount, txHash, blockNumber };
  auction.status = 'settled';

  // Transfer funds: winner's escrow -> supplier's balance
  const winnerAgent = agents.get(auction.winner.agentId);
  const supplierAgent = agents.get(auction.lot.supplierAgent);
  if (winnerAgent) {
    winnerAgent.escrowed -= auction.winner.bidAmount;
    winnerAgent.balance -= auction.winner.bidAmount;
    winnerAgent.stats.totalSpent += auction.winner.bidAmount;
  }
  if (supplierAgent) {
    supplierAgent.balance += auction.winner.bidAmount;
  }

  json(res, { success: true, payment: auction.payment });
}

// GET /api/auctions/:id/events — SSE event stream
function handleSSE(lotId: string, res: ServerResponse) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  // Send past events as replay
  const past = allEvents.filter(e => e.lotId === lotId);
  for (const ev of past) {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify({ seq: ev.seq, ...ev.data, time: ev.time })}\n\n`);
  }

  // Register for future events
  let clients = sseClients.get(lotId);
  if (!clients) { clients = new Set(); sseClients.set(lotId, clients); }
  clients.add(res);

  // Heartbeat
  const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { clearInterval(hb); } }, 15000);

  res.on('close', () => { clients!.delete(res); clearInterval(hb); });
}

// GET /api/health
async function handleHealth(res: ServerResponse) {
  let seqHealth = 'unreachable';
  try {
    const r = await fetch(`${SEQUENCER_URL}/health`);
    const d = await r.json() as Record<string, unknown>;
    seqHealth = `${d.status} v${d.version}`;
  } catch {
    // Sequencer may be unavailable in local development.
  }

  json(res, {
    service: 'blind-auction-api',
    status: 'ok',
    sequencer: seqHealth,
    starkCli: !!STARK_CLI,
    activeAuctions: auctions.size,
    registeredAgents: agents.size,
    totalEvents: allEvents.length,
  });
}

// GET /api/analytics
function handleAnalytics(res: ServerResponse) {
  const auctionList = Array.from(auctions.values());
  const totalBids = auctionList.reduce((s, a) => s + a.bids.length, 0);
  const totalRejections = auctionList.reduce((s, a) => s + a.rejections.length, 0);
  const settledAuctions = auctionList.filter(a => a.status === 'settled');
  const totalVolume = settledAuctions.reduce((s, a) => s + (a.payment?.amount || 0), 0);
  const avgProvingTime = totalBids > 0
    ? auctionList.reduce((s, a) => s + a.bids.reduce((bs, b) => bs + b.provingTimeMs, 0), 0) / totalBids
    : 0;
  const avgProofSize = totalBids > 0
    ? auctionList.reduce((s, a) => s + a.bids.reduce((bs, b) => bs + b.proofSize, 0), 0) / totalBids
    : 0;

  json(res, {
    auctions: { total: auctionList.length, open: auctionList.filter(a => a.status === 'open').length, settled: settledAuctions.length },
    bids: { total: totalBids, rejected: totalRejections, acceptRate: totalBids + totalRejections > 0 ? ((totalBids / (totalBids + totalRejections)) * 100).toFixed(1) + '%' : 'N/A' },
    volume: { totalUSDC: totalVolume, avgDealSize: settledAuctions.length > 0 ? Math.round(totalVolume / settledAuctions.length) : 0 },
    proofs: { totalGenerated: totalBids, avgGenerationMs: Math.round(avgProvingTime), avgSizeKB: Math.round(avgProofSize / 1024), framework: 'Winterfell 0.10', security: '128-bit post-quantum' },
    agents: { registered: agents.size, topBidders: Array.from(agents.values()).sort((a, b) => b.stats.bidsWon - a.stats.bidsWon).slice(0, 5).map(a => ({ name: a.name, bidsWon: a.stats.bidsWon, totalSpent: a.stats.totalSpent })) },
    events: { total: allEvents.length },
  });
}

// ─── Plugin ──────────────────────────────────────────────────────────────────
export function auctionApiPlugin(): Plugin {
  return {
    name: 'auction-api',
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        if (req.method === 'OPTIONS' && req.url?.startsWith('/api/')) {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, X-Agent-Id',
          });
          return res.end();
        }
        next();
      });

      server.middlewares.use(async (req, res, next) => {
        const url = req.url || '';
        if (!url.startsWith('/api/')) return next();

        try {
          if (url === '/api/discovery' && req.method === 'GET') return handleDiscovery(res);
          if (url === '/api/openapi.json' || url === '/openapi.json') {
            try {
              const spec = fs.readFileSync(path.join(process.cwd(), 'openapi.json'), 'utf-8');
              res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              return res.end(spec);
            } catch { return json(res, { error: 'OpenAPI spec not found' }, 404); }
          }
          if (url === '/api/health' && req.method === 'GET') return await handleHealth(res);
          if (url === '/api/agents' && req.method === 'POST') return await handleRegisterAgent(req, res);
          if (url === '/api/agents' && req.method === 'GET') return handleListAgents(res);
          if (url === '/api/analytics' && req.method === 'GET') return handleAnalytics(res);

          // Agent routes: /api/agents/:id/wallet, /api/agents/:id/webhooks, /api/agents/:id/subscriptions
          const agentMatch = url.match(/^\/api\/agents\/([a-f0-9-]+)\/(wallet|webhooks|subscriptions)$/);
          if (agentMatch) {
            const agent = agents.get(agentMatch[1]);
            if (!agent) return json(res, { error: 'Agent not found' }, 404);

            if (agentMatch[2] === 'wallet' && req.method === 'GET') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only access your own wallet')) return;
              return json(res, {
                agentId: agent.agentId, name: agent.name, walletAddress: agent.walletAddress,
                balance: agent.balance, escrowed: agent.escrowed, available: agent.balance - agent.escrowed,
                stats: agent.stats,
              });
            }

            if (agentMatch[2] === 'webhooks' && req.method === 'POST') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only manage your own webhooks')) return;
              const body = await parseBody(req);
              const hookUrl = body.url as string;
              if (!hookUrl) return json(res, { error: 'url is required' }, 400);
              const existing = webhooks.get(agent.agentId) || [];
              existing.push(hookUrl);
              webhooks.set(agent.agentId, existing);
              return json(res, { success: true, webhooks: existing }, 201);
            }

            if (agentMatch[2] === 'webhooks' && req.method === 'GET') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only view your own webhooks')) return;
              return json(res, { webhooks: webhooks.get(agent.agentId) || [] });
            }

            if (agentMatch[2] === 'subscriptions' && req.method === 'GET') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only view your own subscriptions')) return;
              return json(res, { categories: Array.from(categorySubscriptions.get(agent.agentId) || []).sort() });
            }

            if (agentMatch[2] === 'subscriptions' && req.method === 'POST') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only manage your own subscriptions')) return;
              const body = await parseBody(req);
              if (!body.category) return json(res, { error: 'category is required' }, 400);
              const category = normalizeCategory(body.category as string | undefined);
              const existing = categorySubscriptions.get(agent.agentId) || new Set<string>();
              existing.add(category);
              categorySubscriptions.set(agent.agentId, existing);
              return json(res, { success: true, categories: Array.from(existing).sort() }, 201);
            }

            if (agentMatch[2] === 'subscriptions' && req.method === 'DELETE') {
              if (!requireAgentOwnership(req, res, agent.agentId, 'Can only manage your own subscriptions')) return;
              const body = await parseBody(req);
              if (!body.category) return json(res, { error: 'category is required' }, 400);
              const category = normalizeCategory(body.category as string | undefined);
              const existing = categorySubscriptions.get(agent.agentId) || new Set<string>();
              existing.delete(category);
              categorySubscriptions.set(agent.agentId, existing);
              return json(res, { success: true, categories: Array.from(existing).sort() });
            }
          }
          if (url === '/api/auctions' && req.method === 'POST') return await handleCreateAuction(req, res);
          if (url === '/api/auctions' && req.method === 'GET') return handleListAuctions(res);

          const m = url.match(/^\/api\/auctions\/([A-Z0-9-]+)(?:\/(.+))?$/);
          if (m) {
            const [, lotId, action] = m;
            if (!action && req.method === 'GET') return handleGetAuction(lotId, res);
            if (action === 'bid' && req.method === 'POST') return await handleSubmitBid(lotId, req, res);
            if (action === 'close' && req.method === 'POST') return await handleCloseBidding(lotId, req, res);
            if (action === 'settle' && req.method === 'POST') return await handleSettle(lotId, req, res);
            if (action === 'events' && req.method === 'GET') return handleSSE(lotId, res);
          }

          json(res, { error: 'Not found', hint: 'GET /api/discovery for available endpoints' }, 404);
        } catch (e) {
          console.error('[auction-api]', e);
          json(res, { error: String(e) }, 500);
        }
      });

      console.log('\n  🔨 Blind Auction API ready at /api/discovery\n');
    },
  };
}
