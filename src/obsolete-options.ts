const OBSOLETE_ISOLATED_MESSAGE =
  "The `isolated` option has been removed. Configure `extensions`, `skills`, and `tools` explicitly on the selected custom agent instead.";

export function assertNoObsoleteIsolated(
  value: unknown,
  source: string,
): void {
  if (
    value !== null &&
    typeof value === "object" &&
    Object.hasOwn(value, "isolated")
  ) {
    throw new Error(`${source}: ${OBSOLETE_ISOLATED_MESSAGE}`);
  }
}
