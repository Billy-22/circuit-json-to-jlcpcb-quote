import { z } from "zod"
import type { JlcPart } from "../types"
import { parseApiResponse } from "./parse-api-response"

/** A row of jlcsearch's /api/search and /<category>/list.json answers */
export const jlcsearchComponent = z.object({
  lcsc: z.number(),
  mfr: z.string(),
  package: z.string(),
  category: z.string().nullish(),
  weight_grams: z.number().finite().positive().nullish().catch(undefined),
  is_basic: z.boolean().nullish(),
  is_preferred: z.boolean().nullish(),
  stock: z.number().nullish(),
  price: z.number().finite().nonnegative().nullish(),
  price1: z.number().finite().nonnegative().nullish(),
})
export type JlcsearchComponent = z.infer<typeof jlcsearchComponent>

export const jlcsearchCatalogComponent = jlcsearchComponent.extend({
  price_source: z.string().nullish(),
  price_checked_at: z.string().nullish(),
  price: z.string().nullish(),
})

const priceTierRows = z.array(
  z.object({
    qFrom: z.number().int().nonnegative().safe(),
    qTo: z.number().int().nonnegative().safe().nullable().optional(),
    price: z.number().finite().nonnegative(),
  }),
)

/** The catalog stores either JSON tiers or ranges such as "1-9:0.5,10-:0.4". */
export const parseJlcsearchPriceTiers = (
  price: string,
  source: string,
): JlcPart["priceTiers"] => {
  price = price.trim()
  const compactTier = /^(\d+)-(\d*):((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i
  const rows: unknown = price.startsWith("[")
    ? JSON.parse(price)
    : price.split(",").map((entry) => {
        const [, minimum, maximum, unitPrice] =
          compactTier.exec(entry.trim()) ?? []
        return {
          qFrom: Number(minimum),
          qTo: maximum === "" ? null : Number(maximum),
          price: Number(unitPrice),
        }
      })
  const parsed = parseApiResponse({
    schema: priceTierRows,
    json: rows,
    source,
  }).sort((a, b) => a.qFrom - b.qFrom)
  if (!parsed.length || parsed[0]!.qFrom > 1)
    throw new Error(`${source}: price tiers must cover quantity 1`)
  for (let i = 0; i < parsed.length; i++) {
    if (i && parsed[i]!.qFrom <= parsed[i - 1]!.qFrom)
      throw new Error(`${source}: duplicate price tier`)
  }
  if (!price.startsWith("[") || parsed.some((row) => row.qTo !== undefined)) {
    for (const [i, range] of parsed.entries()) {
      const next = parsed[i + 1]
      if (
        next
          ? !Number.isSafeInteger(range.qTo) ||
            range.qTo !== next.qFrom - 1 ||
            (range.qTo ?? -1) < range.qFrom
          : range.qTo !== null
      )
        throw new Error(`${source}: incomplete or overlapping price tiers`)
    }
  }
  return parsed.map(({ qFrom, price }) => ({
    fromQuantity: qFrom,
    unitPrice: price,
  }))
}

export const convertJlcsearchComponentToJlcPart = (
  component: JlcsearchComponent,
  priceTiers: JlcPart["priceTiers"] = [],
): JlcPart => {
  const unitPrice =
    priceTiers[0]?.unitPrice ?? component.price ?? component.price1
  if (unitPrice === null || unitPrice === undefined) {
    throw new Error(`jlcsearch lists no price for C${component.lcsc}`)
  }
  return {
    lcsc: `C${component.lcsc}`,
    mfr: component.mfr,
    package: component.package,
    ...(component.category && { category: component.category }),
    ...(component.weight_grams && { weightGrams: component.weight_grams }),
    isBasic: component.is_basic === true,
    isPreferred: component.is_preferred === true,
    unitPrice,
    stock: component.stock ?? null,
    priceTiers,
    // The catalog does not report billed spares.
    billing: null,
  }
}
