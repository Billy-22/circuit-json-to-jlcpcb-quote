import { expect, test } from "bun:test"
import { createPriceRefreshPool } from "lib/parts/refresh-jlcsearch-prices"
import type { FetchLike } from "lib/types"

const harness = () => {
  let clock = Date.UTC(2026, 11, 30)
  return {
    pool: createPriceRefreshPool({
      now: () => clock,
      wait: async (ms) => {
        clock += ms
      },
    }),
    now: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
    reply: (url: string) =>
      Response.json({
        components: [
          {
            lcsc: Number(new URL(url).searchParams.get("search")!.slice(1)),
            mfr: "IC",
            package: "SMD",
            price: "1-9:2,10-:1",
            price_source: "jlcpcb_website",
            price_checked_at: new Date(clock).toISOString(),
          },
        ],
      }),
  }
}

test("paces distinct requests and coalesces a part across independent quotes", async () => {
  const h = harness()
  const times: number[] = []
  let active = 0,
    peak = 0
  const fetch: FetchLike = async (url) => {
    times.push(h.now())
    active++
    peak = Math.max(peak, active)
    await Promise.resolve()
    active--
    return h.reply(url)
  }
  const a = h.pool("https://queue.test", fetch),
    b = h.pool("https://queue.test", fetch)
  const result = await Promise.all([a("C1"), b("C1"), a("C2"), b("C3")])
  expect(times).toHaveLength(3)
  expect(peak).toBe(1)
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1000)
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1000)
  expect(result[1]!.status).toBe("cached")
})

test("manual cooldown prevents repeated requests until it expires", async () => {
  const h = harness()
  let calls = 0
  const fetch: FetchLike = async (url) => {
    calls++
    return h.reply(url)
  }
  expect((await h.pool("https://queue.test", fetch)("C1")).status).toBe(
    "refreshed",
  )
  h.advance(4 * 60_000)
  expect((await h.pool("https://queue.test", fetch)("C1")).status).toBe(
    "cached",
  )
  expect(calls).toBe(1)
  h.advance(60_001)
  expect((await h.pool("https://queue.test", fetch)("C1")).status).toBe(
    "refreshed",
  )
  expect(calls).toBe(2)
})

test("canonical URL aliases share the same cooldown", async () => {
  const h = harness()
  let calls = 0
  const fetch: FetchLike = async (url) => {
    calls++
    return h.reply(url)
  }
  await h.pool("https://QUEUE.test:443/", fetch)("C1")
  expect((await h.pool("https://queue.test", fetch)("C1")).status).toBe(
    "cached",
  )
  expect(calls).toBe(1)
})

test.each(["seconds", "date"])(
  "429 honors Retry-After (%s), cancels queued work and never retries inline",
  async (kind) => {
    const h = harness()
    let calls = 0
    const deadline = h.now() + 120_000
    const fetch: FetchLike = async (url) => {
      calls++
      return calls === 1
        ? new Response(null, {
            status: 429,
            headers: {
              "Retry-After":
                kind === "seconds" ? "120" : new Date(deadline).toUTCString(),
            },
          })
        : h.reply(url)
    }
    const a = h.pool("https://queue.test", fetch)
    expect(
      (await Promise.all([a("C1"), a("C2")])).map((x) => x.status),
    ).toEqual(["throttled", "throttled"])
    h.advance(119_999)
    expect((await h.pool("https://queue.test", fetch)("C3")).status).toBe(
      "throttled",
    )
    expect(calls).toBe(1)
    h.advance(1)
    expect((await h.pool("https://queue.test", fetch)("C4")).status).toBe(
      "refreshed",
    )
    expect(calls).toBe(2)
  },
)

test.each(["network", "503"])(
  "backs off the whole queue after %s failure",
  async (kind) => {
    const h = harness()
    let calls = 0
    const fetch: FetchLike = async () => {
      calls++
      if (kind === "network") throw new Error("offline")
      return new Response(null, { status: 503 })
    }
    const a = h.pool("https://queue.test", fetch)
    await Promise.all([a("C1"), a("C2")])
    expect((await h.pool("https://queue.test", fetch)("C3")).status).toBe(
      "throttled",
    )
    expect(calls).toBe(1)
  },
)

test("caps a manual quote at ten new parts even when requests are sequential", async () => {
  const h = harness()
  let calls = 0
  const a = h.pool("https://queue.test", async (url) => {
    calls++
    return h.reply(url)
  })
  const states = []
  for (let i = 1; i <= 15; i++) states.push((await a(`C${i}`)).status)
  expect(calls).toBe(10)
  expect(states.slice(10)).toEqual(Array(5).fill("throttled"))
})

test("a failed staff authorization does not poison another caller's refresh", async () => {
  const h = harness()
  expect(
    (
      await h.pool(
        "https://queue.test",
        async () => new Response(null, { status: 401 }),
      )("C1")
    ).status,
  ).toBe("unavailable")
  expect(
    (await h.pool("https://queue.test", async (url) => h.reply(url))("C1"))
      .status,
  ).toBe("refreshed")
})

test("bounds pending work across multiple simultaneous manual quotes", async () => {
  const h = harness()
  let calls = 0
  const fetch: FetchLike = async (url) => {
    calls++
    return h.reply(url)
  }
  const a = h.pool("https://queue.test", fetch),
    b = h.pool("https://queue.test", fetch)
  const results = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => a(`C${i + 1}`)),
    ...Array.from({ length: 10 }, (_, i) => b(`C${i + 11}`)),
  ])
  expect(calls).toBe(10)
  expect(results.slice(10).every((r) => r.status === "throttled")).toBe(true)
})
