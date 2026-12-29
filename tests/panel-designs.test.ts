import { test } from "bun:test"
import assert from "node:assert/strict"
import { estimateJlcpcbQuote } from "../lib/estimate-jlcpcb-quote"
import { renderQuote } from "../site/render-quote"
import { formatJlcpcbQuote } from "../lib/format-jlcpcb-quote"
import type { JlcpcbQuoteOptions } from "../lib/types"
import {
  createBoardFeatures,
  createPricedBomLine,
} from "./fixtures/create-test-order"

const quote = (options: JlcpcbQuoteOptions, bothSides = false) =>
  estimateJlcpcbQuote({
    features: createBoardFeatures({
      widthMm: 64,
      heightMm: 48,
      sidesWithComponents: bothSides ? ["top", "bottom"] : ["top"],
    }),
    bom: [createPricedBomLine()],
    options: {
      quantity: 5,
      assembledQuantity: 5,
      surfaceFinish: "hasl_leaded",
      confirmPartsPlacement: false,
      ...options,
    },
  })

test("four Economic designs add three panel fees once per order", () => {
  const one = quote({ assembly: "economic" })
  const four = quote({ assembly: "economic", panelDesigns: 4 })
  const fees = four.lineItems.filter((item) => item.key === "panel_designs")
  assert.deepEqual(
    fees.map((item) => item.cost),
    [24.72],
  )
  assert.equal(Math.round((four.assemblyTotal - one.assemblyTotal) * 100), 2472)
  assert.equal(four.summary.grandTotal.total, four.grandTotal)
  assert.equal(four.fabricationTotal, 77.57)
  const partial = quote({ panelDesigns: 4, assembledQuantity: 2 })
  assert.equal(
    partial.lineItems.find((item) => item.key === "panel_designs")?.cost,
    24.72,
  )
})

test("Standard panel fees depend on populated sides", () => {
  const options = { assembly: "standard", panelDesigns: 3 } as const
  for (const bothSides of [false, true]) {
    const result = quote(options, bothSides)
    assert.equal(
      result.lineItems.find((item) => item.key === "panel_designs")?.cost,
      bothSides ? 102.24 : 51.12,
    )
  }
})

test("single designs preserve pricing and bare panels have no assembly fee", () => {
  const assumed = quote({})
  const explicit = quote({ panelDesigns: 1 })
  assert.equal(assumed.grandTotal, explicit.grandTotal)
  assert.deepEqual(assumed.lineItems, explicit.lineItems)
  assert.equal(assumed.order.panelDesigns, 1)
  assert.ok(assumed.order.panelDesignsAssumed)
  assert.ok(!explicit.order.panelDesignsAssumed)
  assert.ok(!assumed.partial)
  assert.match(assumed.warnings.join(" "), /Assuming one design/)
  assert.equal(explicit.summary.grandTotal.label, "Grand total")
  for (const output of [formatJlcpcbQuote(assumed), renderQuote(assumed)]) {
    assert.doesNotMatch(output, /grand total(?! \(one design assumed\))/i)
    assert.match(output, /one design assumed/i)
  }
  const bare = quote({ assembly: "none", panelDesigns: 4 })
  assert.equal(bare.assemblyTotal, 0)
  assert.equal(bare.fabricationTotal, 77.57)
})

test("invalid design counts are rejected", () => {
  for (const panelDesigns of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => quote({ panelDesigns }), /design count/)
  }
})

test("customer panels use calculator rates once per order", () => {
  for (const [numLayers, quantity, designs, base, fee] of [
    [2, 5, 2, 8.9, 4.06],
    [2, 10, 4, 13.7, 12.18],
    [4, 5, 3, 31.2, 33.08],
    [4, 5, 5, 31.2, 66.17],
    [4, 10, 7, 37.4, 99.25],
    [4, 5, 10, 31.2, 148.87],
  ] as const) {
    const result = estimateJlcpcbQuote({
      features: createBoardFeatures({ numLayers, widthMm: 100, heightMm: 100 }),
      bom: [],
      options: { quantity, panelDesigns: designs, assembly: "none" },
    })
    assert.deepEqual(
      result.fabricationLineItems.slice(0, 2).map((item) => item.cost),
      [base, fee],
    )
    assert.equal(result.fabricationLineItems[1]?.confidence, "calibrated")
    assert.ok(!result.partial && !result.summary.partial)
    assert.ok(result.shippingOptions.every((item) => !item.partial))
  }
})

test("manual panel prices override only the supplied amount", () => {
  const waived = quote({ panelDesigns: 4, pcbPanelFee: 0 })
  assert.equal(waived.fabricationTotal, 27.95)
  const base = quote({ panelDesigns: 4, pcbBaseCost: 12 })
  assert.equal(base.fabricationTotal, 62.67)
  assert.ok(!waived.partial && !base.partial)
})

test("panels outside the sampled range still flag missing fees", () => {
  for (const options of [
    { panelDesigns: 11 },
    { quantity: 15 },
    { surfaceFinish: "enig" },
  ] as const) {
    const result = quote({ panelDesigns: 2, ...options })
    assert.ok(result.partial && result.summary.missingPanelFee)
  }
})

test("panel pricing stays within the calibrated sizes and layers", () => {
  for (const features of [
    { widthMm: 19 },
    { heightMm: 101 },
    { numLayers: 6 },
    { material: "flex", numLayers: 2 },
  ] as const) {
    const result = estimateJlcpcbQuote({
      features: createBoardFeatures(features),
      bom: [],
      options: {
        quantity: 5,
        panelDesigns: 3,
        assembly: "none",
        surfaceFinish: "hasl_leaded",
      },
    })
    assert.ok(result.partial && result.summary.missingPanelFee)
    assert.ok(!result.lineItems.some((item) => item.key === "pcb_panel"))
  }
})

test("unsupported panel quantities keep the offer provisional", () => {
  const result = quote({ panelDesigns: 4, quantity: 6 })
  assert.equal(result.order.panelDesigns, 4)
  assert.equal(result.fabricationTotal, 16.05)
  assert.ok(!result.lineItems.some((item) => item.key === "pcb_panel"))
  assert.ok(result.summary.unconfirmedSpecialOffer)
  assert.ok(result.summary.missingPanelFee)
  assert.equal(result.warnings.length, 2)
})

test("partial labels follow both uncertainties through all carrier totals", () => {
  for (const options of [{}, { pcbPanelFee: 12 }, { pcbBaseCost: 21 }]) {
    const result = quote({ quantity: 6, panelDesigns: 3, ...options })
    assert.ok(result.partial && result.summary.partial)
    assert.ok(result.shippingOptions.every((item) => item.partial))
    assert.equal(!!result.summary.missingPanelFee, !("pcbPanelFee" in options))
    assert.equal(
      !!result.summary.unconfirmedSpecialOffer,
      !("pcbBaseCost" in options),
    )
    for (const output of [formatJlcpcbQuote(result), renderQuote(result)]) {
      assert.doesNotMatch(output, /grand total/i)
      assert.ok((output.match(/partial total/gi) ?? []).length >= 3)
    }
  }
})

test("quoted PCB charges apply once and stay separate from assembly", () => {
  const result = quote({
    assembly: "economic",
    surfaceFinish: "hasl_lead_free",
    panelDesigns: 4,
    pcbBaseCost: 20.5,
    pcbPanelFee: 15.75,
    confirmPartsPlacement: true,
    confirmProductionFile: true,
  })
  assert.deepEqual(
    result.fabricationLineItems.map(({ key, cost }) => [key, cost]),
    [
      ["pcb_base", 20.5],
      ["pcb_panel", 15.75],
      ["lead_free_hasl", 5.3],
      ["confirm_production_file", 1.05],
    ],
  )
  assert.equal(result.fabricationTotal, 42.6)
  assert.equal(result.summary.grandTotal.total, result.grandTotal)
  assert.ok(!result.partial && !result.summary.partial)
  assert.equal(
    result.lineItems.find((i) => i.key === "panel_designs")?.cost,
    24.72,
  )
  assert.match(renderQuote(result), /Grand total/)
})

test("a confirmed offer and zero panel fee are valid even for bare boards", () => {
  const result = quote({
    assembly: "none",
    panelDesigns: 2,
    pcbPanelFee: 0,
    pcbBaseCost: 7,
  })
  assert.equal(result.fabricationTotal, 8.05)
  assert.equal(result.assemblyTotal, 0)
  assert.equal(result.summary.grandTotal.label, "Grand total")
  assert.ok(!result.partial)
})

test("reject inconsistent panel inputs instead of returning single-design pricing", () => {
  for (const panelDesigns of [undefined, 1]) {
    for (const pcbPanelFee of [0, 15.75]) {
      assert.throws(() => quote({ panelDesigns, pcbPanelFee }), /two distinct/)
    }
  }
  for (const bad of [-1, NaN, Infinity]) {
    assert.throws(
      () => quote({ panelDesigns: 2, pcbPanelFee: bad }),
      /panel fee/,
    )
    assert.throws(() => quote({ pcbBaseCost: bad }), /base cost/)
  }
})

test("area-priced boards only need the panel fee to resolve panel pricing", () => {
  const features = createBoardFeatures({ widthMm: 101, heightMm: 100 })
  const result = estimateJlcpcbQuote({
    features,
    bom: [],
    options: { assembly: "none", panelDesigns: 4, pcbPanelFee: 17 },
  })
  assert.equal(result.fabricationLineItems[0]?.cost, 31.22)
  assert.equal(result.fabricationLineItems[1]?.cost, 17)
  assert.ok(!result.partial)
})

const priceFields = ["pcbPanelFee", "pcbBaseCost", "shippingCost"] as const

const price = (key: (typeof priceFields)[number], amount: number) =>
  quote({
    panelDesigns: 4,
    pcbPanelFee: 0,
    pcbBaseCost: 20.5,
    [key]: amount,
  })

test("quoted dollars allow zero and whole cents, including 0.29", () => {
  for (const key of priceFields) {
    for (const amount of [0, 0.01, 0.29, 20.5, 15.75]) {
      assert.ok(!price(key, amount).partial)
    }
    for (const amount of [0.001, 0.005, 1.999, 20.501, 15.759]) {
      assert.throws(() => price(key, amount), /whole cents/)
    }
  }
})

const excluded = {
  line: { designators: ["U2"], quantity: 1, comment: "unresolved" },
  reason: "No matching part",
}

test("a priced panel with an unresolved part has incomplete assembly and totals", () => {
  const result = estimateJlcpcbQuote({
    features: createBoardFeatures(),
    bom: [createPricedBomLine()],
    excludedBomLines: [excluded],
    options: {
      assembly: "economic",
      panelDesigns: 4,
      pcbBaseCost: 20.5,
      pcbPanelFee: 15.75,
    },
  })
  assert.equal(result.order.assembly, "economic")
  assert.ok(result.partial && result.summary.partial)
  assert.equal(result.summary.excludedParts, true)
  assert.ok(!result.summary.missingPanelFee)
  assert.ok(result.shippingOptions.every((option) => option.partial))
  for (const output of [formatJlcpcbQuote(result), renderQuote(result)]) {
    assert.match(output, /partial total \(excludes parts\)/i)
    assert.doesNotMatch(output, /grand total|partial (pcb|board) fabrication/i)
  }
})

const estimate = (assembly: JlcpcbQuoteOptions["assembly"]) =>
  estimateJlcpcbQuote({
    features: createBoardFeatures(),
    bom: [],
    excludedBomLines: [excluded],
    options: { assembly, assembledQuantity: 5 },
  })

test("unresolved assembly cannot fall back to a bare board", () => {
  for (const service of ["economic", "standard", "auto", undefined] as const) {
    assert.throws(() => estimate(service), /all BOM lines were excluded/)
  }
  assert.equal(estimate("none").order.assembly, "none")
  const bare = estimateJlcpcbQuote({ features: createBoardFeatures(), bom: [] })
  assert.equal(bare.order.assembly, "none")
  assert.ok(!bare.partial)
})

test("an empty BOM cannot satisfy an explicit assembly request", () => {
  for (const assembly of ["economic", "standard"] as const) {
    assert.throws(
      () =>
        estimateJlcpcbQuote({
          features: createBoardFeatures(),
          bom: [],
          options: { assembly },
        }),
      /nonempty BOM/,
    )
  }
})
