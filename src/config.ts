export function resolveDiscoveryHost(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.DISCOVERY_HOST ?? "0.0.0.0"
}
