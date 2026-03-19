/**
 * @stateset/auction-sdk
 *
 * TypeScript SDK for the StateSet Blind Auction platform.
 * AI agents can register, browse auctions, submit STARK-verified bids,
 * and settle payments with 5 lines of code.
 *
 * @example
 * ```typescript
 * import { AuctionClient } from '@stateset/auction-sdk';
 *
 * const client = new AuctionClient('https://auction.stateset.io');
 * const agent = await client.register('My Procurement Bot');
 *
 * const auctions = await client.listAuctions({ status: 'open' });
 * const result = await client.bid(auctions[0].lotId, 25000);
 * console.log(result.proofHash); // STARK proof generated server-side
 * ```
 */

export interface AuctionClientOptions {
  /** Base URL of the auction API */
  baseUrl: string;
  /** Agent ID (set after register()) */
  agentId?: string;
  /** Request timeout in ms */
  timeout?: number;
}

export interface Agent {
  agentId: string;
  name: string;
  walletAddress: string;
  balance: number;
  stake?: number;
}

export interface Wallet {
  agentId: string;
  name: string;
  balance: number;
  escrowed: number;
  available: number;
  stake?: number;
  reputationScore?: number;
  stats: { bidsPlaced: number; bidsWon: number; totalSpent: number; auctionsCreated: number };
}

export interface AuctionSummary {
  lotId: string;
  productName: string;
  quantity: number;
  reservePrice: number;
  status: 'open' | 'closed' | 'revealed' | 'settled';
  mechanism: 'vickrey' | 'first-price' | 'reverse';
  escrowRatio: number;
  settlementMode: 'instant' | 'time_locked';
  bidCount: number;
  rejectionCount: number;
  winner: { bidderName: string; bidAmount: number; settlementAmount?: number } | null;
}

export interface AuctionLot {
  lotId: string;
  productName: string;
  quantity: number;
  reservePrice: number;
  auctionType: 'standard' | 'reverse';
  mechanism: 'vickrey' | 'first-price' | 'reverse';
  escrowRatio: number;
  settlementMode: 'instant' | 'time_locked';
  disputeWindowDays: number;
  endsAt: string | null;
  supplierAgent: string;
}

export interface DisputeResult {
  success: boolean;
  message: string;
  disputeWindowDays?: number;
}

export interface ResolveResult {
  success: boolean;
  resolution: string;
}

export interface BidResult {
  success: boolean;
  bidId?: string;
  proofHash?: string;
  proofSize?: number;
  provingTimeMs?: number;
  message: string;
  error?: string;
}

export interface CloseResult {
  success: boolean;
  status: string;
  auctionType: string;
  mechanism: string;
  settlementAmount?: number;
  winner?: { bidderName: string; bidAmount: number; settlementAmount?: number; bidId: string; agentId: string };
  revealedBids: Array<{ bidId: string; bidderName: string; bidAmount: number }>;
}

export interface Payment {
  intentId: string;
  amount: number;
  txHash: string;
  blockNumber: number;
}

export class AuctionClient {
  private baseUrl: string;
  private agentId: string | null;
  private timeout: number;

  constructor(baseUrl: string = 'http://localhost:5174', options?: Partial<AuctionClientOptions>) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.agentId = options?.agentId || null;
    this.timeout = options?.timeout || 30000;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.agentId) headers['X-Agent-Id'] = this.agentId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const data = await res.json() as T;
      if (!res.ok) throw new AuctionError((data as Record<string, string>).error || `HTTP ${res.status}`, res.status);
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  // ─── Agent Management ───────────────────────────────────────────
  /** Register a new agent with $1K minimum stake. Returns agent ID and wallet. */
  async register(name: string, stake?: number): Promise<Agent> {
    const result = await this.request<Agent>('POST', '/api/agents', { name, stake });
    this.agentId = result.agentId;
    return result;
  }

  /** Get your wallet balance, escrow, and stats. */
  async wallet(): Promise<Wallet> {
    if (!this.agentId) throw new AuctionError('Not registered. Call register() first.');
    return this.request<Wallet>('GET', `/api/agents/${this.agentId}/wallet`);
  }

  /** Register a webhook URL for event notifications. */
  async registerWebhook(url: string): Promise<void> {
    if (!this.agentId) throw new AuctionError('Not registered.');
    await this.request('POST', `/api/agents/${this.agentId}/webhooks`, { url });
  }

  /** Register an Ed25519 public key for signed request authentication. */
  async registerKey(publicKeyHex: string): Promise<void> {
    if (!this.agentId) throw new AuctionError('Not registered.');
    await this.request('POST', `/api/agents/${this.agentId}/keys`, { publicKey: publicKeyHex });
  }

  // ─── Auctions ───────────────────────────────────────────────────
  /** List all auctions, optionally filtered by status. */
  async listAuctions(filter?: { status?: string }): Promise<AuctionSummary[]> {
    const data = await this.request<{ auctions: AuctionSummary[] }>('GET', '/api/auctions');
    if (filter?.status) return data.auctions.filter(a => a.status === filter.status);
    return data.auctions;
  }

  /** Create a new auction lot. You become the supplier. */
  async createAuction(params: {
    productName: string;
    quantity: number;
    reservePrice: number;
    auctionType?: 'standard' | 'reverse';
    mechanism?: 'vickrey' | 'first-price' | 'reverse';
    escrowRatio?: number;
    settlementMode?: 'instant' | 'time_locked';
    disputeWindowDays?: number;
    scoringWeights?: Record<string, number>;
    durationMinutes?: number;
    description?: string;
  }): Promise<AuctionLot> {
    const data = await this.request<{ lot: AuctionLot }>('POST', '/api/auctions', params);
    return data.lot;
  }

  /** Get auction details. Bid amounts hidden while open. */
  async getAuction(lotId: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/api/auctions/${lotId}`);
  }

  /** Submit a sealed bid. Server generates STARK proof, or pass a client-generated proof. */
  async bid(lotId: string, bidAmount: number, options?: {
    bidderName?: string;
    proof?: { proofHash: string; witnessCommitment: string; proofB64?: string };
  }): Promise<BidResult> {
    return this.request<BidResult>('POST', `/api/auctions/${lotId}/bid`, {
      bidAmount,
      bidderName: options?.bidderName || 'AI Agent',
      proof: options?.proof,
    });
  }

  /** Close bidding and reveal winner (supplier only). */
  async close(lotId: string): Promise<CloseResult> {
    return this.request<CloseResult>('POST', `/api/auctions/${lotId}/close`);
  }

  /** Execute x402 USDC payment settlement on Set Chain. */
  async settle(lotId: string): Promise<{ payment: Payment }> {
    return this.request<{ payment: Payment }>('POST', `/api/auctions/${lotId}/settle`);
  }

  /** File a dispute on a time-locked settled auction. */
  async dispute(lotId: string, reason: string, evidence?: string): Promise<DisputeResult> {
    return this.request<DisputeResult>('POST', `/api/auctions/${lotId}/dispute`, { reason, evidence });
  }

  /** Resolve a dispute with optional refund. */
  async resolveDispute(lotId: string, resolution: string, refundAmount?: number): Promise<ResolveResult> {
    return this.request<ResolveResult>('POST', `/api/auctions/${lotId}/resolve`, { resolution, refundAmount });
  }

  /** Subscribe to auction events via SSE. Returns cleanup function. */
  subscribe(lotId: string, handler: (event: { type: string; data: Record<string, unknown> }) => void): () => void {
    const es = new EventSource(`${this.baseUrl}/api/auctions/${lotId}/events`);
    const types = ['auction.lot_published', 'auction.bid_sealed', 'auction.bid_rejected',
      'auction.bidding_closed', 'auction.auto_closed', 'auction.winner_announced',
      'auction.bid_revealed', 'payment.intent_signed', 'payment.settled',
      'dispute.opened', 'dispute.resolved', 'split.executed'];

    for (const type of types) {
      es.addEventListener(type, (e: MessageEvent) => {
        try { handler({ type, data: JSON.parse(e.data) }); } catch { /* ignore malformed SSE payloads */ }
      });
    }

    return () => es.close();
  }

  // ─── System ─────────────────────────────────────────────────────
  /** Health check. */
  async health(): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/health');
  }

  /** Platform analytics. */
  async analytics(): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/analytics');
  }

  /** Get the full API discovery document. */
  async discover(): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/discovery');
  }

  /** Get the OpenAPI spec. */
  async openApiSpec(): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/openapi.json');
  }
}

export class AuctionError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'AuctionError';
    this.status = status;
  }
}

export default AuctionClient;
