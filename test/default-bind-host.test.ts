import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { resolveDiscoveryHost } from "../src/config"

describe("discovery-vessel default bind host", () => {
  test("[MUST-FAIL] defaults to 0.0.0.0 so container port-forwarding and federation reach discovery", () => {
    expect(resolveDiscoveryHost({})).toBe("0.0.0.0")
    expect(resolveDiscoveryHost({ DISCOVERY_HOST: "127.0.0.1" })).toBe("127.0.0.1")

    const entrypoint = readFileSync(resolve(import.meta.dir, "..", "index.ts"), "utf8")
    expect(entrypoint).toContain("resolveDiscoveryHost")
  })
})
