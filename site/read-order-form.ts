import { validateQuoteOptions } from "../lib/estimate-jlcpcb-quote"
import type {
  AssemblyType,
  BoardMaterial,
  BoardOrderForm,
  JlcpcbQuoteOptions,
  ShippingCarrier,
  SurfaceFinish,
} from "../lib/index"

const ASSEMBLY_CHOICES: (AssemblyType | "auto")[] = [
  "auto",
  "economic",
  "standard",
  "none",
]
const FINISH_CHOICES: SurfaceFinish[] = [
  "hasl_leaded",
  "hasl_lead_free",
  "enig",
]
const MATERIAL_CHOICES: BoardMaterial[] = ["fr4", "flex"]
const CARRIER_CHOICES: ShippingCarrier[] = ["dhl", "ups"]

export type OrderFieldName =
  | "quantity"
  | "assembledQuantity"
  | "panelDesigns"
  | "pcbPanelFee"
  | "pcbBaseCost"
  | "assembly"
  | "surfaceFinish"
  | "carrier"
  | "shippingCost"
  | "shippingWeightKg"
  | "excludeUnresolved"
  | "material"
  | "thicknessMm"

type ReadField = (name: OrderFieldName) => {
  value: string
  checked?: boolean
  validity?: Pick<ValidityState, "badInput">
}

const getField = (form: HTMLFormElement, name: OrderFieldName) => {
  const field = form.elements.namedItem(name)
  if (
    !(field instanceof HTMLInputElement) &&
    !(field instanceof HTMLSelectElement)
  ) {
    throw new Error(`Order form has no "${name}" field`)
  }
  return field
}

const readOptionalNumber = (read: ReadField, name: OrderFieldName) => {
  const field = read(name)
  if (field.validity?.badInput) throw new Error(`"${name}" must be a number`)
  const text = field.value.trim()
  if (text === "") return undefined
  const amount = Number(text)
  if (!Number.isFinite(amount)) throw new Error(`"${name}" must be a number`)
  return amount
}

const readChoice = <Choice extends string>(
  value: string,
  choices: Choice[],
): Choice | undefined => choices.find((choice) => choice === value)

export const readOrderFields = (
  read: ReadField,
): { options: JlcpcbQuoteOptions; board: BoardOrderForm } => {
  const prices = {
    shippingCost: readOptionalNumber(read, "shippingCost"),
    panelDesigns: readOptionalNumber(read, "panelDesigns"),
    pcbPanelFee: readOptionalNumber(read, "pcbPanelFee"),
    pcbBaseCost: readOptionalNumber(read, "pcbBaseCost"),
  }
  validateQuoteOptions(prices)
  const assembly = readChoice(read("assembly").value, ASSEMBLY_CHOICES)
  return {
    options: {
      quantity: readOptionalNumber(read, "quantity"),
      ...prices,
      // Without assembly the field is disabled and its count is ignored.
      assembledQuantity:
        assembly === "none"
          ? undefined
          : readOptionalNumber(read, "assembledQuantity"),
      assembly,
      surfaceFinish: readChoice(read("surfaceFinish").value, FINISH_CHOICES),
      carrier: readChoice(read("carrier").value, CARRIER_CHOICES),
      shippingWeightKg: readOptionalNumber(read, "shippingWeightKg"),
      unresolvedParts: read("excludeUnresolved").checked ? "exclude" : "error",
    },
    board: {
      material: readChoice(read("material").value, MATERIAL_CHOICES),
      thicknessMm: readOptionalNumber(read, "thicknessMm"),
    },
  }
}

/** Read the order options from the page's form. */
export const readOrderForm = (form: HTMLFormElement) =>
  readOrderFields((name) => getField(form, name))
