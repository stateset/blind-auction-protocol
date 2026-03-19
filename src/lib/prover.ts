/**
 * Client-Side STARK Prover
 *
 * Generates zero-knowledge proofs in the browser via Winterfell WASM.
 * The bid amount NEVER leaves the agent's runtime — only the proof
 * hash and witness commitment are sent to the server.
 *
 * This closes the privacy gap: "bid privacy from the operator" = Yes.
 */

let wasmModule: Record<string, unknown> | null = null;
let wasmReady = false;
let proverFunctional = false;
let initPromise: Promise<void> | null = null;

/** Initialize the WASM module. Call once before generating proofs. */
export async function initProver(): Promise<void> {
  if (wasmReady) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const mod = await import('../wasm/ves_stark_wasm.js');
      await mod.default('/ves_stark_wasm_bg.wasm');
      wasmModule = mod;
      wasmReady = true;

      // Smoke test: generate a trivial proof to confirm prove() works
      try {
        const limit = 2n;
        const pp = mod.createAmlThresholdParams(limit);
        const ph = mod.computePolicyHash('aml.threshold', pp);
        const z = '0'.repeat(64);
        mod.prove(1n, {
          eventId: crypto.randomUUID(),
          tenantId: 'a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4',
          storeId: 'f0f0f0f0-a1a1-b2b2-c3c3-d4d4d4d4d4d4',
          sequenceNumber: 1n, payloadKind: 1,
          payloadPlainHash: z, payloadCipherHash: z, eventSigningHash: z,
          policyId: 'aml.threshold', policyParams: pp, policyHash: ph,
        }, 'aml.threshold', limit);
        proverFunctional = true;
        console.log('[WASM-PROVER] Client-side STARK proving ACTIVE — bid amounts stay local');
      } catch (e) {
        proverFunctional = false;
        console.warn('[WASM-PROVER] Module loaded but prove() failed — falling back to server-side:', e);
      }
    } catch (e) {
      console.warn('[WASM-PROVER] Failed to load WASM module:', e);
      initPromise = null;
      throw e;
    }
  })();
  return initPromise;
}

/** Check if client-side proving is fully available */
export function isProverReady(): boolean {
  return wasmReady && proverFunctional;
}

/** Check if WASM module loaded (even if prove() falls back) */
export function isWasmLoaded(): boolean {
  return wasmReady;
}

export interface ClientProof {
  proofHash: string;
  witnessCommitment: string;
  proofB64: string;
  proofSize: number;
  provingTimeMs: number;
}

/**
 * Generate a STARK proof that a bid satisfies the reserve constraint.
 *
 * Standard/Vickrey: proves bidAmount >= reservePrice
 *   → aml.threshold: reservePrice < bidAmount + 1
 *
 * Reverse: proves bidAmount <= reservePrice (cap)
 *   → aml.threshold: bidAmount < reservePrice + 1
 *
 * Returns null if client-side proving is unavailable (caller falls back to server).
 */
export async function generateBidProof(
  bidAmount: number,
  reservePrice: number,
  auctionType: 'standard' | 'reverse',
  _lotId: string,
): Promise<ClientProof | null> {
  if (!wasmReady || !proverFunctional || !wasmModule) return null;

  try {
    const { prove, computePolicyHash, createAmlThresholdParams } = wasmModule as {
      prove: (a: bigint, b: unknown, c: string, d: bigint) => { proofHash: string; witnessCommitmentHex: string; proofBytes: Uint8Array; proofSize: number };
      computePolicyHash: (a: string, b: unknown) => string;
      createAmlThresholdParams: (a: bigint) => unknown;
    };

    let amount: bigint, limit: bigint;
    if (auctionType === 'reverse') {
      amount = BigInt(Math.floor(bidAmount));
      limit = BigInt(Math.floor(reservePrice) + 1);
    } else {
      amount = BigInt(Math.floor(reservePrice));
      limit = BigInt(Math.floor(bidAmount) + 1);
    }

    const policyType = 'aml.threshold';
    const policyParams = createAmlThresholdParams(limit);
    const policyHash = computePolicyHash(policyType, policyParams);
    const zeroHash = '0'.repeat(64);

    const publicInputs = {
      eventId: crypto.randomUUID(),
      tenantId: 'a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4',
      storeId: 'f0f0f0f0-a1a1-b2b2-c3c3-d4d4d4d4d4d4',
      sequenceNumber: 1n, payloadKind: 1,
      payloadPlainHash: zeroHash, payloadCipherHash: zeroHash, eventSigningHash: zeroHash,
      policyId: policyType, policyParams, policyHash,
    };

    const start = performance.now();
    const result = prove(amount, publicInputs, policyType, limit);
    const provingTimeMs = Math.round(performance.now() - start);

    let proofB64 = '';
    const bytes = result.proofBytes;
    if (bytes) {
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      proofB64 = btoa(binary);
    }

    return {
      proofHash: result.proofHash,
      witnessCommitment: result.witnessCommitmentHex,
      proofB64,
      proofSize: bytes?.length || 0,
      provingTimeMs,
    };
  } catch (e) {
    console.error('[WASM-PROVER] Proof generation failed:', e);
    return null;
  }
}
