import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createServer, registry } from "../src/index"
import { setIdentityValidator } from "../src/middleware/auth"
import { pickHeldShapeProducer } from "../src/held-shape-routing"

const originalFetch = globalThis.fetch
const H = { "Content-Type": "application/json", Authorization: "ApiKey k" }
beforeEach(() => {
  setIdentityValidator(async () => ({ orgId: "o", userId: "u", keyId: "k", scopes: [] }))
})
afterEach(() => {
  globalThis.fetch = originalFetch
  setIdentityValidator(null)
  for (const v of registry.list()) registry.unregister(v.vesselId)
})

describe("target vessel_id routing in discovery /resolve", () => {
  test("[MUST-FAIL] routes to explicit target vessel_id instead of candidates[0] and strips router-only vessel_id when undeclared", async () => {
    const app = createServer()
    registry.register({ vesselId: "spoke-a", name: "Spoke A", endpoint: "http://spoke-a.local:9001", shapes: ["custom_op"], resolve_endpoint: "/v2/impulses/resolve", systemVessel: true })
    registry.register({ vesselId: "spoke-b", name: "Spoke B", endpoint: "http://spoke-b.local:9002", shapes: ["custom_op"], resolve_endpoint: "/v2/impulses/resolve", systemVessel: true })

    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      calls.push({ url: String(url), body: parsed })
      return Response.json({ ok: true, from: String(url) })
    }) as typeof fetch

    const res = await app.request("/resolve", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ pointer: { type: "custom_op", vessel_id: "spoke-b", arg: 42 } }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Resolved-Vessel-Id")).toBe("spoke-b")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("http://spoke-b.local:9002/v2/impulses/resolve")
    expect((calls[0]!.body.impulse as { pointer: Record<string, unknown> }).pointer).toEqual({ type: "custom_op", arg: 42 })
  })

  test("[MUST-FAIL] returns 404 with unserved when explicit target vessel_id is absent", async () => {
    const app = createServer()
    registry.register({ vesselId: "spoke-a", name: "Spoke A", endpoint: "http://spoke-a.local:9001", shapes: ["custom_op"], systemVessel: true })

    const res = await app.request("/resolve", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ pointer: { type: "custom_op", vessel_id: "spoke-missing" } }),
    })
    expect(res.status).toBe(404)
    const body = (await res.json()) as { unserved?: string; vessel_id?: string }
    expect(body.unserved).toBe("custom_op")
    expect(body.vessel_id).toBe("spoke-missing")
  })

  test("[MUST-FAIL] honors unique_authoritative policy pin over explicit target vessel_id", async () => {
    const app = createServer()
    registry.register({ vesselId: "auth-owner", name: "Auth", endpoint: "http://auth.local:9001", shapes: ["pinned_op"], distribution_policy: "unique_authoritative", systemVessel: true })
    registry.register({ vesselId: "replica-b", name: "RepB", endpoint: "http://repb.local:9002", shapes: ["pinned_op"], systemVessel: true })

    const urls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url))
      return Response.json({ ok: true })
    }) as typeof fetch

    const res = await app.request("/resolve", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ pointer: { type: "pinned_op", vessel_id: "replica-b" } }),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("X-Resolved-Vessel-Id")).toBe("auth-owner")
    expect(urls[0]).toContain("auth.local:9001")
  })

  test("[MUST-FAIL] pickHeldShapeProducer selects explicit target holder among multiple stateful_data_owner_pin holders", () => {
    const cands = [
      { vesselId: "surface-1", protocol: "libp2p", shape_policies: { uiViewState: { distribution_policy: "stateful_data_owner_pin", holder: "views@surface-1" } } },
      { vesselId: "surface-2", protocol: "libp2p", shape_policies: { uiViewState: { distribution_policy: "stateful_data_owner_pin", holder: "views@surface-2" } } },
    ]
    expect(pickHeldShapeProducer("uiViewState", cands).kind).toBe("refused")
    const picked = pickHeldShapeProducer("uiViewState", cands, "surface-2")
    expect(picked.kind).toBe("held")
    if (picked.kind === "held") expect(picked.target.vesselId).toBe("surface-2")
  })
})
