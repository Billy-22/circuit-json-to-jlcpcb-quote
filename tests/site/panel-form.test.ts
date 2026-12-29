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

test("web form reads the distinct panel design count", () => {
  const fields: OrderFields = new Map()
  assert.equal(read(fields).unresolvedParts, "exclude")
  fields.set("assembly", "none")
  assert.equal(read(fields).assembledQuantity, undefined)
  fields.set("assembly", "economic")
  assert.equal(read(fields).assembly, "economic")
  assert.equal(read(fields).panelDesigns, undefined)
  fields.set("panelDesigns", "1")
  assert.equal(read(fields).panelDesigns, 1)
  fields.set("panelDesigns", "4")
  assert.equal(read(fields).panelDesigns, 4)
  fields.set("panelDesigns", "1.5")
  assert.throws(() => read(fields), /positive integer/)
})
