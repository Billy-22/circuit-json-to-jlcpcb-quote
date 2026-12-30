import type { FetchLike, LcscPartNumber, PriceRefreshStatus } from "../types"
import {
  jlcsearchCatalogComponent,
  parseJlcsearchPriceTiers,
  type JlcsearchComponent,
} from "./jlcsearch-component"

export type CatalogPart = Omit<JlcsearchComponent, "price"> & {
  price?: string | null
  price_source?: string | null
  price_checked_at?: string | null
}

export interface PriceRefreshResult {
  status: PriceRefreshStatus
  component?: CatalogPart
}

export const PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Validate coverage before trusting freshness metadata or dropping bounds. */
export const readCatalogPrice = (part: CatalogPart) => {
  const price = part.price?.trim()
  if (!price) return null
  const value = Number(price)
  if (
    /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(price) &&
    Number.isFinite(value) &&
    value >= 0
  )
    return { unitPrice: value, priceTiers: [] }
  const priceTiers = parseJlcsearchPriceTiers(
    price,
    `jlcsearch for C${part.lcsc}`,
  )
  return { unitPrice: priceTiers[0]!.unitPrice, priceTiers }
}

export const isFreshPrice = (part: CatalogPart, now = Date.now()) => {
  const age = now - Date.parse(part.price_checked_at ?? "")
  return (
    part.price_source === "jlcpcb_website" &&
    age >= 0 &&
    age <= PRICE_MAX_AGE_MS
  )
}

interface OriginState {
  tail: Promise<unknown>
  nextAt: number
  blockedUntil: number
  pending: number
  parts: Map<
    LcscPartNumber,
    { until: number; result: Promise<PriceRefreshResult> }
  >
}

/**
 * Manual refresh is deliberately separate from normal cached GETs. Share
 * pacing, in-flight requests and short cooldowns across quotes in this process.
 * JLCSearch owns the durable cache and its paced background demand worker.
 */
export const createPriceRefreshPool = ({
  now = Date.now,
  wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}: {
  now?: () => number
  wait?: (ms: number) => Promise<unknown>
} = {}) => {
  const origins = new Map<string, OriginState>()
  return (baseUrl: string, fetch: FetchLike) => {
    const base = new URL(baseUrl).href.replace(/\/+$/, "")
    let state = origins.get(base)
    if (!state) {
      state = {
        tail: Promise.resolve(),
        nextAt: 0,
        blockedUntil: 0,
        pending: 0,
        parts: new Map(),
      }
      origins.set(base, state)
    }
    const host = state
    let remaining = 10
    return (lcsc: LcscPartNumber): Promise<PriceRefreshResult> => {
      if (!/^C[1-9]\d*$/.test(lcsc))
        return Promise.resolve({ status: "failed" })
      for (const [id, entry] of host.parts) {
        if (entry.until <= now()) host.parts.delete(id)
      }
      const existing = host.parts.get(lcsc)
      if (existing)
        return existing.result.then((result) =>
          result.component ? { ...result, status: "cached" } : result,
        )
      if (remaining <= 0 || host.pending >= 10 || host.blockedUntil > now())
        return Promise.resolve({ status: "throttled" })
      remaining--
      host.pending++
      const result = host.tail.then<PriceRefreshResult>(async () => {
        if (host.blockedUntil > now()) return { status: "throttled" }
        await wait(Math.max(0, host.nextAt - now()))
        if (host.blockedUntil > now()) return { status: "throttled" }
        host.nextAt = now() + 1000
        try {
          const url = `${base}/components/list.json?search=${lcsc}&full=true&limit=5&refresh_price=true`
          const response = await fetch(url, {
            method: "POST",
            signal: AbortSignal.timeout(5000),
          })
          if (response.status === 429 || response.status >= 500) {
            const retryAfter = response.headers?.get("retry-after")
            const seconds = Number(retryAfter)
            const retryAt = retryAfter
              ? Number.isFinite(seconds)
                ? now() + seconds * 1000
                : Date.parse(retryAfter)
              : NaN
            host.blockedUntil = Math.max(
              host.blockedUntil,
              now() + 60_000,
              Number.isFinite(retryAt) ? retryAt : 0,
            )
            return { status: "throttled" }
          }
          if (response.status === 401 || response.status === 403)
            return { status: "unavailable" }
          if (!response.ok) return { status: "failed" }
          const body = (await response.json()) as { components?: unknown[] }
          if (!Array.isArray(body.components)) return { status: "failed" }
          const matches = body.components
            .map((value) => jlcsearchCatalogComponent.parse(value))
            .filter((part) => `C${part.lcsc}` === lcsc)
          const part = matches.length === 1 ? matches[0] : undefined
          if (!part || !readCatalogPrice(part) || !isFreshPrice(part, now()))
            return { status: "failed" }
          return { status: "refreshed", component: part }
        } catch {
          host.blockedUntil = Math.max(host.blockedUntil, now() + 60_000)
          return { status: "failed" }
        }
      })
      host.tail = result.finally(() => {
        host.pending--
      })
      host.parts.set(lcsc, { until: now() + 5 * 60_000, result })
      void result.then((value) => {
        // An unauthenticated caller must not cache a denial for staff callers.
        const entry = host.parts.get(lcsc)
        if (entry?.result !== result) return
        if (value.status === "unavailable") host.parts.delete(lcsc)
        else entry.until = now() + 5 * 60_000
      })
      return result
    }
  }
}

export const createJlcsearchPriceRefresh = createPriceRefreshPool()
