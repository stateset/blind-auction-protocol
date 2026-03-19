/* tslint:disable */
/* eslint-disable */

export function computePolicyHash(policy_id: string, policy_params: any): string;

export function createAgentAuthorizationParams(max_total: bigint, intent_hash: string): any;

export function createAmlThresholdParams(threshold: bigint): any;

export function createOrderTotalCapParams(cap: bigint): any;

export function createPayloadAmountBinding(public_inputs: any, amount: bigint): any;

export function prove(amount: bigint, public_inputs: any, policy_type: string, policy_limit: bigint): any;

export function start(): void;

export function verifyHex(proof_bytes: Uint8Array, public_inputs: any, witness_commitment_hex: string): any;

export function verifyWithAmountBinding(proof_bytes: Uint8Array, public_inputs: any, amount_binding: any): any;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly start: () => void;
    readonly prove: (a: bigint, b: any, c: number, d: number, e: bigint) => [number, number, number];
    readonly verifyHex: (a: number, b: number, c: any, d: number, e: number) => [number, number, number];
    readonly verifyWithAmountBinding: (a: number, b: number, c: any, d: any) => [number, number, number];
    readonly computePolicyHash: (a: number, b: number, c: any) => [number, number, number, number];
    readonly createAmlThresholdParams: (a: bigint) => [number, number, number];
    readonly createOrderTotalCapParams: (a: bigint) => [number, number, number];
    readonly createAgentAuthorizationParams: (a: bigint, b: number, c: number) => [number, number, number];
    readonly createPayloadAmountBinding: (a: any, b: bigint) => [number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
