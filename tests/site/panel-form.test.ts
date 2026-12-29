import { test } from "bun:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  type OrderFieldName,
  readOrderFields,
} from "../../site/read-order-form"

const html = readFileSync(
  new URL("../../site/index.html", import.meta.url),
  "utf8",
)

type OrderFields = Map<OrderFieldName, string>

const read = (fields: OrderFields) =>
  readOrderFields((name) => {
    const pattern = new RegExp(`<(?:input|select) name="${name}"[^>]*>`)
    const control = html.match(pattern)
    assert.ok(control, name)
    const defaultValue = control[0].match(/value="([^"]+)"/)?.[1] ?? ""
    return {
      value: fields.get(name) ?? defaultValue,
      checked: control[0].includes(" checked"),
    }
  }).options

test("web panel controls distinguish missing prices from quoted zero", () => {
  const fields: OrderFields = new Map()
  assert.equal(read(fields).unresolvedParts, "exclude")
  fields.set("assembly", "none")
  assert.equal(read(fields).assembledQuantity, undefined)
  fields.set("assembly", "economic")
  assert.equal(read(fields).assembly, "economic")
  assert.equal(read(fields).panelDesigns, undefined)
  assert.equal(read(fields).pcbPanelFee, undefined)
  assert.equal(read(fields).pcbBaseCost, undefined)
  fields.set("panelDesigns", "1")
  assert.equal(read(fields).panelDesigns, 1)
  fields.set("panelDesigns", "")
  fields.set("pcbPanelFee", "0")
  assert.throws(() => read(fields), /two distinct/)
  fields.set("panelDesigns", "1")
  assert.throws(() => read(fields), /two distinct/)
  fields.set("panelDesigns", "4")
  assert.equal(read(fields).pcbPanelFee, 0)
  fields.set("pcbPanelFee", "0.001")
  assert.throws(() => read(fields), /whole cents/)
  fields.set("pcbPanelFee", "15.75")
  fields.set("pcbBaseCost", "20.50")
  assert.equal(read(fields).panelDesigns, 4)
  assert.equal(read(fields).pcbPanelFee, 15.75)
  assert.equal(read(fields).pcbBaseCost, 20.5)
})
