export interface AuctionLot {
  lotId: string;
  sku: string;
  productName: string;
  description: string;
  quantity: number;
  reservePrice: number;
  category?: string;
  startsAt?: string | null;
  endsAt?: string | null;
  createdAt: string;
}

export interface SealedBid {
  bidId: string;
  bidderName: string;
  bidAmount: number | null;    // null while sealed
  proofHash: string;
  proofSize: number;
  provingTimeMs: number;
  witnessCommitment: string;
  proofValid: boolean;
  sealedAt: string;
}

export interface RejectedBid {
  bidId: string;
  bidderName: string;
  bidAmount: number;
  reason: string;
  rejectedAt: string;
}

export interface AuctionState {
  lot: AuctionLot;
  bids: SealedBid[];
  rejections: RejectedBid[];
  status: 'scheduled' | 'open' | 'closed' | 'revealed' | 'settled';
  winner?: { bidderName: string; bidAmount: number; bidId: string };
  payment?: { intentId: string; amount: number; txHash: string; blockNumber: number };
  events: VesEvent[];
}

export interface VesEvent {
  sequenceNumber: number;
  entityType: string;
  eventType: string;
  sourceAgent: string;
  createdAt: string;
  payload?: Record<string, unknown>;
}

export interface ProofResult {
  success: boolean;
  proofHash?: string;
  proofSize?: number;
  provingTimeMs?: number;
  witnessCommitment?: string;
  error?: string;
}

export interface PaymentIntent {
  intentId: string;
  payerName: string;
  amount: number;
  amountDisplay: string;
  txHash: string;
  blockNumber: number;
}
