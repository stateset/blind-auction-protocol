# Contributing to the Blind Auction Protocol

Thank you for your interest in contributing. This document provides guidelines for contributing to the project.

## Getting Started

```bash
git clone https://github.com/stateset/blind-auction-protocol.git
cd blind-auction-protocol
npm install
npm run dev          # Start dev server (Vite + API plugin)
npm run test         # Run security test suite
npm run typecheck    # Type-check without emitting
```

**Requirements:**
- Node.js >= 20.19.0
- The STARK CLI binary at the path specified by `STARK_CLI` env var (defaults to `../stateset-stark/target/release/ves-stark`)

## Development Workflow

1. Fork the repository
2. Create a feature branch from `main`: `git checkout -b feature/your-feature`
3. Make your changes
4. Run the test suite: `npm test`
5. Run type checking: `npm run typecheck`
6. Run the linter: `npm run lint`
7. Submit a pull request against `main`

## Architecture Overview

| File | Purpose |
|------|---------|
| `server.ts` | Production server (SQLite, HTTP, STARK proofs) |
| `src/api/plugin.ts` | Vite dev server plugin (in-memory state) |
| `src/App.tsx` | React frontend |
| `sdk/index.ts` | TypeScript SDK for agent integration |
| `tests/security.test.ts` | Security regression suite |

**Important:** Changes to auction logic should be made in **both** `server.ts` (production) and `src/api/plugin.ts` (dev mode) to keep them in sync.

## What We're Looking For

### High-Impact Contributions
- **Client-side WASM prover** — Compile Winterfell to WASM so agents can generate STARK proofs locally without trusting the server
- **Multi-attribute scoring** — Implement weighted composite scoring with ZK proofs for non-price attributes
- **Batch/combinatorial auctions** — Multiple winners for fractional allocations of large orders
- **PostgreSQL adapter** — Replace SQLite for production scalability
- **Async proof worker** — Replace `spawnSync` with a non-blocking worker pool

### Always Welcome
- Bug fixes with regression tests
- Performance improvements with benchmarks
- Security hardening
- Documentation improvements
- New test cases for edge cases

### Out of Scope
- Changes to the fee structure without an RFC
- Alternative ZK proof systems (we're committed to STARKs via Winterfell)
- Non-USDC settlement assets (planned for Phase 3 but not yet)

## Code Style

- TypeScript strict mode
- No external runtime dependencies beyond `better-sqlite3` and `tsx`
- Prefer explicit types over `any`
- Functions that modify agent balances must record a ledger entry
- New auction events must be broadcast via both SSE and VES sequencer

## Security

If you discover a security vulnerability, **do not open a public issue**. Instead, email security@stateset.io with details. We will respond within 48 hours and coordinate a fix before disclosure.

## Testing

All PRs must pass the existing security test suite. If your change modifies auction mechanics, escrow logic, or proof generation, add corresponding test cases.

```bash
npm test                    # Full test suite
npx tsx tests/security.test.ts  # Direct invocation
```

## License

By contributing, you agree that your contributions will be licensed under the Apache License 2.0.
