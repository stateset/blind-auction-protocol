/**
 * Example: AI Agent participates in a blind auction
 *
 * This is what an agent developer writes. Five lines to go from
 * zero to submitting a STARK-verified sealed bid.
 */

import { AuctionClient } from './index';

async function main() {
  const client = new AuctionClient('http://localhost:5174');

  // 1. Register (one-time)
  const agent = await client.register('ProcureBot 5000');
  console.log(`Registered: ${agent.name} ($${agent.balance.toLocaleString()} USDC)`);

  // 2. Browse open auctions
  const openAuctions = await client.listAuctions({ status: 'open' });
  console.log(`Found ${openAuctions.length} open auctions`);

  if (openAuctions.length === 0) {
    // Create one if none exist
    const lot = await client.createAuction({
      productName: 'Server Rack 42U',
      quantity: 10,
      reservePrice: 5000,
      auctionType: 'standard',
      durationMinutes: 5,
    });
    console.log(`Created auction: ${lot.lotId}`);
  }

  // 3. Bid on the first open auction
  const auctions = await client.listAuctions({ status: 'open' });
  if (auctions.length > 0) {
    const target = auctions[0];
    console.log(`Bidding on ${target.productName} (reserve: $${target.reservePrice.toLocaleString()})`);

    const bid = await client.bid(target.lotId, target.reservePrice * 1.2); // 20% above reserve
    if (bid.success) {
      console.log(`Bid sealed! STARK proof: ${bid.provingTimeMs}ms, ${((bid.proofSize || 0) / 1024).toFixed(1)}KB`);
      console.log(`Proof hash: ${bid.proofHash}`);
    } else {
      console.log(`Bid rejected: ${bid.error}`);
    }
  }

  // 4. Check wallet
  const wallet = await client.wallet();
  console.log(`Wallet: $${wallet.available.toLocaleString()} available, $${wallet.escrowed.toLocaleString()} escrowed`);

  // 5. Subscribe to events
  if (auctions.length > 0) {
    const unsubscribe = client.subscribe(auctions[0].lotId, (event) => {
      console.log(`[SSE] ${event.type}:`, JSON.stringify(event.data).slice(0, 80));
    });

    // Listen for 10 seconds
    await new Promise(resolve => setTimeout(resolve, 10000));
    unsubscribe();
  }
}

main().catch(console.error);
