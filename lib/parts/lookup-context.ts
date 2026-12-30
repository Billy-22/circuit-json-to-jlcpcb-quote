import type { FetchLike, PartLookupProgress } from "../types"
import type { createJlcsearchPriceRefresh } from "./refresh-jlcsearch-prices"

/** Shared by every part lookup */
export interface LookupContext {
  refreshPrice?: ReturnType<typeof createJlcsearchPriceRefresh>
  refreshRequested?: boolean
  onPriceWarning?: (lcsc: string, message: string) => void
  fetch: FetchLike
  jlcsearchBaseUrl: string
  onProgress?: (progress: PartLookupProgress) => void
}
