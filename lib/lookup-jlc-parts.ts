import { lookupRetry } from "./jlcpcb-price-table"
import { createJlcsearchPriceRefresh } from "./parts/refresh-jlcsearch-prices"
import type { LookupContext } from "./parts/lookup-context"
import {
  type BomLineResolution,
  resolveBomLine,
} from "./parts/resolve-bom-line"
import type { BomLine, FetchLike, JlcpcbQuote, PricedBomLine } from "./types"

/**
 * Resolve every line with a few lookups in flight at once. Each lookup is
 * mostly waiting on jlcsearch, so this cuts the time roughly by the number
 * of concurrent lookups. Results keep the BOM's order.
 */
const resolveBomLines = async (
  bom: BomLine[],
  ctx: LookupContext,
): Promise<BomLineResolution[]> => {
  const resolutions: BomLineResolution[] = []
  let nextIndex = 0
  let completedLines = 0
  const workerCount = Math.min(lookupRetry.concurrentLookups, bom.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < bom.length) {
        const index = nextIndex++
        const line = bom[index]
        if (!line) continue
        resolutions[index] = await resolveBomLine(line, ctx)
        completedLines++
        ctx.onProgress?.({ completedLines, totalLines: bom.length })
      }
    }),
  )
  return resolutions
}

/**
 * Price every BOM line from jlcsearch. The input lines are not modified.
 */
export const lookupJlcParts = async (
  bom: BomLine[],
  ctx: Pick<LookupContext, "fetch" | "jlcsearchBaseUrl" | "onProgress"> & {
    refreshPrices?: boolean
    refreshFetch?: FetchLike
    verifyJlcpcbPrices?: boolean
  },
): Promise<{
  pricedBom: PricedBomLine[]
  unresolvedBomLines: JlcpcbQuote["excludedBomLines"]
  warnings: string[]
}> => {
  const pricedBom: PricedBomLine[] = []
  const unresolvedBomLines: JlcpcbQuote["excludedBomLines"] = []
  const warnings: string[] = []
  const cachedParts = new Set<string>()
  const refreshProblems = new Map<string, string>()
  const priceWarnings = new Map<string, string>()
  const refreshRequested = ctx.refreshPrices ?? ctx.verifyJlcpcbPrices ?? false
  const refreshPrice =
    refreshRequested && ctx.refreshFetch
      ? createJlcsearchPriceRefresh(ctx.jlcsearchBaseUrl, ctx.refreshFetch)
      : undefined
  for (const resolution of await resolveBomLines(bom, {
    ...ctx,
    refreshPrice,
    refreshRequested,
    onPriceWarning: (lcsc, message) => priceWarnings.set(lcsc, message),
  })) {
    if (resolution.status === "unresolved") {
      unresolvedBomLines.push({
        line: resolution.line,
        reason: resolution.reason,
      })
      continue
    }
    pricedBom.push(resolution.line)
    const { part, matchMethod, designators, comment } = resolution.line
    if (part.priceStatus !== "fresh")
      cachedParts.add(
        `${part.lcsc} (${part.priceCheckedAt ? `last checked ${part.priceCheckedAt}` : "verification age unknown"})`,
      )
    if (
      part.priceRefreshStatus &&
      !["refreshed", "cached"].includes(part.priceRefreshStatus)
    )
      refreshProblems.set(part.lcsc, part.priceRefreshStatus)
    if (matchMethod === "passive_spec") {
      warnings.push(
        `${designators.join(",")}: no part number given, matched "${comment}" to ${part.lcsc} (${part.mfr})`,
      )
    }
    if (resolution.assumedManualJoint) {
      warnings.push(
        `${designators.join(",")}: no catalog footprint for ${part.lcsc}. Estimated one manual solder joint per placement.`,
      )
    }
  }
  if (cachedParts.size)
    warnings.push(
      `Using cached JLCSearch prices not verified within 24 hours: ${[...cachedParts].join(", ")}. Prices may differ at checkout.`,
    )
  for (const [lcsc, status] of refreshProblems) {
    const reason =
      status === "unavailable"
        ? "An authorized JLCSearch session is required."
        : status === "throttled"
          ? "Try again after the refresh cooldown."
          : "The refresh service did not return usable verified prices."
    warnings.push(
      `${lcsc}: manual price refresh ${status}; cached prices retained. ${reason}`,
    )
  }
  for (const [lcsc, message] of priceWarnings)
    warnings.push(`${lcsc}: ${message}`)
  return { pricedBom, unresolvedBomLines, warnings }
}
