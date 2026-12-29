import { expect, test } from "bun:test"
import {
  getBilledPartsByNumber,
  getUnitPriceForQuantity,
} from "lib/estimate/estimate-parts-cost"
import { type BomLine, type FetchLike, lookupJlcParts } from "lib/index"
import { createFakeFetch } from "./fixtures/create-fake-fetch"

const line = (id: number, designator: string): BomLine => ({
  requestedJlcPartNumber: `C${id}`,
  designators: [designator],
  quantity: 1,
  comment: "IC",
})
const row = { mfr: "IC", package: "SMD", stock: 550, is_preferred: true }
const tier = (
  startNumber: number,
  endNumber: number,
  productPrice: number,
) => ({ startNumber, endNumber, productPrice })
const response = (list: unknown[]) =>
  Response.json({ code: 200, data: { componentPageInfo: { list } } })
const lookup = (bom: BomLine[], fetch: FetchLike) =>
  lookupJlcParts(bom, {
    fetch,
    jlcsearchBaseUrl: "https://jlcsearch.test",
    verifyJlcpcbPrices: true,
  })

test("uses exact supplier tiers for the combined billed quantities on 100 boards", async () => {
  const parts = [
    {
      id: 5736265,
      price: "1-99:3.8883,100-:3.0032",
      first: 3.9867,
      from: 100,
      bulk: 2.8887,
    },
    {
      id: 19626875,
      price: "1-95:1.1294,96-:0.6688",
      first: 0.9869,
      from: 96,
      bulk: 0.5768,
    },
    {
      id: 129330,
      price: "1-99:0.5196,100-:0.2951",
      first: 0.4624,
      from: 100,
      bulk: 0.2615,
    },
  ]
  const catalog = createFakeFetch({
    catalogComponents: Object.fromEntries(
      parts.map((p) => [`C${p.id}`, { ...row, price: p.price }]),
    ),
  })
  const calls: string[] = []
  const result = await lookup(
    [...parts.map((p, i) => line(p.id, `U${i}`)), line(129330, "U3")],
    async (url, init) => {
      if (new URL(url).hostname !== "jlcpcb.com") return catalog(url, init)
      const { keyword } = JSON.parse(init?.body ?? "{}")
      calls.push(keyword)
      const p = parts.find((p) => `C${p.id}` === keyword)!
      return response([
        { componentCode: "C999", componentPrices: [tier(1, -1, 999)] },
        {
          componentCode: keyword,
          componentPrices: [
            tier(p.from, -1, p.bulk),
            tier(1, p.from - 1, p.first),
          ],
        },
      ])
    },
  )
  expect(calls.sort()).toEqual(["C129330", "C19626875", "C5736265"])
  const billed = getBilledPartsByNumber({
    bom: result.pricedBom,
    assembledQuantity: 100,
  })
  for (const p of parts) {
    const item = billed.get(`C${p.id}`)!
    expect(item.billedQuantity).toBe(p.id === 129330 ? 200 : 100)
    expect(item.unitPrice).toBe(p.bulk)
    expect(item.part).toMatchObject({
      priceSource: "jlcpcb_website",
      stock: 550,
      isPreferred: true,
    })
    expect(getUnitPriceForQuantity(item.part, 1)).toBe(p.first)
    expect(getUnitPriceForQuantity(item.part, p.from - 1)).toBe(p.first)
    expect(getUnitPriceForQuantity(item.part, p.from)).toBe(p.bulk)
  }
})

test("reuses fresh verified prices and checks expired ones", async () => {
  const verified = { ...row, price: "1-:2", price_source: "jlcpcb_website" }
  const catalog = createFakeFetch({
    catalogComponents: {
      C7: { ...verified, price_checked_at: new Date().toISOString() },
      C8: {
        ...verified,
        price_checked_at: new Date(Date.now() - 25 * 3600000).toISOString(),
      },
    },
  })
  const calls: string[] = []
  const result = await lookup(
    [line(7, "U1"), line(8, "U2")],
    async (url, init) => {
      if (init?.method !== "POST") return catalog(url, init)
      const { keyword } = JSON.parse(init.body!)
      calls.push(keyword)
      return response([
        { componentCode: keyword, componentPrices: [tier(1, -1, 4)] },
      ])
    },
  )
  expect(calls).toEqual(["C8"])
  expect(result.pricedBom.map((l) => l.part.unitPrice)).toEqual([2, 4])
})

const exact = { componentCode: "C7", componentPrices: [tier(1, -1, 5)] }
test.each([
  () => response([{ ...exact, componentCode: "C70" }]),
  () => response([exact, exact]),
  () =>
    response([{ ...exact, componentPrices: [tier(1, 9, 2), tier(11, -1, 1)] }]),
  () => response([{ ...exact, componentPrices: [tier(1, -1, -2)] }]),
  () => new Response(null, { status: 429 }),
  () => {
    throw new Error("offline")
  },
])(
  "warns and preserves catalog breaks on an unusable supplier response %#",
  async (reply) => {
    const catalog = createFakeFetch({
      catalogComponents: { C7: { ...row, price: "1-9:2,10-:1" } },
    })
    const result = await lookup([line(7, "U1")], async (url, init) =>
      init?.method === "POST" ? reply() : catalog(url, init),
    )
    const part = result.pricedBom[0]!.part
    expect(part.priceSource).toBe("jlcsearch_fallback")
    expect(getUnitPriceForQuantity(part, 10)).toBe(1)
    expect(result.warnings.join(" ")).toContain(
      "Could not verify JLCPCB prices for C7",
    )
  },
)
