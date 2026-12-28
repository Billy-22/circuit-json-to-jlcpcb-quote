import { test } from "bun:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { readOrderForm } from "../../site/read-order-form"

test("web panel controls distinguish missing prices from quoted zero", () => {
  const html = readFileSync(
    new URL("../../site/index.html", import.meta.url),
    "utf8",
  )
  const fields = new Map<string, string>()
  const controls = /<(?:input|select) name="([^"]+)"[^>]*>/g
  for (const [tag, name] of html.matchAll(controls)) {
    if (name) fields.set(name, tag.match(/value="([^"]+)"/)?.[1] ?? "")
  }
  // Use the page's own field names and defaults in a DOM-free test runner.
  class Input {
    value: string
    constructor(value: string) {
      this.value = value
    }
  }
  const form = {
    elements: {
      namedItem(name: string) {
        const value = fields.get(name)
        assert.ok(value !== undefined, name)
        return new Input(value)
      },
    },
  } as unknown as HTMLFormElement
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "HTMLInputElement",
  )
  Object.defineProperty(globalThis, "HTMLInputElement", {
    value: Input,
    configurable: true,
  })
  try {
    const read = () => readOrderForm(form).options
    assert.equal(read().panelDesigns, undefined)
    assert.equal(read().pcbPanelFee, undefined)
    assert.equal(read().pcbBaseCost, undefined)
    fields.set("panelDesigns", "1")
    assert.equal(read().panelDesigns, 1)
    fields.set("panelDesigns", "")
    fields.set("pcbPanelFee", "0")
    assert.throws(read, /two distinct/)
    fields.set("panelDesigns", "1")
    assert.throws(read, /two distinct/)
    fields.set("panelDesigns", "4")
    assert.equal(read().pcbPanelFee, 0)
    fields.set("pcbPanelFee", "0.001")
    assert.throws(read, /whole cents/)
    fields.set("pcbPanelFee", "15.75")
    fields.set("pcbBaseCost", "20.50")
    assert.equal(read().panelDesigns, 4)
    assert.equal(read().pcbPanelFee, 15.75)
    assert.equal(read().pcbBaseCost, 20.5)
  } finally {
    if (original)
      Object.defineProperty(globalThis, "HTMLInputElement", original)
    else Reflect.deleteProperty(globalThis, "HTMLInputElement")
  }
})
