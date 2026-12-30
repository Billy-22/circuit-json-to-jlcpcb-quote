import { z } from "zod"
import type { JlcPart, LcscPartNumber } from "../types"
import { fetchJsonWithRetry } from "./fetch-json-with-retry"
import {
  convertJlcsearchComponentToJlcPart,
  jlcsearchCatalogComponent,
  jlcsearchComponent,
} from "./jlcsearch-component"
import type { LookupContext } from "./lookup-context"
import { parseApiResponse } from "./parse-api-response"
import {
  isFreshPrice,
  readCatalogPrice,
  PRICE_MAX_AGE_MS,
  type PriceRefreshResult,
} from "./refresh-jlcsearch-prices"

const searchResponse = z.object({ components: z.array(jlcsearchComponent) })
const catalogResponse = z.object({
  components: z.array(jlcsearchCatalogComponent),
})

/**
 * Read the exact catalog part and its price tiers. Search can supply a unit
 * price when the catalog has no pricing for that part.
 */
export const fetchJlcsearchPart = async (
  lcsc: LcscPartNumber,
  ctx: LookupContext,
): Promise<JlcPart | null> => {
  const source = `jlcsearch for ${lcsc}`
  const catalogUrl = `${ctx.jlcsearchBaseUrl}/components/list.json?search=${lcsc}&full=true&limit=5`
  const catalog = await fetchJsonWithRetry({ url: catalogUrl }, ctx)
  const catalogParts =
    catalog.status === 404
      ? []
      : parseApiResponse({
          schema: catalogResponse,
          json: catalog.json,
          source,
        }).components
  let catalogPart = catalogParts.find(
    (candidate) => `C${candidate.lcsc}` === lcsc,
  )
  const refresh: PriceRefreshResult | undefined = ctx.refreshPrice
    ? await ctx.refreshPrice(lcsc)
    : ctx.refreshRequested
      ? { status: "unavailable" as const }
      : undefined
  if (refresh?.component)
    catalogPart = catalogPart
      ? {
          ...catalogPart,
          price: refresh.component.price,
          price_source: refresh.component.price_source,
          price_checked_at: refresh.component.price_checked_at,
        }
      : refresh.component
  const withPriceSource = (part: JlcPart, fromCatalog: boolean): JlcPart => {
    const checkedAt = fromCatalog ? catalogPart?.price_checked_at : undefined
    const age = Date.now() - Date.parse(checkedAt ?? "")
    const verified =
      fromCatalog && catalogPart ? isFreshPrice(catalogPart) : false
    return {
      ...part,
      priceSource: verified ? "jlcpcb_website" : "jlcsearch_fallback",
      ...(checkedAt && Number.isFinite(age) && { priceCheckedAt: checkedAt }),
      priceStatus: verified
        ? "fresh"
        : fromCatalog &&
            catalogPart?.price_source === "jlcpcb_website" &&
            age > PRICE_MAX_AGE_MS
          ? "stale"
          : "unverified",
      ...(refresh && { priceRefreshStatus: refresh.status }),
    }
  }
  if (catalogPart) {
    try {
      const cached = readCatalogPrice(catalogPart)
      if (cached)
        return withPriceSource(
          convertJlcsearchComponentToJlcPart(
            { ...catalogPart, price: cached.unitPrice },
            cached.priceTiers,
          ),
          true,
        )
    } catch {
      ctx.onPriceWarning?.(
        lcsc,
        "Cached price tiers are invalid or incomplete; using the search unit price instead.",
      )
    }
  }

  const url = `${ctx.jlcsearchBaseUrl}/api/search?q=${lcsc}&limit=20`
  const { json, status } = await fetchJsonWithRetry({ url }, ctx)
  if (status === 404) return null
  const { components } = parseApiResponse({
    schema: searchResponse,
    json,
    source,
  })
  const component = components.find(
    (candidate) => `C${candidate.lcsc}` === lcsc,
  )
  if (!component) return null
  // A catalog row can still have shipping metadata when search supplies the price.
  return withPriceSource(
    convertJlcsearchComponentToJlcPart({
      ...component,
      category: catalogPart?.category ?? component.category,
      weight_grams: catalogPart?.weight_grams ?? component.weight_grams,
    }),
    false,
  )
}
