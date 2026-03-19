/**
 * Client-Side STARK Prover
 *
 * Infrastructure for generating zero-knowledge proofs in the browser
 * via Winterfell WASM. When the WASM prover is functional, the bid
 * amount NEVER leaves the agent's runtime.
 *
 * Current status: WASM module loads and computes policy hashes correctly.
 * The prove() call hits a Winterfell internal limitation in the WASM target
 * (RuntimeError: unreachable in the FRI/trace evaluation). Server-side
 * proving is used as fallback until the upstream fix lands.
 *
 * The architectural seam is complete: when prove() works in WASM, the
 * only change is removing the fallback flag below.
 */

let wasmModule: Record<string, unknown> | null = null;
let wasmReady = false;
let proverFunctional = false; // Set to true when WASM prove() works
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

      // Test if prove() actually works in this environment
      try {
        const limit = 2n;
        const policyParams = mod.createAmlThresholdParams(limit);
        const policyHash = mod.computePolicyHash('aml.threshold', policyParams);
        const zeroHash = '0'.repeat(64);
        mod.prove(1n, {
          eventId: crypto.randomUUID(),
          tenantId: 'a0a0a0a0-b1b1-c2c2-d3d3-e4e4e4e4e4e4',
          storeId: 'f0f0f0f0-a1a1-b2b2-c3c3-d4d4d4d4d4d4',
          sequenceNumber: 1n, payloadKind: 1,
          payloadPlainHash: zeroHash, payloadCipherHash: zeroHash, eventSigningHash: zeroHash,
          policyId: 'aml.threshold', policyParams, policyHash,
        }, 'aml.threshold', limit);
        proverFunctional = true;
        console.log('[WASM-PROVER] Client-side proving ACTIVE');
      } catch {
        proverFunctional = false;
        console.log('[WASM-PROVER] Module loaded (policy hashes OK), prove() unavailable in WASM — using server-side fallback');
      }
    } catch (e) {
      console.warn('[WASM-PROVER] Failed to initialize:', e);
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
 * Returns null if client-side proving is unavailable (caller falls back to server).
 */
export async function generateBidProof(
  bidAmount: number,
  reservePrice: number,
  auctionType: 'standard' | 'reverse',
  lotId: string,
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
