import { z } from "zod"
import type { FetchLike, JlcPart, LcscPartNumber } from "../types"

const endpoint =
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2"

const responseSchema = z.object({
  code: z.literal(200),
  data: z.object({
    componentPageInfo: z.object({
      list: z.array(
        z.object({ componentCode: z.string(), componentPrices: z.unknown() }),
      ),
    }),
  }),
})
const pricesSchema = z.array(
  z.object({
    startNumber: z.number().int().positive().safe(),
    endNumber: z.number().int().safe().nullable(),
    productPrice: z.number().finite().positive(),
  }),
)

/** The estimator stores lower bounds only. Never extend a partial or gapped
 * supplier schedule across quantities it didn't cover. */
const fetchPrices = async (
  lcsc: LcscPartNumber,
  fetch: FetchLike,
): Promise<JlcPart["priceTiers"] | null> => {
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        currentPage: 1,
        pageSize: 25,
        keyword: lcsc,
        searchSource: "search",
        searchType: 2,
        componentBrandList: [],
        componentSpecificationList: [],
        componentAttributeList: [],
        paramList: [],
      }),
    })
    if (!response.ok) return null
    const body = responseSchema.parse(await response.json())
    const matches = body.data.componentPageInfo.list.filter(
      (row) => row.componentCode === lcsc,
    )
    if (matches.length !== 1) return null
    const prices = pricesSchema
      .parse(matches[0]?.componentPrices)
      .sort((a, b) => a.startNumber - b.startNumber)
    if (prices[0]?.startNumber !== 1) return null
    for (const [i, tier] of prices.entries()) {
      const next = prices[i + 1]
      if (next) {
        if (
          next.startNumber <= tier.startNumber ||
          tier.endNumber !== next.startNumber - 1
        )
          return null
      } else if (tier.endNumber !== -1 && tier.endNumber !== null) {
        return null
      }
    }
    return prices.map(({ startNumber, productPrice }) => ({
      fromQuantity: startNumber,
      unitPrice: productPrice,
    }))
  } catch {
    // This additional supplier check is optional. The caller warns on fallback.
    return null
  }
}

/** Share concurrent checks for duplicate BOM lines within this quote only. */
export const createPriceLookup = (fetch: FetchLike) => {
  const requests = new Map<LcscPartNumber, ReturnType<typeof fetchPrices>>()
  return (lcsc: LcscPartNumber) => {
    const existing = requests.get(lcsc)
    if (existing) return existing
    const request = fetchPrices(lcsc, fetch)
    requests.set(lcsc, request)
    return request
  }
}
