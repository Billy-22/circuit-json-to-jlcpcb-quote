import { expect, test } from "bun:test"
import {
  getBilledPartsByNumber,
  getUnitPriceForQuantity,
} from "lib/estimate/estimate-parts-cost"
import { type BomLine, type FetchLike, lookupJlcParts } from "lib/index"
import {
  createFakeFetch,
  createFootprintShapes,
} from "./fixtures/create-fake-fetch"

const line = (id: number, name = `U${id}`): BomLine => ({
  requestedJlcPartNumber: `C${id}`,
  designators: [name],
  quantity: 1,
  comment: "IC",
})
const row = { mfr: "IC", package: "SMD", stock: 550, is_preferred: true }
const cached = (price: string, ageHours = 0) => ({
  ...row,
  price,
  price_source: "jlcpcb_website",
  price_checked_at: new Date(Date.now() - ageHours * 3600000).toISOString(),
})
const fixture = (parts: Record<string, object>, searchPrice = 4) =>
  createFakeFetch({
    catalogComponents: parts,
    components: Object.fromEntries(
      Object.keys(parts).map((id) => [id, { ...row, price: searchPrice }]),
    ),
    footprintShapes: Object.fromEntries(
      Object.keys(parts).map((id) => [
        id,
        createFootprintShapes({ smt: 2, throughHole: 0 }),
      ]),
    ),
  })

test("fresh, stale and unverified quotes use cached JLCSearch prices without supplier calls", async () => {
  const catalog = fixture({
    C7: cached("1-9:2,10-:1"),
    C8: cached("1-:3", 25),
    C9: { ...row, price: "4" },
  })
  const calls: { host: string; method: string }[] = []
  const result = await lookupJlcParts([line(7), line(8), line(9)], {
    jlcsearchBaseUrl: "https://cache-default.test",
    fetch: async (url, init) => {
      calls.push({ host: new URL(url).hostname, method: init?.method ?? "GET" })
      return catalog(url, init)
    },
  })
  expect(
    calls.every((c) => c.host === "cache-default.test" && c.method === "GET"),
  ).toBe(true)
  expect(
    result.pricedBom.map((l) => [l.part.unitPrice, l.part.priceStatus]),
  ).toEqual([
    [2, "fresh"],
    [3, "stale"],
    [4, "unverified"],
  ])
  expect(getUnitPriceForQuantity(result.pricedBom[0]!.part, 10)).toBe(1)
  expect(result.pricedBom[1]!.part.priceCheckedAt).toBeDefined()
  expect(result.warnings.join(" ")).toContain("C8 (last checked")
  expect(result.warnings.join(" ")).toContain("C9 (verification age unknown)")
})

test("preserves valid cached tier selection and combined billed quantities", async () => {
  const result = await lookupJlcParts([line(7, "U1"), line(7, "U2")], {
    fetch: fixture({ C7: cached("1-99:2,100-:1") }),
    jlcsearchBaseUrl: "https://cache-quantity.test",
  })
  const item = getBilledPartsByNumber({
    bom: result.pricedBom,
    assembledQuantity: 100,
  }).get("C7")!
  expect(item.billedQuantity).toBe(200)
  expect(item.unitPrice).toBe(1)
  expect(item.part.priceSource).toBe("jlcpcb_website")
  expect(result.warnings).toEqual([])
})

test.each([
  "1-9:2,20-:1",
  "1-10:2,10-:1",
  "1-9:2",
  "2-:2",
  "[]",
  '[{"qFrom":1,"price":2},{"qFrom":1,"price":1}]',
  '[{"qFrom":1,"qTo":9,"price":2},{"qFrom":20,"qTo":null,"price":1}]',
  "1-:1e999",
  "0x10",
])(
  "never calls an invalid or incomplete cached schedule verified: %s",
  async (price) => {
    const result = await lookupJlcParts([line(7)], {
      fetch: fixture({ C7: cached(price) }),
      jlcsearchBaseUrl: "https://invalid-cache.test",
    })
    const part = result.pricedBom[0]!.part
    expect(getUnitPriceForQuantity(part, 15)).toBe(4)
    expect(part.priceSource).toBe("jlcsearch_fallback")
    expect(part.priceStatus).toBe("unverified")
    expect(result.warnings.join(" ")).toContain("invalid or incomplete")
  },
)

test("missing refresh authorization does not cause any automatic POST", async () => {
  const catalog = fixture({ C7: cached("1-:2", 25) })
  const methods: string[] = []
  const result = await lookupJlcParts([line(7)], {
    verifyJlcpcbPrices: true,
    jlcsearchBaseUrl: "https://no-refresh-auth.test",
    fetch: (url, init) => {
      methods.push(init?.method ?? "GET")
      return catalog(url, init)
    },
  })
  expect(methods.every((m) => m === "GET")).toBe(true)
  expect(result.pricedBom[0]!.part.priceRefreshStatus).toBe("unavailable")
  expect(result.warnings.join(" ")).toContain("authorized JLCSearch session")
})

test("explicit refresh uses only its separate JLCSearch transport and is shared across quotes", async () => {
  const catalog = fixture({ C7: cached("1-:2", 25) })
  let posts = 0
  const refreshFetch: FetchLike = async (url, init) => {
    expect(new URL(url).origin).toBe("https://manual-reuse.test")
    expect(new URL(url).searchParams.get("refresh_price")).toBe("true")
    expect(init?.method).toBe("POST")
    posts++
    return Response.json({
      components: [{ lcsc: 7, ...cached("1-9:3,10-:1.5") }],
    })
  }
  const options = {
    fetch: catalog,
    refreshFetch,
    refreshPrices: true,
    jlcsearchBaseUrl: "https://manual-reuse.test",
  }
  const first = await lookupJlcParts([line(7, "U1"), line(7, "U2")], options)
  const second = await lookupJlcParts([line(7)], {
    ...options,
    fetch: fixture({
      C7: { ...cached("1-:2", 25), stock: 999, is_basic: true },
    }),
  })
  expect(posts).toBe(1)
  expect(first.pricedBom.every((l) => l.part.priceStatus === "fresh")).toBe(
    true,
  )
  expect(first.pricedBom[0]!.part.unitPrice).toBe(3)
  expect(getUnitPriceForQuantity(first.pricedBom[0]!.part, 10)).toBe(1.5)
  expect(second.pricedBom[0]!.part.priceRefreshStatus).toBe("cached")
  expect(second.pricedBom[0]!.part.stock).toBe(999)
  expect(second.pricedBom[0]!.part.isBasic).toBe(true)
  expect(first.warnings).toEqual([])
  expect(second.warnings).toEqual([])
})

test.each(["429", "offline", "malformed", "missing", "duplicate", "gapped"])(
  "retains cached prices when manual refresh is %s",
  async (failure) => {
    let calls = 0
    const result = await lookupJlcParts([line(7)], {
      fetch: fixture({ C7: cached("1-9:2,10-:1", 25) }),
      jlcsearchBaseUrl: `https://refresh-${failure}.test`,
      refreshPrices: true,
      refreshFetch: async () => {
        calls++
        if (failure === "offline") throw new Error("offline")
        if (failure === "429") return new Response(null, { status: 429 })
        if (failure === "malformed") return Response.json({ bad: true })
        const component = {
          lcsc: 7,
          ...cached(failure === "gapped" ? "1-9:3,20-:1" : "1-:3"),
        }
        return Response.json({
          components:
            failure === "missing"
              ? [{ ...component, lcsc: 70 }]
              : failure === "duplicate"
                ? [component, component]
                : [component],
        })
      },
    })
    expect(calls).toBe(1)
    const part = result.pricedBom[0]!.part
    expect(part.priceSource).toBe("jlcsearch_fallback")
    expect(part.priceStatus).toBe("stale")
    expect(getUnitPriceForQuantity(part, 10)).toBe(1)
    expect(result.warnings.join(" ")).toContain("cached prices retained")
  },
)
