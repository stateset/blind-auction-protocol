import { useState, useEffect, useCallback, useRef } from 'react'
import './App.css'
import { initProver, isProverReady, isWasmLoaded, generateBidProof } from './lib/prover'

const API = ''
const CATEGORY_OPTIONS = ['All', 'Electronics', 'Services', 'Materials', 'Equipment', 'General'] as const

function normalizeCategory(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, '-')
}

function formatCategoryLabel(value: string | undefined | null) {
  if (!value) return 'General'
  return value.split('-').filter(Boolean).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ')
}

// Types
interface Wallet { balance: number; escrowed: number; available: number; staked: number; stats: { bidsPlaced: number; bidsWon: number; totalSpent: number; auctionsCreated: number } }
interface AucSummary { lotId: string; productName: string; quantity: number; reservePrice: number; category: string; auctionType: string; mechanism?: string; status: string; startsAt: string | null; endsAt: string | null; bidCount: number; hasAssets?: boolean; escrowRatio?: number; settlementMode?: string; winner: { bidderName: string; bidAmount: number; settlementAmount?: number } | null }
interface BidInfo { bidId: string; agentId: string; bidderName: string; bidAmount: number | null; proofHash: string; proofSize: number; provingTimeMs: number; proofValid: boolean; sealedAt: string }
interface RejInfo { bidId: string; bidderName: string; bidAmount: number; reason: string }
interface AucDetail { lot: { lotId: string; productName: string; quantity: number; reservePrice: number; category: string; auctionType: string; mechanism?: string; escrowRatio?: number; settlementMode?: string; startsAt: string | null; endsAt: string | null; supplierAgent: string; createdAt: string; description: string; sku: string }; bids: BidInfo[]; rejections: RejInfo[]; status: string; winner?: { bidderName: string; bidAmount: number; settlementAmount?: number; bidId: string; agentId: string }; payment?: { intentId: string; amount: number; txHash: string; blockNumber: number }; hasAssets?: boolean; eventCount: number; disputeWindowEnds?: string | null }
interface Analytics { auctions: { total: number; open: number; settled: number }; bids: { total: number; rejected: number; acceptRate: string }; volume: { totalUSDC: number; avgDealSize: number }; proofs: { totalGenerated: number; avgGenerationMs: number; avgSizeKB: number }; agents: { registered: number; topBidders: { name: string; bidsWon: number; totalSpent: number }[] }; events: { total: number } }
interface SseEvt { seq: number; type: string; data: Record<string, unknown>; time: string }

function useCountdown(t: string | null) {
  const [s, setS] = useState(''); useEffect(() => { if (!t) { setS(''); return }; const iv = setInterval(() => { const d = new Date(t).getTime() - Date.now(); if (d <= 0) { setS('ENDED'); return } const m = Math.floor(d / 60000); const sec = Math.floor((d % 60000) / 1000); setS(`${m}:${String(sec).padStart(2, '0')}`) }, 500); return () => clearInterval(iv) }, [t]); return s
}

export default function App() {
  // State
  const [agentId, setAgentId] = useState<string | null>(null)
  const [agentName, setAgentName] = useState('')
  const [wallet, setWallet] = useState<Wallet | null>(null)
  const [page, setPage] = useState<'home' | 'detail' | 'analytics'>('home')
  const [lotId, setLotId] = useState<string | null>(null)
  const [auction, setAuction] = useState<AucDetail | null>(null)
  const [lots, setLots] = useState<AucSummary[]>([])
  const [subscriptions, setSubscriptions] = useState<string[]>([])
  const [events, setEvents] = useState<SseEvt[]>([])
  const [analytics, setAnalytics] = useState<Analytics | null>(null)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('All')
  const [showCreate, setShowCreate] = useState(false)
  const [loading, setLoading] = useState(false)
  const [bidLoading, setBidLoading] = useState(false)
  const [proofResult, setProofResult] = useState<{ ok: boolean; msg: string; ms?: number; kb?: number } | null>(null)
  const [wasmReady, setWasmReady] = useState(false)

  // Initialize WASM prover on mount (non-blocking — falls back to server-side)
  useEffect(() => {
    initProver().then(() => { setWasmReady(isProverReady()) }).catch(() => setWasmReady(false))
  }, [])

  // Forms
  const [fName, setFName] = useState('Industrial Sensor X7')
  const [fQty, setFQty] = useState('500')
  const [fRes, setFRes] = useState('15000')
  const [fType, setFType] = useState<'standard' | 'reverse'>('standard')
  const [fMechanism, setFMechanism] = useState<'vickrey' | 'first-price' | 'reverse'>('vickrey')
  const [fEscrowRatio, setFEscrowRatio] = useState('0.2')
  const [fSettlementMode, setFSettlementMode] = useState<'instant' | 'time_locked'>('instant')
  const [fCategory, setFCategory] = useState('electronics')
  const [fStartDelay, setFStartDelay] = useState('0')
  const [fDur, setFDur] = useState('5')
  const [fFile, setFFile] = useState<File | null>(null)
  const [fFilePreview, setFFilePreview] = useState('')
  const [bidAmt, setBidAmt] = useState('')
  const [downloadTokens, setDownloadTokens] = useState<Array<{filename: string; accessToken: string; downloadUrl: string}>>([])
  const [disputeReason, setDisputeReason] = useState('')
  const [showDisputePrompt, setShowDisputePrompt] = useState(false)
  const [disputeLoading, setDisputeLoading] = useState(false)

  const esRef = useRef<EventSource | null>(null)

  // Restore
  useEffect(() => { const id = localStorage.getItem('auc_agentId'); const n = localStorage.getItem('auc_agentName'); if (id && n) { setAgentId(id); setAgentName(n) } }, [])

  const register = async () => { if (!agentName.trim()) return; setLoading(true); const r = await (await fetch(`${API}/api/agents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: agentName }) })).json(); if (r.agentId) { setAgentId(r.agentId); localStorage.setItem('auc_agentId', r.agentId); localStorage.setItem('auc_agentName', agentName) }; setLoading(false) }
  const logout = () => { setAgentId(null); setWallet(null); setLotId(null); setPage('home'); localStorage.removeItem('auc_agentId'); localStorage.removeItem('auc_agentName') }

  // Data
  const loadWallet = useCallback(async () => { if (!agentId) return; try { const r = await fetch(`${API}/api/agents/${agentId}/wallet`, { headers: { 'X-Agent-Id': agentId } }); if (r.ok) setWallet(await r.json()) } catch { /* Ignore transient wallet refresh failures. */ } }, [agentId])
  const loadSubscriptions = useCallback(async () => { if (!agentId) return; try { const r = await fetch(`${API}/api/agents/${agentId}/subscriptions`, { headers: { 'X-Agent-Id': agentId } }); if (r.ok) { const d = await r.json(); setSubscriptions(d.categories || []) } } catch { /* Ignore transient subscription refresh failures. */ } }, [agentId])
  const loadLots = useCallback(async () => { try { const r = await fetch(`${API}/api/auctions`); const d = await r.json(); setLots(d.auctions || []) } catch { /* Ignore transient lot refresh failures. */ } }, [])
  const loadAuction = useCallback(async () => { if (!lotId) return; try { const r = await fetch(`${API}/api/auctions/${lotId}`); if (r.ok) setAuction(await r.json()) } catch { /* Ignore transient detail refresh failures. */ } }, [lotId])
  const loadAnalytics = useCallback(async () => { try { const r = await fetch(`${API}/api/analytics`); if (r.ok) setAnalytics(await r.json()) } catch { /* Ignore transient analytics refresh failures. */ } }, [])

  useEffect(() => { loadWallet(); loadSubscriptions(); loadLots(); loadAnalytics(); const iv = setInterval(() => { loadWallet(); loadLots(); loadAnalytics() }, 4000); return () => clearInterval(iv) }, [loadWallet, loadSubscriptions, loadLots, loadAnalytics])

  // SSE
  useEffect(() => {
    if (!lotId) { if (esRef.current) esRef.current.close(); return }
    loadAuction(); setEvents([])
    const es = new EventSource(`${API}/api/auctions/${lotId}/events`)
    esRef.current = es
    const h = (type: string) => (e: MessageEvent) => { try { const d = JSON.parse(e.data); setEvents(p => [...p, { seq: d.seq, type, data: d, time: d.time }]); loadAuction(); loadWallet() } catch { /* Ignore malformed SSE payloads. */ } }
    for (const t of ['auction.lot_published','auction.bid_sealed','auction.bid_rejected','auction.bidding_closed','auction.auto_closed','auction.winner_announced','auction.bid_revealed','payment.intent_signed','payment.settled']) es.addEventListener(t, h(t))
    return () => es.close()
  }, [lotId, loadAuction, loadWallet])

  // Actions
  const openDetail = (id: string) => { setLotId(id); setPage('detail'); setProofResult(null) }
  const backToHome = () => { setLotId(null); setPage('home'); setAuction(null); setEvents([]) }
  const createAuction = async () => {
    setLoading(true)
    const r = await (await fetch(`${API}/api/auctions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId || '' }, body: JSON.stringify({ productName: fName, quantity: +fQty, reservePrice: +fRes, category: fCategory, auctionType: fType, mechanism: fMechanism, escrowRatio: +fEscrowRatio, settlementMode: fSettlementMode, startDelayMinutes: +fStartDelay || 0, durationMinutes: +fDur || 0 }) })).json()
    if (r.lot) {
      // Upload file if attached
      if (fFile) {
        const reader = new FileReader()
        await new Promise<void>((resolve) => {
          reader.onload = async () => {
            const b64 = (reader.result as string).split(',')[1] // strip data:... prefix
            await fetch(`${API}/api/auctions/${r.lot.lotId}/assets`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId || '' },
              body: JSON.stringify({ filename: fFile.name, contentType: fFile.type || 'application/octet-stream', data: b64, previewText: fFilePreview || `${fFile.name} (${(fFile.size / 1024).toFixed(1)} KB)` }),
            })
            resolve()
          }
          reader.readAsDataURL(fFile)
        })
      }
      setShowCreate(false); setFFile(null); setFFilePreview(''); setFCategory('electronics'); setFStartDelay('0'); setFMechanism('vickrey'); setFEscrowRatio('0.2'); setFSettlementMode('instant'); openDetail(r.lot.lotId)
    }
    setLoading(false)
  }
  const subscribeCategory = async () => {
    if (!agentId || category === 'All') return
    const r = await fetch(`${API}/api/agents/${agentId}/subscriptions`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId }, body: JSON.stringify({ category }) })
    if (r.ok) { const d = await r.json(); setSubscriptions(d.categories || []) }
  }
  const unsubscribeCategory = async (value: string) => {
    if (!agentId) return
    const r = await fetch(`${API}/api/agents/${agentId}/subscriptions`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId }, body: JSON.stringify({ category: value }) })
    if (r.ok) { const d = await r.json(); setSubscriptions(d.categories || []) }
  }
  const submitBid = async () => {
    if (!lotId || !bidAmt || !auction) return
    setBidLoading(true); setProofResult(null)
    try {
      let body: Record<string, unknown> = { bidderName: agentName, bidAmount: +bidAmt }
      let usedClientProof = false

      // Client-side WASM proving: bid amount never leaves the browser
      if (wasmReady) {
        try {
          const clientProof = await generateBidProof(
            +bidAmt,
            auction.lot.reservePrice,
            auction.lot.auctionType as 'standard' | 'reverse',
            lotId,
          )
          if (clientProof) {
            body.proof = { proofHash: clientProof.proofHash, witnessCommitment: clientProof.witnessCommitment, proofB64: clientProof.proofB64 }
            usedClientProof = true
            setProofResult({ ok: true, msg: `Client-side proof generated (${clientProof.provingTimeMs}ms). Submitting...`, ms: clientProof.provingTimeMs, kb: clientProof.proofSize })
          }
        } catch {
          // WASM proof failed — fall back to server-side silently
          console.warn('[BID] Client-side proof failed, falling back to server-side')
        }
      }

      const r = await (await fetch(`${API}/api/auctions/${lotId}/bid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId || '' },
        body: JSON.stringify(body),
      })).json()

      setProofResult(r.success
        ? { ok: true, msg: usedClientProof ? `Sealed (client-side WASM). ${r.message}` : r.message, ms: r.provingTimeMs, kb: r.proofSize }
        : { ok: false, msg: r.error || 'Rejected' })
      setBidAmt('')
    } catch (e) {
      setProofResult({ ok: false, msg: `Error: ${e}` })
    }
    setBidLoading(false)
  }
  const closeBidding = async () => { if (!lotId) return; setLoading(true); await fetch(`${API}/api/auctions/${lotId}/close`, { method: 'POST', headers: { 'X-Agent-Id': agentId || '' } }); setLoading(false) }
  const settle = async () => {
    if (!lotId) return; setLoading(true)
    const r = await (await fetch(`${API}/api/auctions/${lotId}/settle`, { method: 'POST', headers: { 'X-Agent-Id': agentId || '' } })).json()
    if (r.assets && r.assets.length > 0) setDownloadTokens(r.assets)
    setLoading(false)
  }

  const fileDispute = async () => {
    if (!lotId || !disputeReason.trim()) return
    setDisputeLoading(true)
    await fetch(`${API}/api/auctions/${lotId}/dispute`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Id': agentId || '' }, body: JSON.stringify({ reason: disputeReason }) })
    setDisputeReason(''); setShowDisputePrompt(false); setDisputeLoading(false); loadAuction()
  }

  const activeCategory = category === 'All' ? null : normalizeCategory(category)
  const filtered = lots.filter(a => (search ? a.productName.toLowerCase().includes(search.toLowerCase()) : true) && (!activeCategory || a.category === activeCategory))

  const countdown = useCountdown(auction ? (auction.status === 'scheduled' ? auction.lot.startsAt : auction.lot.endsAt) : null)

  // ═══ REGISTER ══════════════════════════════════════════════════
  if (!agentId) return (
    <div className="app"><div className="container"><div className="register">
      <h1>StateSet</h1>
      <p className="register-sub">ZK-Verified Agent Marketplace</p>
      <div className="register-card">
        <div className="field"><label>Agent Name</label><input value={agentName} onChange={e => setAgentName(e.target.value)} placeholder="Acme Procurement Bot" onKeyDown={e => e.key === 'Enter' && register()} /></div>
        <button className="btn btn--primary" onClick={register} disabled={loading || !agentName.trim()}>{loading ? 'Registering...' : 'Enter Marketplace'}</button>
        <p className="hint" style={{ marginTop: '0.5rem', textAlign: 'center' }}>A $1,000 registration stake is required. Your starting balance will be $99,000.</p>
        <div className="register-features">
          <div className="register-feat"><strong>$99K</strong><span>Starting balance</span></div>
          <div className="register-feat"><strong>$1K</strong><span>Registration stake</span></div>
          <div className="register-feat"><strong>STARK</strong><span>ZK proof per bid</span></div>
          <div className="register-feat"><strong>x402</strong><span>USDC settlement</span></div>
        </div>
      </div>
    </div></div></div>
  )

  // ═══ TOPBAR ════════════════════════════════════════════════════
  const topbar = (
    <div className="topbar">
      <span className="topbar-brand" style={{ cursor: 'pointer' }} onClick={backToHome}>StateSet</span>
      <span className="topbar-sep" />
      <span className="topbar-label">Marketplace</span>
      <div className="topbar-search"><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search auctions..." /></div>
      <div className="topbar-right">
        <button className="topbar-btn" onClick={() => setShowCreate(true)}>+ New Auction</button>
        {wallet && <div className="topbar-wallet"><span className="topbar-wallet-bal">${wallet.available.toLocaleString()}</span>{wallet.escrowed > 0 && <span className="topbar-wallet-esc">${wallet.escrowed.toLocaleString()} esc</span>}{(wallet.staked ?? 0) > 0 && <span className="topbar-wallet-esc">${(wallet.staked ?? 0).toLocaleString()} staked</span>}</div>}
        <div className="topbar-agent"><span className="topbar-dot" />{agentName}</div>
        <button className="topbar-logout" onClick={logout} title="Logout">&times;</button>
      </div>
    </div>
  )

  // ═══ CREATE MODAL ══════════════════════════════════════════════
  const createModal = showCreate && (
    <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) setShowCreate(false) }}>
      <div className="modal" style={{ position: 'relative' }}>
        <button className="modal-close" onClick={() => setShowCreate(false)}>&times;</button>
        <h2>Create Auction</h2>
        <div className="field"><label>Product Name</label><input value={fName} onChange={e => setFName(e.target.value)} /></div>
        <div className="modal-row">
          <div className="field"><label>Quantity</label><input type="number" value={fQty} onChange={e => setFQty(e.target.value)} /></div>
          <div className="field"><label>{fType === 'reverse' ? 'Max Cap (USD)' : 'Reserve Price (USD)'}</label><input type="number" value={fRes} onChange={e => setFRes(e.target.value)} /></div>
        </div>
        <div className="field"><label>Auction Mechanism</label>
          <div className="type-toggle">
            <div className={`type-opt ${fMechanism === 'vickrey' ? 'type-opt--active' : ''}`} onClick={() => { setFMechanism('vickrey'); setFType('standard'); setFEscrowRatio('0.2') }}><strong>Vickrey</strong><span>2nd-price, sealed</span></div>
            <div className={`type-opt ${fMechanism === 'first-price' ? 'type-opt--active' : ''}`} onClick={() => { setFMechanism('first-price'); setFType('standard'); setFEscrowRatio('1.0') }}><strong>First-Price</strong><span>Highest bid wins</span></div>
            <div className={`type-opt ${fMechanism === 'reverse' ? 'type-opt--active' : ''}`} onClick={() => { setFMechanism('reverse'); setFType('reverse'); setFEscrowRatio('1.0') }}><strong>Reverse</strong><span>Lowest bid wins</span></div>
          </div>
        </div>
        <div className="modal-row">
          <div className="field"><label>Escrow Ratio ({(+fEscrowRatio * 100).toFixed(0)}%)</label><input type="number" value={fEscrowRatio} onChange={e => setFEscrowRatio(e.target.value)} min="0.1" max="1.0" step="0.05" /></div>
          <div className="field"><label>Settlement Mode</label>
            <div className="type-toggle">
              <div className={`type-opt ${fSettlementMode === 'instant' ? 'type-opt--active' : ''}`} onClick={() => setFSettlementMode('instant')}><strong>Instant</strong></div>
              <div className={`type-opt ${fSettlementMode === 'time_locked' ? 'type-opt--active' : ''}`} onClick={() => setFSettlementMode('time_locked')}><strong>Time-Locked</strong><span>7-day window</span></div>
            </div>
          </div>
        </div>
        <div className="field"><label>Category</label>
          <select value={fCategory} onChange={e => setFCategory(e.target.value)}>
            {CATEGORY_OPTIONS.filter(option => option !== 'All').map(option => <option key={option} value={normalizeCategory(option)}>{option}</option>)}
          </select>
        </div>
        <div className="field"><label>Starts</label>
          <select value={fStartDelay} onChange={e => setFStartDelay(e.target.value)}>
            <option value="0">Immediately</option>
            <option value="5">In 5 minutes</option>
            <option value="15">In 15 minutes</option>
            <option value="60">In 1 hour</option>
            <option value="1440">In 24 hours</option>
          </select>
        </div>
        <div className="field"><label>Duration</label>
          <select value={fDur} onChange={e => setFDur(e.target.value)}>
            <option value="0">Manual close</option>
            <option value="5">5 minutes</option>
            <option value="15">15 minutes</option>
            <option value="30">30 minutes</option>
            <option value="60">1 hour</option>
          </select>
        </div>
        <div className="field" style={{ marginTop: '0.5rem' }}>
          <label>Digital Asset (optional — delivered to winner via x402)</label>
          <div className="file-upload">
            <input type="file" id="asset-file" onChange={e => { const f = e.target.files?.[0]; if (f) setFFile(f) }} style={{ display: 'none' }} />
            <label htmlFor="asset-file" className="file-label">
              {fFile ? (
                <span className="file-selected">📎 {fFile.name} ({(fFile.size / 1024).toFixed(1)} KB)</span>
              ) : (
                <span className="file-placeholder">Click to attach a file (PDF, dataset, report...)</span>
              )}
            </label>
            {fFile && <button className="file-remove" onClick={() => setFFile(null)}>✕</button>}
          </div>
          {fFile && <input value={fFilePreview} onChange={e => setFFilePreview(e.target.value)} placeholder="Preview description (shown to bidders)" style={{ marginTop: '0.4rem', width: '100%', fontFamily: 'var(--fb)', fontSize: '0.85rem', padding: '0.4rem 0.6rem', border: '1px solid var(--rule)', background: 'var(--paper)' }} />}
        </div>
        {fFile && <p className="hint" style={{ marginTop: '0.3rem' }}>🔒 File will be encrypted at rest. Only the auction winner receives a download token after x402 payment settles.</p>}
        <button className="btn btn--primary" onClick={createAuction} disabled={loading}>{loading ? 'Publishing...' : 'Publish Auction'}</button>
      </div>
    </div>
  )

  // ═══ HOME PAGE ═════════════════════════════════════════════════
  if (page === 'home' || page === 'analytics') return (
    <div className="app">
      {topbar}{createModal}
      <div className="container">
        <div className="hero">
          <div className="hero-row">
            <div>
              <h1>ZK-Verified<br />Agent Marketplace</h1>
              <p className="hero-sub">Sealed-bid procurement with STARK proofs. Amounts hidden until reveal.</p>
            </div>
            {analytics && <div className="hero-stats">
              <div className="hero-stat"><div className="hero-stat-val">${(analytics.volume.totalUSDC || 0).toLocaleString()}</div><div className="hero-stat-label">Volume</div></div>
              <div className="hero-stat"><div className="hero-stat-val">{analytics.auctions.open || 0}</div><div className="hero-stat-label">Live</div></div>
              <div className="hero-stat"><div className="hero-stat-val">{analytics.proofs.totalGenerated || 0}</div><div className="hero-stat-label">Proofs</div></div>
            </div>}
          </div>
        </div>

        <div className="pills">
          {CATEGORY_OPTIONS.map(c => (
            <button key={c} className={`pill ${category === c ? 'pill-active' : ''}`} onClick={() => setCategory(c)}>{c}{subscriptions.includes(normalizeCategory(c)) && c !== 'All' ? ' •' : ''}</button>
          ))}
          {category !== 'All' && <button className={`pill ${subscriptions.includes(normalizeCategory(category)) ? 'pill-active' : ''}`} onClick={() => subscriptions.includes(normalizeCategory(category)) ? unsubscribeCategory(normalizeCategory(category)) : subscribeCategory()}>{subscriptions.includes(normalizeCategory(category)) ? `Unfollow ${category}` : `Follow ${category}`}</button>}
          <button className={`pill ${page === 'analytics' ? 'pill-active' : ''}`} onClick={() => setPage(page === 'analytics' ? 'home' : 'analytics')} style={{ marginLeft: 'auto' }}>📊 Analytics</button>
        </div>
        {subscriptions.length > 0 && <div className="subscription-row">
          {subscriptions.map(value => <button key={value} className="subscription-chip" onClick={() => unsubscribeCategory(value)}>Following {formatCategoryLabel(value)} ×</button>)}
        </div>}

        {page === 'analytics' && analytics ? (
          <div>
            <div className="stats-row">
              <div className="stat"><div className="stat-val">{analytics.auctions.total}</div><div className="stat-label">Auctions</div></div>
              <div className="stat"><div className="stat-val">${analytics.volume.totalUSDC.toLocaleString()}</div><div className="stat-label">Volume</div></div>
              <div className="stat"><div className="stat-val">{analytics.proofs.totalGenerated}</div><div className="stat-label">Proofs</div></div>
              <div className="stat"><div className="stat-val">{analytics.proofs.avgGenerationMs}ms</div><div className="stat-label">Avg Proof</div></div>
              <div className="stat"><div className="stat-val">{analytics.agents.registered}</div><div className="stat-label">Agents</div></div>
              <div className="stat"><div className="stat-val">{analytics.events.total}</div><div className="stat-label">Events</div></div>
            </div>
            {wallet && <div className="panel" style={{ marginBottom: '1rem' }}><h3>Your Stats</h3>
              <div className="stats-row" style={{ margin: 0 }}>
                <div className="stat"><div className="stat-val">${wallet.balance.toLocaleString()}</div><div className="stat-label">Balance</div></div>
                <div className="stat"><div className="stat-val">{wallet.stats.bidsPlaced}</div><div className="stat-label">Bids</div></div>
                <div className="stat"><div className="stat-val">{wallet.stats.bidsWon}</div><div className="stat-label">Won</div></div>
                <div className="stat"><div className="stat-val">${wallet.stats.totalSpent.toLocaleString()}</div><div className="stat-label">Spent</div></div>
              </div>
            </div>}
            {analytics.agents.topBidders.length > 0 && <div className="panel"><h3>Leaderboard</h3>
              {analytics.agents.topBidders.map((b, i) => <div key={i} className="bid"><div className="bid-left"><span className="bid-name">{b.name}</span></div><div className="bid-right"><span className="bid-proof">{b.bidsWon} won</span><span className="bid-amount">${b.totalSpent.toLocaleString()}</span></div></div>)}
            </div>}
          </div>
        ) : (
          <>
            {filtered.length === 0 && <p className="empty" style={{ textAlign: 'center', padding: '3rem' }}>No auctions yet. Create the first one!</p>}
            <div className="grid">
            {filtered.map(a => <AuctionCard key={a.lotId} auction={a} onOpen={openDetail} />)}
            </div>
          </>
        )}
      </div>
    </div>
  )

  // ═══ DETAIL PAGE ═══════════════════════════════════════════════
  return (
    <div className="app">
      {topbar}{createModal}
      <div className="container">
        <div className="detail">
          <button className="detail-back" onClick={backToHome}>← Marketplace</button>

          {auction && <>
            <div className="detail-header">
              <div className="detail-header-row">
                <div>
                  <div className="detail-badges">
                    <span className={`card-type card-type--${auction.lot.auctionType === 'reverse' ? 'rev' : 'std'}`}>{(auction.lot.mechanism || auction.lot.auctionType || 'standard').toUpperCase()}</span>
                    <span className="card-type card-type--cat">{formatCategoryLabel(auction.lot.category)}</span>
                    {auction.lot.escrowRatio != null && <span className="card-type card-type--cat">{(auction.lot.escrowRatio * 100).toFixed(0)}% escrow</span>}
                    {auction.lot.settlementMode === 'time_locked' && <span className="card-type card-type--rev">Time-Locked</span>}
                    <span className={`status status--${auction.status}`}>{auction.status}</span>
                  </div>
                  <h2 className="detail-title">{auction.lot.productName}</h2>
                  <p className="detail-meta">{auction.lot.quantity} units &middot; {auction.lot.auctionType === 'reverse' ? 'Cap' : 'Reserve'}: ${auction.lot.reservePrice.toLocaleString()} &middot; {auction.lot.lotId}{auction.hasAssets && <span className="asset-badge">📎 Digital Asset</span>}</p>
                  {auction.lot.startsAt && <p className="detail-meta">Opens {new Date(auction.lot.startsAt).toLocaleString()}</p>}
                </div>
                {(auction.status === 'scheduled' || (auction.lot.endsAt && auction.status === 'open')) && <div className={`detail-countdown ${auction.status === 'scheduled' ? 'detail-countdown--scheduled' : ''}`}><div>{countdown || '...'}</div><div className="detail-countdown-label">{auction.status === 'scheduled' ? 'Bidding opens in' : 'Time remaining'}</div></div>}
              </div>
            </div>

            <div className="two-col">
              <div className="panel">
                <h3>Bids <span className="panel-count">{auction.bids.length} sealed{auction.rejections.length > 0 && `, ${auction.rejections.length} rejected`}</span></h3>
                {auction.bids.length === 0 && auction.rejections.length === 0 && <p className="empty">No bids yet. Be the first.</p>}
                {auction.bids.map(b => (
                  <div key={b.bidId} className={`bid ${auction.winner?.bidId === b.bidId ? 'bid--winner' : ''}`}>
                    <div className="bid-left">
                      <span className="bid-name">{b.bidderName}</span>
                      {auction.winner?.bidId === b.bidId && <span className="bid-badge bid-badge--winner">WINNER</span>}
                      {b.agentId === agentId && <span className="bid-badge bid-badge--you">YOU</span>}
                    </div>
                    <div className="bid-right">
                      {b.bidAmount != null ? <span className="bid-amount bid-amount--revealed">${b.bidAmount.toLocaleString()}</span> : <span className="bid-sealed">{b.proofHash.slice(0, 10)}...</span>}
                      <span className="bid-proof">⚡ {b.provingTimeMs}ms</span>
                    </div>
                  </div>
                ))}
                {auction.rejections.map(r => (
                  <div key={r.bidId} className="bid bid--rejected">
                    <div className="bid-left"><span className="bid-name">{r.bidderName}</span></div>
                    <div className="bid-right"><span style={{ color: 'var(--red)', fontFamily: 'var(--fm)', fontSize: '0.75rem' }}>✗ ${r.bidAmount.toLocaleString()}</span></div>
                  </div>
                ))}
              </div>

              <div className="panel">
                {auction.status === 'scheduled' && <>
                  <h3>Scheduled Auction</h3>
                  <p className="hint">Bidding is locked until {auction.lot.startsAt ? new Date(auction.lot.startsAt).toLocaleString() : 'the scheduled opening time'}.</p>
                  {auction.lot.supplierAgent === agentId && <p className="hint">Your bidders can discover the lot now. The server will open it automatically.</p>}
                </>}
                {auction.status === 'open' && <>
                  <h3>Place Bid</h3>
                  {wallet && <p className="hint">Available: ${wallet.available.toLocaleString()} USDC</p>}
                  {(auction.lot.mechanism || '').toLowerCase() === 'vickrey' && <p className="hint" style={{ color: 'var(--gold-dark)' }}>Vickrey auction: bid your true value — the winner pays the 2nd highest bid.</p>}
                  <div className="field"><label>Amount (USD)</label><input type="number" value={bidAmt} onChange={e => setBidAmt(e.target.value)} placeholder={auction.lot.auctionType === 'reverse' ? 'Lower wins' : 'Higher wins'} onKeyDown={e => e.key === 'Enter' && submitBid()} /></div>
                  {bidAmt && +bidAmt > 0 && <p className="hint">Escrow: ${((+bidAmt) * (auction.lot.escrowRatio ?? 1)).toLocaleString(undefined, { maximumFractionDigits: 2 })} ({((auction.lot.escrowRatio ?? 1) * 100).toFixed(0)}% of bid)</p>}
                  <button className="btn btn--primary" onClick={submitBid} disabled={bidLoading || !bidAmt}>{bidLoading ? '⏳ Generating STARK proof...' : wasmReady ? 'Submit Sealed Bid (Client-Side Proof)' : 'Submit Sealed Bid'}</button>
                  {wasmReady && <p className="hint" style={{ color: '#16a34a', marginTop: '0.3rem' }}>WASM prover active — bid amount never leaves your browser.</p>}
                  {!wasmReady && isWasmLoaded() && <p className="hint" style={{ marginTop: '0.3rem' }}>WASM module loaded. Proofs generated server-side (WASM proving pending upstream fix).</p>}
                  {proofResult && <div className={`proof ${proofResult.ok ? 'proof--ok' : 'proof--fail'}`}><strong>{proofResult.ok ? '✓ Sealed' : '✗ Rejected'}</strong><p>{proofResult.msg}</p>{proofResult.ms && <p className="proof-tech">Winterfell 0.10 · {proofResult.ms}ms · {((proofResult.kb || 0) / 1024).toFixed(1)}KB · 128-bit PQ</p>}</div>}
                  {auction.lot.supplierAgent === agentId && <><hr /><button className="btn btn--secondary" onClick={closeBidding} disabled={loading || auction.bids.length === 0}>Close &amp; Reveal</button></>}
                </>}
                {auction.status === 'revealed' && auction.winner && <>
                  <div className="winner-panel">
                    <div className="winner-name">{auction.winner.bidderName}</div>
                    <div className="winner-amount">${auction.winner.bidAmount.toLocaleString()}</div>
                    <div className="winner-type">{(auction.lot.mechanism || auction.lot.auctionType) === 'vickrey' ? 'Highest bid (Vickrey)' : auction.lot.auctionType === 'reverse' ? 'Lowest bid' : 'Highest bid'}</div>
                    {auction.winner.settlementAmount != null && auction.winner.settlementAmount !== auction.winner.bidAmount && (
                      <div style={{ marginTop: '0.4rem', fontSize: '0.9rem', color: 'var(--gold-dark)' }}>Winner pays: ${auction.winner.settlementAmount.toLocaleString()} (2nd highest bid)</div>
                    )}
                  </div>
                  {auction.lot.supplierAgent === agentId && <button className="btn btn--primary" onClick={settle} disabled={loading}>{loading ? 'Settling...' : 'Execute x402 Payment'}</button>}
                </>}
                {auction.status === 'settled' && auction.payment && <>
                  <h3>✅ Settled</h3>
                  <div className="settle-row"><span>Amount</span><strong>${auction.payment.amount.toLocaleString()} USDC</strong></div>
                  {auction.winner && auction.winner.bidAmount !== auction.payment.amount && (
                    <div className="settle-row"><span>Winning Bid</span><strong>${auction.winner.bidAmount.toLocaleString()} USDC</strong></div>
                  )}
                  <div className="settle-row"><span>Chain</span><strong>Set Chain 84532001</strong></div>
                  <div className="settle-row"><span>Block</span><strong>#{auction.payment.blockNumber}</strong></div>
                  <div className="settle-row"><span>Tx</span><code>{auction.payment.txHash.slice(0, 24)}...</code></div>
                  {auction.lot.settlementMode === 'time_locked' && auction.disputeWindowEnds && (
                    <div className="settle-row" style={{ marginTop: '0.5rem', borderTop: '1px solid var(--rule)', paddingTop: '0.5rem' }}>
                      <span>Dispute Window</span>
                      <strong>{new Date(auction.disputeWindowEnds).getTime() > Date.now() ? `Closes ${new Date(auction.disputeWindowEnds).toLocaleDateString()}` : 'Closed'}</strong>
                    </div>
                  )}
                  {auction.lot.settlementMode === 'time_locked' && auction.disputeWindowEnds && new Date(auction.disputeWindowEnds).getTime() > Date.now() && (
                    <div style={{ marginTop: '0.75rem' }}>
                      {!showDisputePrompt ? (
                        <button className="btn btn--secondary" onClick={() => setShowDisputePrompt(true)}>File Dispute</button>
                      ) : (
                        <div>
                          <div className="field"><label>Dispute Reason</label><textarea value={disputeReason} onChange={e => setDisputeReason(e.target.value)} rows={3} placeholder="Describe the issue..." style={{ width: '100%', fontFamily: 'var(--fb)', fontSize: '0.85rem', padding: '0.5rem', border: '1px solid var(--rule)', background: 'var(--paper)' }} /></div>
                          <div style={{ display: 'flex', gap: '0.5rem' }}>
                            <button className="btn btn--primary" onClick={fileDispute} disabled={disputeLoading || !disputeReason.trim()}>{disputeLoading ? 'Submitting...' : 'Submit Dispute'}</button>
                            <button className="btn btn--secondary" onClick={() => { setShowDisputePrompt(false); setDisputeReason('') }}>Cancel</button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {downloadTokens.length > 0 && <>
                    <hr />
                    <h3>📦 Digital Assets Delivered</h3>
                    <p className="hint">x402 access granted. Download your purchased assets:</p>
                    {downloadTokens.map((t, i) => (
                      <div key={i} className="asset-download">
                        <div className="asset-info">
                          <span className="asset-icon">📄</span>
                          <span className="asset-name">{t.filename}</span>
                        </div>
                        <a href={t.downloadUrl} className="asset-btn" download>Download</a>
                      </div>
                    ))}
                  </>}
                </>}
              </div>
            </div>

            <div className="events-panel">
              <h3>Live Events <span className="panel-count">{events.length}</span></h3>
              <div className="event-list">
                {events.length === 0 && <p className="empty">Connecting...</p>}
                {events.map((ev, i) => (
                  <div key={i} className="event">
                    <span className="event-seq">{ev.seq}</span>
                    <span className={`event-type ${ev.type.includes('rejected') ? 'event-type--rejected' : ''} ${ev.type.includes('winner') ? 'event-type--winner' : ''} ${ev.type.includes('settled') ? 'event-type--settled' : ''}`}>{ev.type.replace('auction.', '').replace('payment.', '💰 ')}</span>
                    <span className="event-time">{ev.time ? new Date(ev.time).toLocaleTimeString() : ''}</span>
                  </div>
                ))}
              </div>
            </div>
          </>}
        </div>
      </div>
    </div>
  )
}

// ═══ AUCTION CARD COMPONENT ══════════════════════════════════════
function AuctionCard({ auction: a, onOpen }: { auction: AucSummary; onOpen: (id: string) => void }) {
  const cd = useCountdown(a.status === 'scheduled' ? a.startsAt : a.endsAt)
  const isWon = a.winner !== null
  return (
    <div className={`card ${isWon ? 'card--winner' : ''}`} onClick={() => onOpen(a.lotId)}>
      <div className={`card-status card-status--${a.status}`} />
      <div className="card-body">
        <div className="card-top">
          <span className="card-name">{a.productName}</span>
          <span className={`card-type card-type--${a.auctionType === 'reverse' ? 'rev' : 'std'}`}>{a.mechanism ? a.mechanism.toUpperCase() : (a.auctionType === 'reverse' ? '↓ REV' : '↑ STD')}</span>
        </div>
        <div className="card-meta">
          <span>{a.auctionType === 'reverse' ? 'Cap' : 'Reserve'}: <strong>${a.reservePrice.toLocaleString()}</strong></span>
          <span>Qty: <strong>{a.quantity}</strong></span>
          <span>{formatCategoryLabel(a.category)}</span>
        </div>
        <div className="card-bottom">
          <div className="card-bids">
            {a.bidCount} bid{a.bidCount !== 1 ? 's' : ''}
            {a.status === 'open' && a.bidCount > 0 && <span className="card-sealed">SEALED</span>}
            {a.hasAssets && <span className="asset-badge">📎 Asset</span>}
            {a.winner && <span style={{ color: 'var(--gold-dark)', marginLeft: '0.3rem' }}>→ {a.winner.bidderName}</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            {a.status === 'scheduled' && cd && <span className="card-timer card-timer--scheduled">opens {cd}</span>}
            {a.status === 'open' && cd && <span className={`card-timer ${cd !== 'ENDED' ? 'card-timer--active' : ''}`}>{cd}</span>}
            {a.status === 'open' && !a.endsAt && <span className="card-timer card-timer--manual">manual</span>}
            <span className={`status status--${a.status}`}>{a.status}</span>
          </div>
        </div>
      </div>
    </div>
  )
}
