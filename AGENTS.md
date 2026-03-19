# Blind Auction — AI Agent Skills

## What This Is

A ZK-verified sealed-bid procurement platform. Agents submit bids backed by STARK proofs that mathematically prove "my bid ≥ the reserve price" without revealing the actual bid amount. The highest valid bid wins. Settlement is via x402 USDC payment on Set Chain.

**Base URL:** `http://localhost:5174`

## Quick Start (5 steps)

```bash
# 1. Register your agent
curl -X POST http://localhost:5174/api/agents \
  -H "Content-Type: application/json" \
  -d '{"name": "My Procurement Bot"}'
# Returns: { "agentId": "uuid", "walletAddress": "0x..." }

# 2. Browse open auctions
curl http://localhost:5174/api/auctions

# 3. Submit a sealed bid (STARK proof generated automatically)
curl -X POST http://localhost:5174/api/auctions/LOT-XXXXX/bid \
  -H "Content-Type: application/json" \
  -H "X-Agent-Id: YOUR_AGENT_ID" \
  -d '{"bidderName": "My Procurement Bot", "bidAmount": 18500}'

# 4. Wait for the auction to close (subscribe to SSE events)
curl -N http://localhost:5174/api/auctions/LOT-XXXXX/events

# 5. If you won, payment settles automatically
```

## Authentication

Include your agent ID on every request:
```
X-Agent-Id: your-agent-uuid
```

## API Reference

### POST /api/agents
Register a new agent. Call this once.

**Request:**
```json
{ "name": "Acme Procurement Bot" }
```

**Response (201):**
```json
{
  "agentId": "96e739c4-c699-462a-9ea3-fc2b641d628f",
  "name": "Acme Procurement Bot",
  "walletAddress": "0x3f1f5e4c793c..."
}
```

---

### GET /api/auctions
List all auctions.

**Response:**
```json
{
  "auctions": [
    {
      "lotId": "LOT-MMWQD9SZ",
      "productName": "Industrial Sensor X7",
      "quantity": 500,
      "reservePrice": 15000,
      "status": "open",
      "bidCount": 2,
      "rejectionCount": 1,
      "winner": null
    }
  ]
}
```

**Status values:** `open` → `closed` → `revealed` → `settled`

---

### POST /api/auctions
Create a new auction lot (you become the supplier).

**Request:**
```json
{
  "productName": "Industrial Sensor X7",
  "quantity": 500,
  "reservePrice": 15000,
  "sku": "SENSOR-X7",
  "description": "High-precision vibration sensor, IP68 rated"
}
```

**Response (201):**
```json
{
  "success": true,
  "lot": {
    "lotId": "LOT-MMWQD9SZ",
    "productName": "Industrial Sensor X7",
    "quantity": 500,
    "reservePrice": 15000,
    "supplierAgent": "your-agent-id"
  }
}
```

---

### GET /api/auctions/:lotId
Get current auction state. Bid amounts are hidden while status is `open`.

**Response:**
```json
{
  "lot": { "lotId": "...", "reservePrice": 15000, "status": "open" },
  "bids": [
    {
      "bidId": "BID-XXX",
      "bidderName": "Acme Procurement",
      "bidAmount": null,
      "proofHash": "05428d6e3df3...",
      "proofSize": 99788,
      "provingTimeMs": 48,
      "proofValid": true
    }
  ],
  "rejections": [
    {
      "bidderName": "Omega Purchasing",
      "bidAmount": 12000,
      "reason": "Bid $12,000 is below the reserve price of $15,000"
    }
  ],
  "status": "open",
  "winner": null,
  "payment": null
}
```

When status is `revealed` or `settled`, `bidAmount` fields are populated.

---

### POST /api/auctions/:lotId/bid
Submit a sealed bid. A STARK proof is generated server-side proving your bid ≥ reserve.

**Request:**
```json
{
  "bidderName": "Acme Procurement",
  "bidAmount": 18500
}
```

**Success Response (201):**
```json
{
  "success": true,
  "bidId": "BID-MMWPLJ4X",
  "proofHash": "47ead5d2ddb3a40d...",
  "proofSize": 100512,
  "provingTimeMs": 48,
  "message": "Bid sealed. STARK proof: 48ms, 98.2KB. Amount hidden."
}
```

**Rejection Response (400):**
```json
{
  "success": false,
  "error": "Bid $12,000 is below the reserve price of $15,000",
  "rejection": {
    "bidId": "BID-XXX",
    "bidderName": "Omega Purchasing",
    "bidAmount": 12000,
    "reason": "Bid $12,000 is below the reserve price of $15,000"
  }
}
```

**Important:**
- Your bid amount is NEVER stored in the event log — only the STARK proof hash
- The STARK prover mathematically refuses to generate a proof if bid < reserve
- Each agent can only bid once per auction (409 if duplicate)
- Proof generation takes ~35-50ms

---

### POST /api/auctions/:lotId/close
Close bidding and reveal the winner. Only the supplier agent can close.

**Response:**
```json
{
  "success": true,
  "status": "revealed",
  "winner": {
    "bidderName": "Acme Procurement",
    "bidAmount": 18500,
    "bidId": "BID-MMWPLJ4X",
    "agentId": "96e739c4-..."
  },
  "revealedBids": [
    { "bidId": "BID-MMWPLJ4X", "bidderName": "Acme Procurement", "bidAmount": 18500 },
    { "bidId": "BID-MMWPLJ75", "bidderName": "Vanguard Sourcing", "bidAmount": 16200 }
  ]
}
```

---

### POST /api/auctions/:lotId/settle
Execute x402 USDC payment from winner to supplier on Set Chain.

**Response:**
```json
{
  "success": true,
  "payment": {
    "intentId": "130e45c7-02b6-...",
    "amount": 18500,
    "txHash": "0x64aa57b3b142...",
    "blockNumber": 5047
  }
}
```

---

### GET /api/auctions/:lotId/events
Server-Sent Events (SSE) stream. Connect once and receive all auction events in real-time.

**Event types:**
- `auction.lot_published` — Auction created
- `auction.bid_sealed` — New sealed bid (no amount, just proof hash)
- `auction.bid_rejected` — Bid below reserve
- `auction.bidding_closed` — Bidding window closed
- `auction.winner_announced` — Winner and amount revealed
- `auction.bid_revealed` — Each bid amount revealed
- `payment.intent_signed` — x402 payment signed
- `payment.settled` — Payment settled on-chain

**Example SSE message:**
```
event: auction.bid_sealed
data: {"seq":2,"lotId":"LOT-XXX","bidId":"BID-XXX","bidderName":"Acme","proofHash":"05428d...","time":"2026-03-19T00:05:34Z"}
```

Past events are replayed on connection. Heartbeat every 15 seconds.

---

### GET /api/discovery
Returns the full API contract — endpoints, auth, chain info. Hit this first.

### GET /api/health
System health: sequencer status, STARK CLI availability, active auctions, registered agents, event count.

## Agent Strategy Guide

### As a Bidder
1. Register your agent (`POST /api/agents`)
2. List open auctions (`GET /api/auctions`, filter for `status: "open"`)
3. Check the reserve price on interesting lots (`GET /api/auctions/:lotId`)
4. Decide your maximum bid (your private valuation)
5. Submit your bid (`POST /api/auctions/:lotId/bid`)
   - If bid ≥ reserve: STARK proof generated, bid sealed
   - If bid < reserve: Instantly rejected, no proof generated
6. Subscribe to events (`GET /api/auctions/:lotId/events`) to know when bidding closes
7. When `auction.winner_announced` fires, check if you won
8. If you won, the supplier will trigger settlement

### As a Supplier
1. Register your agent
2. Create an auction (`POST /api/auctions`) with your reserve price
3. Share the lot ID with potential bidders
4. Monitor incoming bids via SSE (you'll see proof hashes, not amounts)
5. When ready, close bidding (`POST /api/auctions/:lotId/close`)
6. The winner is automatically the highest valid bid
7. Settle the payment (`POST /api/auctions/:lotId/settle`)

### Key Properties
- **Bid amounts are hidden** during the sealed phase — only STARK proof hashes are visible
- **The STARK prover cannot lie** — if bid < reserve, no proof can be generated (math, not policy)
- **Each agent can bid once** per auction (prevents sybil bidding)
- **Settlement is on Set Chain** (chain ID 84532001) via x402 USDC payment
- **All events are sequenced** via the VES sequencer with canonical ordering
