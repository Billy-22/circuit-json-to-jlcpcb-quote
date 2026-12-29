import { roundToCents } from "./estimate/create-quote-line-item"
import { estimateAdditionalFees } from "./estimate/estimate-additional-fees"
import {
  estimateAssemblyOption,
  sumLineItems,
} from "./estimate/estimate-assembly-option"
import { buildQuoteSummary } from "./estimate/build-quote-summary"
import { estimateBarePcb } from "./estimate/estimate-bare-pcb"
import { formatPercent } from "./estimate/format-percent"
import { estimateShippingOptions } from "./estimate/estimate-shipping-options"
import { getOrderQuantities } from "./estimate/get-order-quantities"
import {
  getEconomicUnavailableReasons,
  selectAssemblyType,
} from "./estimate/select-assembly-type"
import {
  JLCPCB_PRICE_TABLE_VERSION,
  landedCostPrices,
  orderDefaults,
} from "./jlcpcb-price-table"
import type {
  AssemblyOption,
  BoardFeatures,
  JlcpcbQuote,
  JlcpcbQuoteOptions,
  PricedBomLine,
} from "./types"

// Compare against a cent round trip so valid amounts like 0.29 survive
// floating point multiplication, without silently rounding quoted prices.
const validateUsd = (label: string, amount: number | undefined) => {
  if (amount === undefined) return
  const cents = Math.round(amount * 100)
  if (amount < 0 || !Number.isSafeInteger(cents) || cents / 100 !== amount) {
    throw new Error(`${label} must be a non-negative USD amount in whole cents`)
  }
}

/** Validate before any network lookups as well as for direct estimates. */
export const validateQuoteOptions = (options: JlcpcbQuoteOptions) => {
  const { panelDesigns = 1, pcbPanelFee } = options
  if (!Number.isSafeInteger(panelDesigns) || panelDesigns < 1) {
    throw new Error("Panel design count must be a positive integer")
  }
  validateUsd("PCB panel fee", pcbPanelFee)
  validateUsd("PCB base cost", options.pcbBaseCost)
  validateUsd("Shipping cost", options.shippingCost)
  if (pcbPanelFee !== undefined && panelDesigns < 2) {
    throw new Error("A PCB panel fee requires at least two distinct designs")
  }
  return panelDesigns
}

const ASSEMBLY_SERVICES: AssemblyOption["assembly"][] = ["economic", "standard"]

/**
 * Price a board from its features and priced BOM. Pure: no network, so real
 * orders can be replayed against it in tests.
 *
 * The quote keeps three things apart: board fabrication at the standard
 * price, additional fees the design triggers (each with its reason and how
 * to avoid it), and assembly, priced for both Economic and Standard PCBA.
 */
export const estimateJlcpcbQuote = (order: {
  features: BoardFeatures
  bom: PricedBomLine[]
  options?: JlcpcbQuoteOptions
  excludedBomLines?: JlcpcbQuote["excludedBomLines"]
  warnings?: string[]
}): JlcpcbQuote => {
  const { features, bom } = order
  const options = order.options ?? {}
  const { quantity, assembledQuantity: requestedAssembledQuantity } =
    getOrderQuantities(options)
  const panelDesigns = validateQuoteOptions(options)
  const panelDesignsAssumed = options.panelDesigns === undefined
  const excludedBomLines = order.excludedBomLines ?? []
  const excludedParts = excludedBomLines.length > 0
  if (excludedParts && !bom.length && options.assembly !== "none") {
    throw new Error(
      "Cannot estimate assembly because all BOM lines were excluded. Resolve the parts or explicitly request bare PCBs.",
    )
  }
  const surfaceFinish = options.surfaceFinish ?? orderDefaults.surfaceFinish

  const fabrication = estimateBarePcb({
    features,
    quantity,
    surfaceFinish,
    confirmProductionFile: options.confirmProductionFile !== false,
    panelDesigns,
    pcbPanelFee: options.pcbPanelFee,
    pcbBaseCost: options.pcbBaseCost,
  })
  const missingPanelFee =
    panelDesigns > 1 &&
    !fabrication.lineItems.some((item) => item.key === "pcb_panel")
  const { unconfirmedSpecialOffer } = fabrication
  const partial = missingPanelFee || unconfirmedSpecialOffer || excludedParts
  const review = estimateAdditionalFees({
    features,
    quantity,
    boardCost: fabrication.boardCost,
  })

  const assembly = selectAssemblyType({
    features,
    bom,
    assembledQuantity: requestedAssembledQuantity,
    requestedAssembly: options.assembly,
  })
  const assembledQuantity = assembly === "none" ? 0 : requestedAssembledQuantity
  const assemblyOptions =
    assembly === "none"
      ? []
      : ASSEMBLY_SERVICES.map((service) =>
          estimateAssemblyOption({
            assembly: service,
            features,
            bom,
            assembledQuantity,
            options,
          }),
        )
  const selectedOption = assemblyOptions.find(
    (option) => option.assembly === assembly,
  )

  const lineItems = [
    ...fabrication.lineItems,
    ...review.additionalFees,
    ...(selectedOption?.lineItems ?? []),
  ]
  const fabricationTotal = sumLineItems(fabrication.lineItems, "cost")
  const merchandise = {
    total: sumLineItems(lineItems, "cost"),
    lowTotal: sumLineItems(lineItems, "lowCost"),
    highTotal: sumLineItems(lineItems, "highCost"),
  }
  const carrier = options.carrier ?? orderDefaults.carrier
  const salesTaxRate =
    options.salesTaxRate ?? landedCostPrices.defaultSalesTaxRate
  const isDefaultSalesTaxRate = options.salesTaxRate === undefined
  const shippingOptions = estimateShippingOptions({
    features,
    bom,
    assembly,
    quantity,
    assembledQuantity,
    merchandise,
    selectedCarrier: carrier,
    shippingCost: options.shippingCost,
    shippingWeightKg: options.shippingWeightKg,
    salesTaxRate,
  })
  if (partial) {
    for (const option of shippingOptions) option.partial = true
  }
  const selectedShipping = shippingOptions.find(
    (option) => option.carrier === carrier,
  )
  if (!selectedShipping) throw new Error(`No shipping option for ${carrier}`)
  return {
    ...(partial ? { partial: true } : {}),
    currency: "USD",
    priceTableVersion: JLCPCB_PRICE_TABLE_VERSION,
    order: {
      quantity,
      assembledQuantity,
      assembly,
      surfaceFinish,
      carrier,
      panelDesigns,
      ...(panelDesignsAssumed ? { panelDesignsAssumed: true } : {}),
    },
    features,
    destination: {
      country: "US",
      importTaxRate: landedCostPrices.importTaxRate,
      salesTaxRate,
      isDefaultSalesTaxRate,
      note: `Shipping and taxes assume delivery to the United States with duties paid: ${formatPercent(landedCostPrices.importTaxRate)} import duties and ${formatPercent(salesTaxRate)} sales tax${isDefaultSalesTaxRate ? " (the rate on tscircuit's orders; it depends on the delivery address)" : ""}. Other destinations are not modelled.`,
    },
    summary: buildQuoteSummary({
      panelDesignsAssumed,
      excludedParts,
      missingPanelFee,
      unconfirmedSpecialOffer,
      quantity,
      assembledQuantity,
      fabricationLineItems: fabrication.lineItems,
      additionalFees: review.additionalFees,
      selectedAssembly: selectedOption,
      economicUnavailableReasons:
        assembly === "none"
          ? []
          : getEconomicUnavailableReasons({
              features,
              bom,
              assembledQuantity,
            }),
      selectedShipping,
    }),
    fabricationLineItems: fabrication.lineItems,
    fabricationTotal,
    fabricationPerBoard: roundToCents(fabricationTotal / quantity),
    additionalFees: review.additionalFees,
    additionalFeesTotal: sumLineItems(review.additionalFees, "cost"),
    assemblyOptions,
    assemblyTotal: selectedOption?.total ?? 0,
    lineItems,
    bom: assembly === "none" ? [] : bom,
    excludedBomLines,
    ...merchandise,
    shippingOptions,
    grandTotal: selectedShipping.grandTotal,
    lowGrandTotal: selectedShipping.lowGrandTotal,
    highGrandTotal: selectedShipping.highGrandTotal,
    warnings: [
      ...(order.warnings ?? []),
      ...fabrication.warnings,
      ...(panelDesignsAssumed
        ? [
            "Assuming one design per panel. Specify the distinct design count for mixed panels.",
          ]
        : []),
      ...(excludedParts
        ? [
            `Partial quote. Excluded unresolved BOM lines: ${excludedBomLines.length}.`,
          ]
        : []),
      ...(missingPanelFee
        ? [
            `PCB fabrication excludes the extra charge for ${panelDesigns} different designs. Supply the quoted PCB panel fee to include it.`,
          ]
        : []),
      ...(unconfirmedSpecialOffer
        ? [
            "Special offer eligibility is unknown for this panel. Supply the quoted engineering and board cost to replace the provisional base price.",
          ]
        : []),
      ...review.warnings,
      ...(selectedOption?.warnings ?? []),
    ],
  }
}
