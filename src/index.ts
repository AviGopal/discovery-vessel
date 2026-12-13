/**
 * Discovery Vessel Server
 *
 * HTTP server that implements impulse resolution for discovery types.
 * Vessels register themselves and query for capabilities.
 */

import { readFileSync } from "node:fs"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"

import { registry, HEARTBEAT_INTERVAL_MS } from "./registry"
import { resolve, getResolvableShapes, sanitizeShapeAnswers, sanitizeShapeChanges, sanitizeShapeConsumes, sanitizeShapeInputs, sanitizeWrites } from "./resolvers"
import { metricsRegistry } from "./metrics"
import { postToPeer, normalizePeerKey, peerAuthorization } from "./peer-credentials"
import { admitsPeerInstance, endpointIsThisHost } from "./peer-instance"
import { authMiddleware, getAuthContext, getAuthContextOptional } from "./middleware/auth"
import { systemOrgId } from "./learned-description-writers"
import { ownerVerdict, refusesOwner } from "./row-owner"
import { pickHeldShapeProducer, routingRecord, sanitizeShapePolicies } from "./held-shape-routing"
import { selectPeerSet, recordPeerSetConsumption } from "./peer-set-source"
import { saidUnserved } from "./served-again"
import type {
  DiscoveryPointer,
  ResolveRequest,
  ResolveResponse,
  RegisterRequest,
  RegisterResponse,
  HeartbeatRequest,
  HeartbeatResponse,
  HealthResponse
} from "./types"

const VERSION = "0.1.0"
const startTime = Date.now()

// Peer-aware resolution (2026-06-25, SUBSTRATE_AS_NETWORK.md §9 — the fleet
// control plane forwarding the cross-container recall of FLEET.md §4). When a
// vesselCapability query finds NO local producer, forward it to configured peer
// discovery instances, merge their vessels tagged discoveredVia:"peer". This is
// the seam that turns single-substrate discovery into fleet discovery: a shape is
// reachable across the boundary by the same capability-addressed query, so vessel
// location stops mattering across substrates (location-transparency, extended).
//
// SAFE BY DEFAULT: PEER_DISCOVERY_ENDPOINTS empty → no forwarding → behaviour
// byte-identical to before (a true no-op cutover). The X-Discovery-Depth header is
// a strict hop limit so peer→peer→peer can't loop or fan out unbounded (MAX_PEER_DEPTH).
// Peer set is read at USE TIME (law 1): a spoke federated AFTER boot (its
// PEER_DISCOVERY_ENDPOINTS set post-start) still fans out, because nothing is
// frozen at module load. Depth/fanout-mode remain bootstrap limits.
function currentPeerEndpoints(): string[] {
  return (process.env.PEER_DISCOVERY_ENDPOINTS ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean)
}
const MAX_PEER_DEPTH = parseInt(process.env.MAX_PEER_DEPTH ?? "2", 10)
// Location independence (law 11): a PEER discovery endpoint is the federation door to
// ANOTHER substrate (e.g. the hub), a DIFFERENT trust domain. The caller's own token is
// issued by THIS substrate's identity and is invalid at the peer, and two peers that
// sign keys differently cannot share one credential either. Each peer's credential is
// chosen per peer by peer-credentials.ts (PEER_CREDENTIALS maps peer → env var NAME;
// unmapped peers keep the HUB_API_KEY-else-caller-header fallback), and every peer
// request is sent by its postToPeer — the one place a peer request is built.
const PEER_FANOUT_MODE = (process.env.PEER_FANOUT_MODE ?? "union").toLowerCase()

/** Peer rows that came back from a peer asked on the keyed path (forwardToPeers). */
const keyedPeerRows = new WeakSet<object>()

async function forwardToPeers(
  pointer: DiscoveryPointer,
  depth: number,
  authHeader: string | undefined,
): Promise<Array<Record<string, unknown>>> {
  if (depth >= MAX_PEER_DEPTH) return []
  // PEER-SET SOURCE (activity discovery-vessel:peer-set-source): variant-selected from pool reads cached
  // ≤30 s (single-flight). It journals source + set-used per call; variant 0 returns the env seed.
  const selection = await selectPeerSet(currentPeerEndpoints())
  const peers = selection.peers
  if (peers.length === 0) return []
  let peersAnswered = 0
  const merged: Array<Record<string, unknown>> = []
  // Dedupe key is (stamped origin, vesselId): two peers may both serve a vessel under the
  // same bare id (a substrate's first node and a foreign hub both run concept-db-local), and
  // whichever answered first must not shadow the other. Only a repeat inside ONE peer's answer
  // collapses. Local-over-peer precedence is applied later, in the /resolve merge.
  const seen = new Set<string>()
  await Promise.all(peers.map(async (peer) => {
    let res: Response | undefined
    try {
      res = await postToPeer({ peer, pointer, depth, authHeader, timeoutMs: 5000 })
    } catch (err) {
      const name = (err as Error)?.name ?? "Error"
      const cls = name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable"
      notePeerFanout(peer, cls, `${cls} (${name}: ${String((err as Error)?.message ?? err)})`)
      return // the local result stands
    }
    if (!res) { notePeerFanout(peer, "not_contacted", "not contacted: its mapped credential is unavailable"); return } // fail closed
    if (!res.ok) {
      const cls = `http_${Math.floor(res.status / 100)}xx`
      notePeerFanout(peer, cls, `HTTP ${res.status} (${cls})`)
      return
    }
    let data: { content?: { vessels?: Array<Record<string, unknown>> } }
    try {
      data = (await res.json()) as typeof data
    } catch (err) {
      notePeerFanout(peer, "bad_body", `HTTP ${res.status} with an unparseable body (${(err as Error)?.name ?? "Error"})`)
      return
    }
    notePeerFanout(peer, "ok", "")
    peersAnswered++ // a peer in the selected set answered 2xx — consumption evidence for the credit trace
    // Asked on the keyed path (postToPeer sent the credential chosen for this peer): the precondition for admitting
    // this peer's instance of a local role (peer-instance.ts).
    const auth = peerAuthorization(peer, authHeader)
    const keyed = auth.ok && !!auth.header
    for (const v of data.content?.vessels ?? []) {
      // Tag provenance so callers (and learning) can distinguish a local producer
      // from a peer-resolved one — the discoveredVia:"peer" enum already exists in types.
      // Qualify BEFORE dedupe: the stamped origin names the peer we asked.
      const row = stampPeerRow(v, peer)
      const id = String(v.vesselId ?? "")
      const key = `${String(row.origin)}|${id}`
      if (id && seen.has(key)) continue
      if (id) seen.add(key)
      if (keyed) keyedPeerRows.add(row)
      merged.push(row)
    }
  }))
  // GRADE BY CONSUMPTION: the first fan-out using this selection credits its own trace (fail-open, non-blocking).
  void recordPeerSetConsumption(selection, peersAnswered > 0)
  return merged
}

// FAILED PEERS ARE NAMED, ONCE PER CHANGE. A peer that errors, times out or answers non-2xx
// used to vanish into an empty catch: from this side a 401ing or dead peer looked exactly like a
// peer with nothing to offer. One line per (peer, outcome class) CHANGE — a peer stuck failing
// the same way does not repeat itself on every lookup, a change of class (or a recovery) is
// logged. Lines carry the peer's http origin (userinfo stripped by normalizePeerKey) and the
// status, never a credential. In-memory, keyed by configured peers only.
const peerFanoutOutcome = new Map<string, string>()
function notePeerFanout(peer: string, cls: string, detail: string): void {
  const key = normalizePeerKey(peer) ?? "<unparseable peer endpoint>"
  const prev = peerFanoutOutcome.get(key)
  if (prev === cls) return
  peerFanoutOutcome.set(key, cls)
  if (cls === "ok") {
    if (prev !== undefined) console.warn(`[discovery] peer fanout to ${key} recovered (was ${prev})`)
    return
  }
  console.warn(`[discovery] peer fanout to ${key} failed: ${detail}`)
}

// A PEER'S LOOPBACK IS NOT OURS. A peer discovery answers with the rows of ITS registry, whose
// endpoints are often in-container loopback (http://127.0.0.1:8260) plus the host-published
// public_endpoint it derived (http://127.0.0.1:18260, see derivePublicEndpoint). Dialed from
// here, either names THIS node's own loopback. The peer is reachable at the host we asked it
// on, so a loopback endpoint / public_endpoint / absolute resolve_endpoint is re-homed onto the
// peer URL's host with the row's PUBLIC port, UNLESS the peer was asked on our own internal discovery
// port: then the peer was dialed in the container port space (the shared-network topology, a peer
// asked at http://<container>:8100), so endpoint / resolve_endpoint keep their OWN internal ports and
// only public_endpoint keeps the public one. Re-homing onto the public port there named a port the
// asker cannot reach (a second node's concept recall: 0 of 720). With no public port and no internal
// match the row is left as is and marked endpoint_unreachable. libp2p facade rows are dialed over the overlay and are
// never rewritten; local rows never pass through here.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])
function httpUrl(s: unknown): URL | null {
  if (typeof s !== "string") return null
  try {
    const u = new URL(s)
    return u.protocol === "http:" || u.protocol === "https:" ? u : null
  } catch { return null }
}
const isLoopbackUrl = (u: URL | null): u is URL => !!u && LOOPBACK_HOSTS.has(u.hostname)
function rehome(original: string, url: URL, host: string, protocol: string, port: string): string {
  const u = new URL(url.href)
  u.protocol = protocol
  u.hostname = host
  u.port = port
  const out = u.toString()
  return original.endsWith("/") || u.pathname !== "/" || u.search ? out : out.replace(/\/$/, "")
}
/** This discovery's own internal listen port (bootstrap identity, read at use); null when unset. */
const ownInternalPort = (): string | null => process.env.DISCOVERY_PORT ?? process.env.PORT ?? null
function rehomeLoopbackPeerRow(row: Record<string, unknown>, peer: string): Record<string, unknown> {
  if (row.protocol === "libp2p") return row
  const ep = httpUrl(row.endpoint), pub = httpUrl(row.public_endpoint), re = httpUrl(row.resolve_endpoint)
  const epLoop = isLoopbackUrl(ep), pubLoop = isLoopbackUrl(pub), reLoop = isLoopbackUrl(re)
  if (!epLoop && !pubLoop && !reLoop) return row
  const peerUrl = httpUrl(normalizePeerKey(peer))
  const own = ownInternalPort()
  const askedInternally = !!peerUrl && own !== null && peerUrl.port === own
  if (!peerUrl || (!pub && !askedInternally)) return { ...row, endpoint_unreachable: true }
  const out: Record<string, unknown> = { ...row }
  const host = peerUrl.hostname
  if (askedInternally) {
    if (epLoop) out.endpoint = rehome(String(row.endpoint), ep, host, ep.protocol, ep.port)
    if (pubLoop) out.public_endpoint = rehome(String(row.public_endpoint), pub, host, pub.protocol, pub.port)
    if (reLoop) out.resolve_endpoint = rehome(String(row.resolve_endpoint), re, host, re.protocol, re.port)
    return out
  }
  if (epLoop) out.endpoint = rehome(String(row.endpoint), ep, host, pub!.protocol, pub!.port)
  if (pubLoop) out.public_endpoint = rehome(String(row.public_endpoint), pub, host, pub!.protocol, pub!.port)
  if (reLoop) out.resolve_endpoint = rehome(String(row.resolve_endpoint), re, host, pub!.protocol, pub!.port)
  return out
}

// PROVENANCE IS STAMPED ON RECEIVE, NEVER TRUSTED FROM THE SENDER. A peer row's `origin` is
// overwritten with the peer WE asked ("peer:<its http origin>"), whatever origin or substrate
// field the peer's row carried: a peer that writes origin:"local" on its rows must not become
// one of this substrate's own producers, because readers of substrate-local policy (autonomy
// scope, spend envelope) take only their own substrate's producers by this field. What the peer
// itself said about the row is kept as `origin_upstream`, a recorded claim: "local" means the
// asked peer serves it from its own registry, anything else means the row was relayed through
// it (a peer's peer). Exported for tests.
/**
 * Is THIS node's federation egress live? Read at use time from what already exists (no new signal): the transport's own
 * self-row in this registry (a local, non-mirror protocol:libp2p row advertising federation_probe, kept fresh by its
 * 120 s heartbeat; expiresAt in the future), AND its endpoint's /health not REFUSING a connection (the 400 ms
 * dead-row pattern resolvers.ts already uses: fail-open on anything but a refusal, since slow is not dead).
 * The probe is injectable for tests.
 */
export async function localEgressLiveness(
  rows: Array<Record<string, unknown>>,
  probe: (url: string) => Promise<void> = async (url) => { await fetch(url, { signal: AbortSignal.timeout(400) }) },
  now: number = Date.now(),
): Promise<{ live: boolean; reason: string }> {
  const self = rows.find((r) => r.protocol === "libp2p" && r.discoveredVia !== "peer" && !String(r.vesselId ?? "").includes("@")
    && Array.isArray(r.shapes) && (r.shapes as unknown[]).includes("federation_probe"))
  if (!self) return { live: false, reason: "no local federation transport registered (masked, stopped or not deployed)" }
  if (typeof self.expiresAt === "number" && self.expiresAt <= now) return { live: false, reason: "the local federation transport's registration expired" }
  const ep = typeof self.endpoint === "string" ? self.endpoint.replace(/\/+$/, "") : ""
  if (!ep) return { live: true, reason: "registered (no endpoint to probe)" }
  try { await probe(`${ep}/health`); return { live: true, reason: "registered and answering" } }
  catch (e) {
    const msg = String((e as Error)?.message ?? e)
    return /refused|ECONNREFUSED|Unable to connect|ConnectionRefused/i.test(msg) ? { live: false, reason: "the local federation egress refused the connection" } : { live: true, reason: "registered (probe inconclusive, fail-open)" }
  }
}

export function stampPeerRow(v: Record<string, unknown>, peer: string): Record<string, unknown> {
  const claimed = typeof v.origin === "string" ? v.origin : null
  return {
    ...rehomeLoopbackPeerRow(v, peer),
    discoveredVia: "peer",
    peerEndpoint: peer,
    origin: `peer:${normalizePeerKey(peer) ?? peer.trim().replace(/\/+$/, "")}`,
    origin_upstream: claimed,
  }
}

// A FORWARD MUST NOT ESCALATE (confused deputy). A peer is asked with the credential postToPeer chooses for it, which
// is this node's mapped peer key or HUB_API_KEY whenever one is set, so the receiving producer judges the FORWARDER's
// scopes, not the caller's: a read-scoped caller's write was admitted on the peer. Until the caller's own credential
// (or an on-behalf-of token) travels with the forward, a state-changing shape (the fleet's `_write` suffix) is refused
// before any peer is chosen or contacted unless the caller's OWN validated scopes carry write or admin. Fail closed:
// no auth context or no scopes refuses. Read shapes forward exactly as before; a local producer still receives the
// caller's own header and judges it itself. Exported for tests.
const STATE_CHANGING_SHAPES = new Set(["fs_write", "fs_edit", "code_replace_lines", "code_insert_after_line", "code_add_import", "git_commit", "git_land", "git_worktree", "shape_bind", "record_write", "bounded_shell", "shell", "bash"])
export const isStateChangingShape = (shape: string): boolean => shape.endsWith("_write") || STATE_CHANGING_SHAPES.has(shape)
export function callerMayWrite(auth: { scopes?: unknown } | undefined): boolean {
  const scopes = Array.isArray(auth?.scopes) ? (auth!.scopes as unknown[]) : []
  return scopes.includes("write") || scopes.includes("admin")
}

// General-shape fleet resolution (law 11 / location-transparency): on a LOCAL
// miss for a non-discovery shape, forward the whole pointer to peer discovery
// instances (the federation door, never a raw peer-vessel URL) and return the
// first successful resolution. Reads the peer set at USE TIME and is depth-limited,
// so a late-federated spoke participates and peer→peer can't recurse unbounded.
// A state-changing shape is sent on to the next peer only when the last one cannot have stored it: no credential for
// it (nothing sent), a connection never opened (NOT_SENT: refused, no such host), or no producer (404). Any other answer
// (the owner's refusal, a failure after the owner may have stored, a 2xx whose body does not parse) is the write's
// answer, and any other throw (a timeout, a reset after the request went out, a redirect, which is the peer's reply) may
// have stored it too: sending it again to a peer that reaches the same owner would store it twice.
// The fetch error codes that prove a request never left: the connection was refused or the host does not resolve.
const NOT_SENT = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"])
async function forwardResolveToPeers(
  pointer: DiscoveryPointer,
  depth: number,
  authHeader: string | undefined,
  callerOrg?: string,
  about?: string,
): Promise<{ body: unknown; status: number } | undefined> {
  if (depth >= MAX_PEER_DEPTH) return undefined
  // PEER-SET SOURCE (activity discovery-vessel:peer-set-source): see forwardToPeers.
  const selection = await selectPeerSet(currentPeerEndpoints(), Date.now(), undefined, about)
  const peers = selection.peers
  if (peers.length === 0) return undefined
  const once = isStateChangingShape(pointer.type)
  for (const peer of peers) {
    let res: Response | undefined
    try {
      // As long as the peers' producers of this shape say a call may take (the bound their mirrored rows carry); with
      // none, 10 s as before. No caller sends a deadline of its own yet, so none caps it.
      res = await postToPeer({ peer, pointer, depth, authHeader, timeoutMs: registry.peerBoundFor(pointer.type, callerOrg) ?? 10000 })
    } catch (e) {
      if (once && !NOT_SENT.has(String((e as { code?: unknown })?.code ?? ""))) {
        void recordPeerSetConsumption(selection, false)
        const timedOut = (e as { name?: unknown })?.name === "TimeoutError"
        return { body: { error: timedOut ? "peer_timeout" : "peer_failed_after_send", shape: pointer.type, detail: "the write may have been stored, so it is not sent to another peer" }, status: timedOut ? 504 : 502 }
      }
      continue // peer unreachable / timed out — try the next peer
    }
    if (!res) continue // mapped credential unavailable: nothing was sent — try the next
    if (!res.ok && once && res.status !== 404) {
      void recordPeerSetConsumption(selection, false)
      return { body: await res.json().catch(() => ({ error: res!.statusText, shape: pointer.type })), status: res.status }
    }
    if (!res.ok) continue // 404 / error — try the next
    const text = await res.text().catch(() => "")
    let body: unknown
    try { body = JSON.parse(text) } catch {
      if (!once) continue // a read's unparseable answer — try the next
      // A write the peer answered 2xx: stored, whatever its body says.
      void recordPeerSetConsumption(selection, false)
      return { body: { raw: text.slice(0, 4000), shape: pointer.type }, status: res.status }
    }
    // GRADE BY CONSUMPTION: a peer in the selected set ANSWERED — 2xx with a parseable body, the same
    // "answered" definition forwardToPeers uses (a 4xx/5xx/throw is not-answered in both). Fail-open, non-blocking.
    void recordPeerSetConsumption(selection, true)
    return { body, status: res.status }
  }
  // No peer in the selected set answered (no 2xx-with-body) — credit the selection as not reached.
  void recordPeerSetConsumption(selection, false)
  return undefined
}

export function createServer() {
  const app = new Hono()

  // Middleware
  app.use("*", cors())
  app.use("*", logger())
  app.use("*", authMiddleware)

  // Health check
  app.get("/health", (c) => {
    const stats = registry.getStats()
    const response: HealthResponse = {
      status: "ok",
      vessel: "discovery",
      version: VERSION,
      registeredVessels: stats.totalVessels,
      uptime: Math.floor((Date.now() - startTime) / 1000),
      // Peer rows listed here, and how many a local vessel's org could be routed to (counts only).
      ...registry.peerReach(),
    }
    return c.json(response)
  })

  // Bootstrap: the ONE public read a client needs to "just point and go".
  // A vessel/client pointed at this discovery (plus an API key for everything
  // else it does) reads the relay anchor + identity authority here, then dials
  // the p2p overlay — no out-of-band RELAY_MULTIADDR env, no stale-peerId drift
  // (law 1: the relay is a value read at use time, not frozen at bootstrap).
  // Public (pre-auth) so a fresh client can reach it before it holds a key.
  app.get("/bootstrap", (c) => {
    const relayEnv = (process.env.RELAY_MULTIADDR ?? "")
      .split(",").map((s) => s.trim()).filter(Boolean)
    // Second tier: the relay persists RELAY_MULTIADDR into the env FILE after it
    // starts — which can be after this process booted, when process.env was frozen.
    // Read the file at request time (law 1) so a fresh hub's /bootstrap answers as
    // soon as the relay is up, without a discovery restart. Never cached.
    let relayFromFile: string[] = []
    if (!relayEnv.length) {
      try {
        const envText = readFileSync(process.env.SUBSTRATE_ENV_FILE ?? "/etc/substrate/env", "utf8")
        const cap = envText.match(/^RELAY_MULTIADDR=(.*)$/m)?.[1]
        if (cap !== undefined) {
          relayFromFile = cap.trim()
            .replace(/^(["'])(.*)\1$/, "$2")
            .split(",").map((s) => s.trim()).filter(Boolean)
        }
      } catch { /* no env file readable here — fall through to circuits */ }
    }
    // Final tier: derive the relay anchor from any registered circuit multiaddr
    // (/…/p2p/<relay>/p2p-circuit/p2p/<vessel>) so bootstrap works even if this
    // process was not handed RELAY_MULTIADDR directly.
    const relayFromCircuits = (relayEnv.length || relayFromFile.length) ? [] : Array.from(new Set(
      registry.list()
        .flatMap((v) => v.libp2p_multiaddr ?? [])
        .map((ma) => { const i = ma.indexOf("/p2p-circuit"); return i > 0 ? ma.slice(0, i) : ""; })
        .filter(Boolean)
    ))
    const relay_multiaddrs = relayEnv.length ? relayEnv : (relayFromFile.length ? relayFromFile : relayFromCircuits)
    const publicIp = process.env.PUBLIC_IP ?? process.env.FED_PUBLIC_IP ?? ""
    const identity_endpoint =
      process.env.IDENTITY_PUBLIC_URL ??
      (publicIp ? `http://${publicIp}:${process.env.IDENTITY_PUBLIC_PORT ?? "18101"}` : undefined) ??
      process.env.IDENTITY_VESSEL_URL ??
      ""
    const discovery_endpoint =
      process.env.DISCOVERY_PUBLIC_URL ??
      (publicIp ? `http://${publicIp}:${process.env.DISCOVERY_PUBLIC_PORT ?? "18100"}` : undefined) ??
      ""
    // The trace store a joiner writes to. Without it a joiner derived it from the discovery port by a fixed
    // offset, which cannot work behind a TLS front (https://hub:8443 has no arithmetic sibling for the trace store),
    // so a token join was limited to the plain-HTTP 18xxx block. Same precedence as the two above.
    const activity_endpoint =
      process.env.ACTIVITY_PUBLIC_URL ??
      (publicIp ? `http://${publicIp}:${process.env.ACTIVITY_PUBLIC_PORT ?? "18080"}` : undefined) ??
      ""
    // A key is sent to these endpoints, so a caller that reached this discovery over TLS is never pointed at a cleartext
    // one (agf_stblkwnacdn1: a remote cockpit, through the hub's TLS front, followed http://<public ip>:<identity port>
    // and would have sent its key in clear). Such a caller is told by the front itself: it adds x-forwarded-for and
    // x-forwarded-proto. It gets only https endpoints; an http one is left out, never offered. A caller that reached
    // discovery directly over http (an installed cockpit at the host's published port, whose socket is the bridge
    // gateway, not loopback: deployment) already sends its key to this host in clear, and an http endpoint on the same
    // host exposes nothing more: it gets them as before.
    const viaFront = c.req.header("x-forwarded-for") !== undefined || c.req.header("x-forwarded-proto") !== undefined
    const safe = (u: string | undefined): string => (u === undefined ? "" : !viaFront || u.startsWith("https://") ? u : "")
    return c.json({
      relay_multiaddrs,
      identity_endpoint: safe(identity_endpoint),
      discovery_endpoint: safe(discovery_endpoint),
      activity_endpoint: safe(activity_endpoint),
      // A client SHOULD reserve a circuit on the relay and dial vessels via their
      // libp2p_multiaddr, falling back to direct HTTP only when no circuit exists.
      prefer_transport: "libp2p",
    })
  })

  // Resolve discovery impulses
  app.post("/resolve", async (c) => {
    try {
      const body = await c.req.json<ResolveRequest>()
      const pointer = (body.pointer) as ResolveRequest["pointer"]

      if (!pointer || !pointer.type) {
        return c.json({ error: "Missing pointer or pointer.type" }, 400)
      }

      const DISCOVERY_SHAPES = getResolvableShapes()
      if (!DISCOVERY_SHAPES.includes(pointer.type)) {
        const auth = getAuthContextOptional(c)
        const candidates = registry.findByShape(pointer.type, auth?.orgId ? { orgId: auth.orgId } : undefined).filter((v) => v.status === "healthy")
        if (candidates.length === 0) {
          // Fleet-resolution: no LOCAL producer for this shape → forward the whole
          // pointer to peer discovery instances so a shape served on another
          // substrate resolves THROUGH discovery. Depth-limited; no-op unless
          // PEER_DISCOVERY_ENDPOINTS is set, so single-substrate behaviour is unchanged.
          if (isStateChangingShape(pointer.type) && !callerMayWrite(auth)) {
            console.warn(`[discovery] refused forward of ${pointer.type}: caller_lacks_write_scope`)
            return c.json({ error: "caller_lacks_write_scope", shape: pointer.type, detail: "a state-changing shape with no local producer is forwarded only for a caller whose own scopes include write or admin" }, 403)
          }
          const depth = parseInt(c.req.header("X-Discovery-Depth") ?? "0", 10) || 0
          // The forward line says which shape went to a peer and why: this registry's healthy rows of it, of any org. A
          // forward means none of them was the caller's to use, so local > 0 is a row here its org cannot use, and 0 is a
          // shape nothing here serves. A count only: no org and no caller is named. The type is the caller's text, so it is
          // quoted: a newline in it cannot start a line of its own.
          const local = registry.findByShape(pointer.type).filter((v) => v.status === "healthy").length
          const about = `shape=${JSON.stringify(String(pointer.type))} local=${local}`
          const peerHit = await forwardResolveToPeers(pointer as DiscoveryPointer, depth, c.req.header("Authorization"), auth?.orgId, about)
          if (peerHit) return c.json(peerHit.body as Record<string, unknown>, peerHit.status as 200)
          // No producer here or on any peer: the call never reached one. Said as a field (unserved: the shape), so a
          // caller can tell this answer, discovery's own, from a producer's 404 about what it was asked.
          saidUnserved(String(pointer.type))
          return c.json({ error: "Not found", shape: pointer.type, unserved: pointer.type }, 404)
        }
        // Prefer the normalized first-class distribution_policy (registry fills it
        // from the field OR metadata.duplicate_policy); fall back to raw metadata for
        // any row written before normalization.
        const policyOf = (v: (typeof candidates)[number]) => String(v.distribution_policy ?? ((v.metadata ?? {}) as Record<string, unknown>).duplicate_policy ?? "stateless");
        const rawPtr = pointer as unknown as Record<string, unknown>
        const targetVesselId = typeof rawPtr.vessel_id === "string" && rawPtr.vessel_id.trim() !== ""
          ? rawPtr.vessel_id.trim()
          : typeof rawPtr.target_vessel_id === "string" && rawPtr.target_vessel_id.trim() !== ""
            ? rawPtr.target_vessel_id.trim()
            : undefined
        // HELD SHAPES (held-shape-routing.ts): a shape a candidate pins per-shape as held data goes to the LOCAL holder row,
        // or is refused with a named reason; any other shape is picked exactly as before.
        const held = pickHeldShapeProducer(pointer.type, candidates, targetVesselId)
        if (held.kind === "refused") {
          console.log(routingRecord(pointer.type, null, held.reason, held.mismatched))
          return c.json({ error: "held_shape_no_local_holder", shape: pointer.type, detail: held.reason }, 409)
        }
        const firstPolicyOwner = candidates.find((v) => policyOf(v) === "unique_authoritative" || policyOf(v) === "stateful_data_owner_pin");
        const preferredAuthoritative = firstPolicyOwner && (firstPolicyOwner.metadata ?? {}).authoritative === true ? firstPolicyOwner : null;
        let explicitTarget: (typeof candidates)[number] | undefined
        if (held.kind !== "held" && targetVesselId !== undefined && !preferredAuthoritative && !firstPolicyOwner) {
          explicitTarget = candidates.find((v) => v.vesselId === targetVesselId)
          if (!explicitTarget) {
            if (targetVesselId.includes("@")) {
              if (isStateChangingShape(pointer.type) && !callerMayWrite(auth)) {
                console.warn(`[discovery] refused forward of ${pointer.type} to ${targetVesselId}: caller_lacks_write_scope`)
                return c.json({ error: "caller_lacks_write_scope", shape: pointer.type, detail: "a state-changing shape targeted at a peer vessel requires write or admin scope" }, 403)
              }
              const depth = parseInt(c.req.header("X-Discovery-Depth") ?? "0", 10) || 0
              const about = `shape=${JSON.stringify(String(pointer.type))} target=${JSON.stringify(targetVesselId)}`
              const peerHit = await forwardResolveToPeers({ ...(pointer as unknown as Record<string, unknown>), _fedTargetVessel: targetVesselId } as unknown as DiscoveryPointer, depth, c.req.header("Authorization"), auth?.orgId, about)
              if (peerHit) return c.json(peerHit.body as Record<string, unknown>, peerHit.status as 200)
            }
            return c.json({ error: "Target vessel not serving shape", shape: pointer.type, vessel_id: targetVesselId, unserved: pointer.type }, 404)
          }
        }
        // Prefer a DIRECT (non-libp2p) local producer over a libp2p facade/remote row when both
        // serve the shape locally, so a hub-native vessel's own resolves never route through the new
        // @substrate inbound-advertise facade rows. Policy pins still win first; all-libp2p (genuinely
        // remote-only) falls through to candidates[0] exactly as before.
        const firstDirect = candidates.find((v) => (v as { protocol?: unknown }).protocol !== "libp2p")
        const target = held.kind === "held" ? held.target : (preferredAuthoritative ?? firstPolicyOwner ?? explicitTarget ?? firstDirect ?? candidates[0]!)
        console.log(routingRecord(pointer.type, target, held.kind === "held" ? held.reason : preferredAuthoritative ? "authoritative owner" : firstPolicyOwner ? "policy owner" : explicitTarget ? "explicit target vessel" : firstDirect ? "direct local" : "first candidate", held.kind === "held" ? held.mismatched : []))
        const endpoint = target.endpoint
        const resolveEndpoint = target.resolve_endpoint ?? "/v2/impulses/resolve"
        const timeoutMs = target.resolve_timeout_ms ?? 10000
        const forwardUrl = /^https?:\/\//.test(resolveEndpoint) ? resolveEndpoint : `${endpoint}${resolveEndpoint}`
        const inputProps = (target.shape_inputs?.[pointer.type] as { properties?: Record<string, unknown> } | undefined)?.properties
        const forwardedPointer = targetVesselId !== undefined
          ? Object.fromEntries(Object.entries(rawPtr).filter(([k]) => (k !== "vessel_id" && k !== "target_vessel_id") || (inputProps !== undefined && Object.hasOwn(inputProps, k))))
          : pointer
        // This caller's connection is held for as long as the forward runs, so the server's idle cut (Bun's 10 s
        // default) is lifted for THIS request only; every other connection keeps it. c.env is the Bun server under
        // the default-export serve style; absent (a test calling app.request), nothing to lift.
        try { (c.env as unknown as { timeout?: (r: Request, s: number) => void } | undefined)?.timeout?.(c.req.raw, 0) } catch { /* not a Bun server */ }
        try {
          const fwd = await fetch(forwardUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(c.req.header("Authorization") ? { Authorization: c.req.header("Authorization")! } : {}),
            },
            body: JSON.stringify({ impulse: { pointer: forwardedPointer } }),
            // The producer's advertised bound is the only limit: without `timeout: false` Bun's own fetch timeout
            // cut every forward at about 300 s, whatever the producer declared (records' long waits died there).
            signal: AbortSignal.timeout(timeoutMs),
            timeout: false,
          } as RequestInit)
          const fwdBody = await fwd.json()
          return c.json(fwdBody, fwd.status as 200, { "X-Resolved-Vessel-Id": target.vesselId })
        } catch (err) {
          return c.json({ error: "forward_failed", shape: pointer.type, detail: (err as Error).message }, 502)
        }
      }

      const caller = getAuthContextOptional(c)
      const content = await resolve(pointer as DiscoveryPointer, caller?.orgId ? { orgIds: [caller.orgId] } : undefined)

      // Fleet-resolution: a capability query with no LOCAL producer is forwarded to
      // peer discovery instances (depth-limited). No-op unless PEER_DISCOVERY_ENDPOINTS
      // is set, so single-substrate behaviour is unchanged.
      if (pointer.type === "vesselCapability") {
        const cap = content as { vessels?: Array<Record<string, unknown>>; found?: boolean }
        const capShape = String((pointer as { shape?: unknown }).shape ?? "")
        const includeFed = (pointer as { include_federated?: unknown }).include_federated === true
        const isNodeLocalShape = /^(uiViewState|uiView_write|surface_watch|target_watch|target_probe|target_inspect|shape_bind|fs_|code_|bounded_shell|shell|bash|git_|record_read|record_write|walk_trees_reclaim|trace_compile|gap_check|gap_recheck|walk_failure_detect|posterior_drift_check)/.test(capShape)
        const hasHealthyDirectLocal = (cap.vessels ?? []).some((v) => !String(v.vesselId ?? "").includes("@") && v.protocol !== "libp2p")
        if (!cap.vessels || cap.vessels.length === 0 || (PEER_FANOUT_MODE === "union" && (!isNodeLocalShape || !hasHealthyDirectLocal || includeFed))) {
          const depth = parseInt(c.req.header("X-Discovery-Depth") ?? "0", 10) || 0
          const peerVessels = await forwardToPeers(pointer as DiscoveryPointer, depth, c.req.header("Authorization"))
          if (peerVessels.length > 0) {
            // Union merge: peer rows must be dialable from here (a libp2p circuit
            // multiaddr, or a non-loopback endpoint), must not be this substrate's own
            // rows echoed back through the hub (libp2p_peer_id matching a locally
            // registered vessel), and local rows stay first. A peer row sharing a local
            // vesselId is dropped unless it is a peer node's own instance of that role, on
            // this host, for a shape the vessel declares node-distinct (peer-instance.ts
            // admitsPeerInstance); then it is listed after the local rows.
            const localIds = new Set((cap.vessels ?? []).map((v) => String(v.vesselId ?? "")))
            const shape = String((pointer as { shape?: unknown }).shape ?? "")
            const localRows = cap.vessels ?? []
            const admitted = new Set<Record<string, unknown>>()
            await Promise.all(peerVessels.filter((v) => localIds.has(String(v.vesselId ?? ""))).map(async (v) => {
              const keyed = keyedPeerRows.has(v)
              if (!admitsPeerInstance(shape, v, localRows, { keyed, sameHost: true })) return // no lookup for a row refused anyway
              if (admitsPeerInstance(shape, v, localRows, { keyed, sameHost: await endpointIsThisHost(String(v.endpoint ?? "")) })) admitted.add(v)
            }))
            const localPeerIds = new Set(
              registry.list().map((v) => String((v as unknown as Record<string, unknown>).libp2p_peer_id ?? "")).filter(Boolean),
            )
            const usable = peerVessels.filter((v) => {
              const ma = v.libp2p_multiaddr
              const dialable = (Array.isArray(ma) && ma.length > 0)
                || !/127\.0\.0\.1|localhost/.test(String(v.endpoint ?? ""))
              const ma0 = Array.isArray(ma) ? String((ma as unknown[])[0] ?? "") : ""
              const selfEcho = localPeerIds.has(String(v.libp2p_peer_id ?? "")) || [...localPeerIds].some((pid) => pid && ma0.includes(pid))
              return dialable && !selfEcho && (!localIds.has(String(v.vesselId ?? "")) || admitted.has(v))
            })
            if (usable.length > 0) {
              cap.vessels = [...(cap.vessels ?? []), ...usable]
              cap.found = true
            }
          }
        }
        // REACHABILITY (a): a libp2p row is dialled through THIS node's federation egress. When that egress is not live
        // the row is stamped egress_unreachable (never dropped), so a caller skips it and prefers a local producer.
        // Recomputed on every answer: a transport that comes back clears the stamp on the next call.
        const viaEgress = (cap.vessels ?? []).filter((v) => v.protocol === "libp2p")
        if (viaEgress.length > 0) {
          const egress = await localEgressLiveness(registry.list() as unknown as Array<Record<string, unknown>>)
          if (!egress.live) for (const v of viaEgress) { v.egress_unreachable = true; v.egress_unreachable_reason = egress.reason }
        }
      }

      const response: ResolveResponse = {
        content,
        metadata: {
          shape: pointer.type,
          resolvedAt: new Date().toISOString(),
          cacheStatus: "miss" // In-memory registry always "miss"
        }
      }

      return c.json(response)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: message }, 404)
    }
  })

  // Register a vessel
  app.post("/register", async (c) => {
    try {
      const request = await c.req.json<RegisterRequest>()

      if (!request.vesselId || !request.endpoint || !request.shapes) {
        return c.json({ error: "Missing required fields: vesselId, endpoint, shapes" }, 400)
      }
      // INPUT VALIDATION (security-audit contract). Presence checks alone admitted
      // malformed and oversized registrations — wrong types, empty strings, an
      // empty shapes array, 10k-char ids — the audit tests expected 400/413 and
      // measured 201 on every one. Registry garbage is not hypothetical: dead
      // ephemeral-port rows registered under shared shapes blinded fleet-wide
      // compose grounding three times on 2026-09-19. Validate types and bound sizes.
      if (typeof request.vesselId !== "string" || typeof request.endpoint !== "string" || request.vesselId.trim() === "" || request.endpoint.trim() === "") {
        return c.json({ error: "vesselId and endpoint must be non-empty strings" }, 400)
      }
      if (request.vesselName !== undefined && typeof request.vesselName !== "string") {
        return c.json({ error: "vesselName must be a string when present" }, 400)
      }
      if (!Array.isArray(request.shapes) || request.shapes.length === 0 || !request.shapes.every((s) => typeof s === "string" && s.length > 0)) {
        return c.json({ error: "shapes must be a non-empty array of non-empty strings" }, 400)
      }
      if (request.vesselId.length > 256 || request.endpoint.length > 2048 || request.shapes.length > 512) {
        return c.json({ error: "payload exceeds bounds: vesselId<=256 chars, endpoint<=2048 chars, shapes<=512 entries" }, 413)
      }

      // Use the authenticated caller's orgId. The body's orgId is ignored in
      // favour of the verified identity so that a caller cannot register
      // vessels under a different tenant's namespace.
      const auth = getAuthContextOptional(c)
      const orgId = auth?.orgId ?? request.orgId

      // REGISTRANT ATTRIBUTION: capture who is writing this row. Remote addr
      // comes from the proxy header when present, else Bun's server.requestIP
      // (c.env is the Bun server object under the default-export serve style).
      // Fail-open: attribution must never block registration.
      let remoteAddr = c.req.header("x-forwarded-for") ?? ""
      if (!remoteAddr) {
        try {
          const server = c.env as unknown as { requestIP?: (r: Request) => { address?: string } | null } | undefined
          remoteAddr = server?.requestIP?.(c.req.raw)?.address ?? ""
        } catch { remoteAddr = "" }
      }
      const callerInfo = {
        remote_addr: remoteAddr || undefined,
        key_id: auth?.keyId,
        user_id: auth?.userId,
        org_id: auth?.orgId,
        claimed_vessel_id: request.vesselId,
        endpoint: request.endpoint,
      }

      // REGISTRATION-TIME LIVENESS GUARD. Three times a writer registered
      // shared shapes on a dead ephemeral port (21016, 26305, 28353; also
      // 28905, 24257), blinding fleet-wide compose grounding until an operator
      // restarted the real owner. When the offered endpoint's PORT differs
      // from the live row it replaces, probe the NEW endpoint's /health
      // (1500ms, one retry after 750ms so a vessel that registers moments
      // before it starts listening still passes) before accepting: a genuine
      // restart on a new port answers and passes; a dead ephemeral port is
      // refused and the old row kept. Guard machinery errors fail open -- only
      // an actually failed probe refuses. Register path only; serve path untouched.
      const prior = registry.get(request.vesselId)
      const sysOrg = await systemOrgId()
      const notOwner = ownerVerdict(prior, auth?.orgId, sysOrg)
      if (notOwner) {
        registry.recordWriter(request.vesselId, { ...callerInfo, kind: "refused_not_owner", detail: notOwner })
        console.warn(`[discovery] /register refused for ${request.vesselId}: ${notOwner}`)
        return c.json({ error: "registration refused: this vesselId is registered by another org", vesselId: request.vesselId }, 403)
      }
      let refuseReason = ""
      if (prior && typeof prior.endpoint === "string") {
        try {
          const portOf = (u: string): string => {
            try {
              const parsed = new URL(u)
              return parsed.port || (parsed.protocol === "https:" ? "443" : "80")
            } catch { return "" }
          }
          const oldPort = portOf(prior.endpoint)
          const newPort = portOf(request.endpoint)
          if (oldPort && newPort && oldPort !== newPort) {
            const probeUrl = request.endpoint.replace(/\/+$/, "") + "/health"
            const probeOnce = async (): Promise<string> => {
              try {
                const probe = await fetch(probeUrl, { signal: AbortSignal.timeout(1500) })
                return probe.ok ? "" : `health probe returned HTTP ${probe.status}`
              } catch (probeErr) {
                return `health probe failed: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`
              }
            }
            refuseReason = await probeOnce()
            if (refuseReason) {
              await new Promise((resolveWait) => setTimeout(resolveWait, 750))
              refuseReason = await probeOnce()
            }
          }
        } catch { refuseReason = "" /* guard machinery error -- fail open, accept */ }
      }
      if (refuseReason) {
        registry.recordWriter(request.vesselId, { ...callerInfo, kind: "refused_dead_endpoint", detail: refuseReason })
        return c.json({
          error: "registration refused: new endpoint failed liveness probe; prior registration retained",
          vesselId: request.vesselId,
          offered_endpoint: request.endpoint,
          prior_endpoint: prior?.endpoint,
          detail: refuseReason,
        }, 409)
      }
      // Per-shape input schemas, declared by the vessel next to its handlers; only advertised shapes, bounded, no addresses.
      const shapeInputs = sanitizeShapeInputs(request.shape_inputs, request.shapes)
      // What a call of each served shape answers with (a row's shape), as data: only advertised shapes, plain names.
      const shapeAnswers = sanitizeShapeAnswers(request.shape_answers, request.shapes)
      // What a call of each served shape changes (the shapes whose state it alters), as data: only advertised shapes.
      const shapeChanges = sanitizeShapeChanges(request.shape_changes, request.shapes)
      // What a call of each served shape takes (a row's shape, and the pointer fields bound from it): only advertised shapes.
      const shapeConsumes = sanitizeShapeConsumes(request.shape_consumes, request.shapes)
      // Shapes written but not served: never in `shapes`, so never a producer anyone is routed to.
      const writes = sanitizeWrites(request.writes, request.shapes)
      const registration = registry.register({
        vesselId: request.vesselId,
        vesselName: request.vesselName ?? request.vesselId,
        version: request.version ?? "unknown",
        endpoint: request.endpoint,
        // Optional host/LAN-reachable URL (cross-host attach contract,
        // 2026-07-02) — without this passthrough the handler's explicit field
        // list silently dropped the body field before registry.register().
        public_endpoint: request.public_endpoint,
        // Advisory H2 identity proof-of-possession passthrough (recorded, never enforced).
        pubkey: request.pubkey,
        identity_signature: request.identity_signature,
        identity_nonce: request.identity_nonce,
        identity_signed_at: request.identity_signed_at,
        shapes: request.shapes,
        // Resolver-DESCRIPTION advertisement (2026-06-28): optional per-shape
        // one-liners that let a decomposition planner match ANY advertised
        // resolver from its description alone. Backward-compatible (absent = id-only).
        shape_descriptions: request.shape_descriptions,
        ...(shapeInputs ? { shape_inputs: shapeInputs } : {}),
        ...(shapeAnswers ? { shape_answers: shapeAnswers } : {}),
        ...(shapeChanges ? { shape_changes: shapeChanges } : {}),
        ...(shapeConsumes ? { shape_consumes: shapeConsumes } : {}),
        ...(writes ? { writes } : {}),
        protocol: request.protocol as "http" | "grpc" | "ws" | "unix" | "libp2p" | undefined,
        // libp2p transport advertisement (federation reachability).
        libp2p_peer_id: request.libp2p_peer_id,
        libp2p_multiaddr: request.libp2p_multiaddr,
        orgId,
        systemVessel: request.systemVessel,
        metadata: request.metadata,
        distribution_policy: request.distribution_policy,
        // Per-shape held-data policies (held-shape-routing.ts), validated: only known policy values, string holders.
        ...(sanitizeShapePolicies(request.shape_policies) ? { shape_policies: sanitizeShapePolicies(request.shape_policies) } : {}),
        codebase: request.codebase,
        // Phase 1: Explicit typed properties
        stateful: request.stateful,
        state: request.state,
        resolvers: request.resolvers,
        commitSha: request.commitSha,
        discoveredVia: request.discoveredVia,
        discoveredBy: request.discoveredBy,
        // Wave 1A: resolve-contract self-description (all optional; registry
        // normalizes omitted fields to defaults at write time).
        resolve_endpoint: request.resolve_endpoint,
        resolve_request_format: request.resolve_request_format,
        auth_scheme: request.auth_scheme,
        resolve_timeout_ms: request.resolve_timeout_ms,
        // Wave A3 (2026-04-23): auth-token-source contract. Same pattern —
        // optional on input, normalized to defaults at write time.
        auth_token_source: request.auth_token_source,
        auth_delegation_mode: request.auth_delegation_mode
      }, (row) => ownerVerdict(row, auth?.orgId, sysOrg) === null)

      // Attribution write (fail-open by contract: recordWriter never throws;
      // tolerates the row having been evicted by peer dedup inside register()).
      registry.recordWriter(request.vesselId, callerInfo)

      const response: RegisterResponse = {
        success: true,
        vesselId: registration.vesselId,
        expiresAt: registration.expiresAt ?? Date.now() + 300000
      }

      return c.json(response, 201)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: message }, 400)
    }
  })

  // Heartbeat from a vessel
  app.post("/heartbeat", async (c) => {
    try {
      const request = await c.req.json<HeartbeatRequest>()

      if (!request.vesselId) {
        return c.json({ error: "Missing vesselId" }, 400)
      }
      const notOwner = await refusesOwner(registry.get(request.vesselId), getAuthContextOptional(c)?.orgId)
      if (notOwner) {
        console.warn(`[discovery] /heartbeat refused for ${request.vesselId}: ${notOwner}`)
        return c.json({ error: "heartbeat refused: this vesselId is registered by another org", vesselId: request.vesselId }, 403)
      }

      const success = registry.heartbeat(request.vesselId, request.metrics)

      if (!success) {
        return c.json({ error: "Vessel not found - must register first" }, 404)
      }

      const response: HeartbeatResponse = {
        success: true,
        nextHeartbeatMs: HEARTBEAT_INTERVAL_MS
      }

      return c.json(response)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: message }, 400)
    }
  })

  // Get vessel by ID — used by vessel-proxy to look up endpoint for vessel-prefixed resolvers
  app.get("/vessels/:vesselId", (c) => {
    const vesselId = c.req.param("vesselId")
    const vessel = registry.get(vesselId)
    if (!vessel) {
      return c.json({ error: "Vessel not found" }, 404)
    }
    return c.json({
      vesselId: vessel.vesselId,
      endpoint: vessel.endpoint,
      resolve_endpoint: vessel.resolve_endpoint,
      shapes: vessel.shapes,
      version: vessel.version,
      pubkey_hash: vessel.pubkey_hash,
      identity_status: vessel.identity_status,
    })
  })

  // Unregister a vessel
  app.delete("/vessels/:vesselId", (c) => {
    const vesselId = c.req.param("vesselId")

    // Verify the vessel belongs to the authenticated caller's org before
    // allowing deletion. System vessels can be deleted by any authenticated
    // caller (they are infrastructure-owned).
    const auth = getAuthContextOptional(c)
    if (auth) {
      const vessel = registry.get(vesselId)
      if (!vessel) {
        return c.json({ error: "Vessel not found" }, 404)
      }
      // Reject cross-tenant deletion attempts
      if (vessel.orgId && vessel.orgId !== auth.orgId) {
        return c.json(
          { error: { code: "FORBIDDEN", message: "You do not have permission to delete this vessel" } },
          403
        )
      }
    }

    const success = registry.unregister(vesselId)

    if (!success) {
      return c.json({ error: "Vessel not found" }, 404)
    }

    return c.json({ success: true })
  })

  // List all shapes the discovery vessel can resolve
  app.get("/shapes", (c) => {
    return c.json({
      shapes: getResolvableShapes(),
      vessel: "discovery",
      version: VERSION
    })
  })

  // List all shapes available in the registry.
  // Optional ?org_ids=id1,id2 filters to shapes accessible to those orgs.
  app.get("/registry/shapes", (c) => {
    const orgIdsParam = c.req.query("org_ids")
    const orgIds = orgIdsParam ? orgIdsParam.split(",").map(s => s.trim()).filter(Boolean) : undefined
    return c.json({
      shapes: registry.getShapes(orgIds ? { orgIds } : undefined)
    })
  })

  // Merged shape→description catalogue across all live vessels.
  // Resolver-DESCRIPTION advertisement (2026-06-28): a decomposition planner
  // reads this to match a goal to ANY advertised resolver from its description
  // alone — no hand-written per-resolver hint. Optional ?org_ids=id1,id2 scopes
  // to descriptions from vessels accessible to those orgs.
  app.get("/registry/shape-descriptions", (c) => {
    const orgIdsParam = c.req.query("org_ids")
    const orgIds = orgIdsParam ? orgIdsParam.split(",").map(s => s.trim()).filter(Boolean) : undefined
    return c.json({
      shape_descriptions: registry.getShapeDescriptions(orgIds ? { orgIds } : undefined),
      shape_inputs: registry.getShapeInputs(orgIds ? { orgIds } : undefined),
      shape_answers: registry.getShapeAnswers(orgIds ? { orgIds } : undefined),
      shape_changes: registry.getShapeChanges(orgIds ? { orgIds } : undefined),
      shape_consumes: registry.getShapeConsumes(orgIds ? { orgIds } : undefined),
      data_shapes: registry.getDataShapes(orgIds ? { orgIds } : undefined),
    })
  })

  // Set a LEARNED description for a shape (auto-describe tick, 2026-06-28).
  // Body: { shape, description, source?:"auto" }. Fills the description gap for
  // shapes no live vessel advertises a description for, so the substrate can
  // describe its OWN resolvers without a vessel owner re-registering. A vessel-
  // ADVERTISED description always wins over a learned one (see getShapeDescriptions).
  // Auth: requires ApiKey (not in PUBLIC_PATHS, and POST), matching other writes.
  // WRITERS (learned-description-writers.ts): set and retire require the SYSTEM identity (fail closed). produced_by is
  // refused: it named an activity-api template, and those left with activity-api (learned-descriptions.ts).
  app.post("/registry/shape-descriptions", async (c) => {
    try {
      const auth = getAuthContextOptional(c)
      const sys = await systemOrgId()
      if (!sys || !auth || auth.orgId !== sys) {
        return c.json({ error: "learned shape descriptions are written only by the system identity", reason: sys ? "caller_not_system_org" : "no_validated_system_org" }, 403)
      }
      const body = await c.req.json<{ shape?: string; description?: string; source?: string; produced_by?: string; retire?: boolean }>()
      const shape = typeof body.shape === "string" ? body.shape.trim() : ""
      if (shape && body.retire === true) {
        const retired = registry.retireLearnedDescription(shape)
        return retired ? c.json({ success: true, shape, retired: true }) : c.json({ error: `no learned description for ${shape}` }, 404)
      }
      const description = typeof body.description === "string" ? body.description.trim() : ""
      if (!shape || !description) {
        return c.json({ error: "Missing required fields: shape, description" }, 400)
      }
      const source = typeof body.source === "string" && body.source.trim() ? body.source.trim() : "auto"
      if (typeof body.produced_by === "string" && body.produced_by.trim()) {
        return c.json({ error: "produced_by is no longer accepted: a learned description is served while a live vessel lists its shape" }, 400)
      }
      const entry = registry.setLearnedDescription(shape, description, source)
      if (!entry) {
        return c.json({ error: "Invalid shape or description" }, 400)
      }
      return c.json({ success: true, shape, description: entry.description, source: entry.source }, 201)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return c.json({ error: message }, 400)
    }
  })

  // Recent registration events (registrant attribution + liveness refusals).
  // Bounded in-memory ring (last 500). Auth required: not in PUBLIC_PATHS.
  app.get("/registry/events", (c) => {
    const limitParam = parseInt(c.req.query("limit") ?? "100", 10)
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 100
    return c.json({ events: registry.recentEvents(limit) })
  })

  // Registry stats
  app.get("/registry/stats", (c) => {
    return c.json(registry.getStats())
  })

  // Prometheus metrics endpoint
  app.get("/metrics", (c) => {
    const metrics = metricsRegistry.export()
    return c.text(metrics, 200, {
      'Content-Type': 'text/plain; version=0.0.4'
    })
  })

  // Metrics in JSON format (for debugging)
  app.get("/metrics/json", (c) => {
    return c.json(metricsRegistry.exportJSON())
  })

  return app
}

export { registry } from "./registry"
export { resolve, getResolvableShapes } from "./resolvers"
export * from "./types"
