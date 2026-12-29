import type { FetchLike, PartLookupProgress } from "../types"
import type { createPriceLookup } from "./fetch-jlcpcb-prices"

/** Shared by every part lookup */
export interface LookupContext {
  lookupPrices?: ReturnType<typeof createPriceLookup>
  fetch: FetchLike
  jlcsearchBaseUrl: string
  onProgress?: (progress: PartLookupProgress) => void
}
