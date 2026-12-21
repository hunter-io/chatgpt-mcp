import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { registerSearchTools } from "../src/tools/search"

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  structuredContent: Record<string, unknown>
  content: { text: string }[]
}>

const tools = new Map<
  string,
  {
    description: string
    inputSchema: Record<string, z.ZodTypeAny>
    outputSchema: Record<string, z.ZodTypeAny>
    handler: ToolHandler
  }
>()

registerSearchTools(
  {
    registerTool: (name: string, config: object, handler: ToolHandler) =>
      tools.set(name, { ...config, handler } as never),
  } as never,
  "test-api-key",
  "https://api.hunter.io/v2",
)

const tool = tools.get("Verify-Emails")!

interface Row {
  email: string
  status: string
  reason?: string
  score?: number | null
  error?: { code: string }
}

interface Output {
  data: Row[]
  meta: {
    addresses: number
    duplicates_removed: number
    by_status: Record<string, number>
    by_reason: Record<string, number>
  }
  credits?: { used: number; unit: string }
  nextAction: { kind: string; summary: string }
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> }

const valid = (email: string, headers?: Record<string, string>): Reply => ({
  status: 200,
  body: { data: { email, status: "valid", score: 97, accept_all: false, sources: [{ uri: "https://a.com" }] } },
  headers,
})
const pending: Reply = { status: 202, body: { meta: { params: {} }, data: {} } }
const outOfCredits: Reply = {
  status: 402,
  body: { errors: [{ id: "too_many_requests", code: 402, details: "You've reached your monthly quota." }] },
}

let fetchMock: ReturnType<typeof vi.fn>
const requested = () => fetchMock.mock.calls.map(([url]) => new URL(url as string).searchParams.get("email"))

// Answers each request with `reply(email, attempt)`, after `delayMs` of fake time.
function stubHunter(reply: (email: string, attempt: number) => Reply | Error, delayMs = 0) {
  const attempts = new Map<string, number>()
  fetchMock = vi.fn((url: string) => {
    const email = new URL(url).searchParams.get("email")!
    const attempt = (attempts.get(email) ?? 0) + 1
    attempts.set(email, attempt)
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        const answer = reply(email, attempt)
        if (answer instanceof Error) return reject(answer)
        resolve({
          ok: answer.status >= 200 && answer.status < 300,
          status: answer.status,
          headers: new Headers(answer.headers),
          text: () => Promise.resolve(JSON.stringify(answer.body)),
        })
      }, delayMs)
    })
  })
  vi.stubGlobal("fetch", fetchMock)
}

async function verify(emails: string[]): Promise<Output> {
  const promise = tool.handler({ emails })
  await vi.runAllTimersAsync()
  return (await promise).structuredContent as unknown as Output
}

const list = (count: number) => Array.from({ length: count }, (_, i) => `user${i}@acme.com`)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("Verify-Emails input", () => {
  const input = z.object(tool.inputSchema)

  it("accepts 1 to 50 addresses", () => {
    expect(input.safeParse({ emails: list(1) }).success).toBe(true)
    expect(input.safeParse({ emails: list(50) }).success).toBe(true)
    expect(input.safeParse({ emails: [] }).success).toBe(false)
    expect(input.safeParse({ emails: list(51) }).success).toBe(false)
  })

  it("rejects an empty or over-long address", () => {
    expect(input.safeParse({ emails: ["  "] }).success).toBe(false)
    expect(input.safeParse({ emails: [`${"a".repeat(250)}@acme.com`] }).success).toBe(false)
  })

  it("reports a malformed address as invalid_input and sends no request for it", async () => {
    stubHunter((email) => valid(email))
    const out = await verify(["not-an-email", "ok@acme.com"])

    expect(requested()).toEqual(["ok@acme.com"])
    expect(out.data[0]).toMatchObject({ email: "not-an-email", status: "not_verified", reason: "invalid_input" })
    expect(out.data[1]).toMatchObject({ email: "ok@acme.com", status: "valid", score: 97 })
  })

  it("reports Hunter's 400 for an address as invalid_input", async () => {
    stubHunter((email) =>
      email === "x@blocked.com"
        ? { status: 400, body: { errors: [{ id: "disposable_domain", code: 400, details: "Disposable domain." }] } }
        : valid(email),
    )
    const out = await verify(["x@blocked.com", "ok@acme.com"])

    expect(out.data[0]).toMatchObject({
      status: "not_verified",
      reason: "invalid_input",
      error: { code: "validation" },
    })
    expect(out.data[1]!.status).toBe("valid")
  })

  it("verifies each distinct address once and keeps the first spelling", async () => {
    stubHunter((email) => valid(email))
    const out = await verify(["Ann@Acme.com", "bob@acme.com", "ann@acme.com"])

    expect(requested()).toEqual(["Ann@Acme.com", "bob@acme.com"])
    expect(out.data.map((row) => row.email)).toEqual(["Ann@Acme.com", "bob@acme.com"])
    expect(out.meta).toMatchObject({ addresses: 2, duplicates_removed: 1 })
  })
})

describe("Verify-Emails requests", () => {
  it("keeps at most 5 requests open and starts fewer than 10 a second", async () => {
    let open = 0
    let maxOpen = 0
    const starts: number[] = []
    stubHunter((email) => {
      open -= 1
      return valid(email)
    }, 1_000)
    const counted = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((...args: unknown[]) => {
      open += 1
      maxOpen = Math.max(maxOpen, open)
      starts.push(Date.now())
      return counted(...args)
    })
    const out = await verify(list(20))

    expect(out.data.every((row) => row.status === "valid")).toBe(true)
    expect(maxOpen).toBe(5)
    for (let i = 10; i < starts.length; i++) expect(starts[i]! - starts[i - 10]!).toBeGreaterThanOrEqual(1_000)
  })

  it("tries a pending address once more, then reports it as unknown with reason pending", async () => {
    stubHunter((email) => (email === "slow@acme.com" ? pending : valid(email)))
    const out = await verify(["slow@acme.com", "ok@acme.com"])

    expect(requested().filter((email) => email === "slow@acme.com")).toHaveLength(2)
    expect(out.data[0]).toEqual({ email: "slow@acme.com", status: "unknown", reason: "pending", score: null })
    expect(out.nextAction.summary).toContain("Hunter is still checking 1 (reason pending)")
  })

  it("keeps the answer of the second try", async () => {
    stubHunter((email, attempt) => (attempt === 1 ? pending : valid(email)))
    const out = await verify(["slow@acme.com"])

    expect(requested()).toEqual(["slow@acme.com", "slow@acme.com"])
    expect(out.data[0]).toMatchObject({ status: "valid", score: 97 })
    expect(out.data[0]!.reason).toBeUndefined()
  })

  it("reports a soft-failed check as unknown, with no reason and no second try", async () => {
    stubHunter(() => ({
      status: 222,
      body: { errors: [{ id: "verification_failed", code: 222, details: "Retry later." }] },
    }))
    const out = await verify(["vague@acme.com"])

    expect(requested()).toHaveLength(1)
    expect(out.data[0]).toEqual({ email: "vague@acme.com", status: "unknown", score: null })
  })

  it("stops sending when the credits run out and marks the rest out_of_credits", async () => {
    stubHunter((email) => (email === "c@acme.com" ? outOfCredits : valid(email)))
    const out = await verify(["a@acme.com", "b@acme.com", "c@acme.com", "d@acme.com", "e@acme.com", "f@acme.com"])

    expect(requested()).toEqual(["a@acme.com", "b@acme.com", "c@acme.com"])
    expect(out.data.map((row) => [row.status, row.reason])).toEqual([
      ["valid", undefined],
      ["valid", undefined],
      ["not_verified", "out_of_credits"],
      ["not_verified", "out_of_credits"],
      ["not_verified", "out_of_credits"],
      ["not_verified", "out_of_credits"],
    ])
    expect(out.meta.by_reason).toEqual({ out_of_credits: 4 })
    expect(out.nextAction.summary).toContain("4 were not verified because the Hunter quota is used up.")
  })

  it("keeps every other address when one fails", async () => {
    stubHunter((email) => {
      if (email === "boom@acme.com") return { status: 500, body: "Internal error" }
      if (email === "lost@acme.com") return new TypeError("network connection lost")
      return valid(email)
    })
    const out = await verify(["a@acme.com", "boom@acme.com", "lost@acme.com", "b@acme.com"])

    expect(out.data.map((row) => [row.email, row.status, row.reason, row.error?.code])).toEqual([
      ["a@acme.com", "valid", undefined, undefined],
      ["boom@acme.com", "not_verified", "error", "upstream_error"],
      ["lost@acme.com", "not_verified", "error", "upstream_error"],
      ["b@acme.com", "valid", undefined, undefined],
    ])
  })

  it("stops on an error that every request would get, and gives the rest that error", async () => {
    stubHunter(() => ({
      status: 401,
      body: { errors: [{ id: "authentication_failed", code: 401, details: "No user." }] },
    }))
    const out = await verify(["a@acme.com", "b@acme.com", "c@acme.com"])

    expect(requested()).toEqual(["a@acme.com"])
    expect(out.data.map((row) => [row.status, row.reason, row.error?.code])).toEqual([
      ["not_verified", "error", "unauthorized"],
      ["not_verified", "error", "unauthorized"],
      ["not_verified", "error", "unauthorized"],
    ])
    expect(out.nextAction.summary).toContain("The call stopped early (unauthorized): No user.")
  })

  it("waits out a rate limit and tries the address once more", async () => {
    stubHunter((email, attempt) =>
      attempt === 1
        ? {
            status: 403,
            body: { errors: [{ id: "too_many_requests", code: 403, details: "Too many requests." }] },
            headers: { "Retry-After": "1" },
          }
        : valid(email),
    )
    const out = await verify(["a@acme.com"])

    expect(requested()).toEqual(["a@acme.com", "a@acme.com"])
    expect(out.data[0]!.status).toBe("valid")
  })

  it("waits the full Retry-After of a long rate limit when it fits before the cutoff", async () => {
    stubHunter((email, attempt) =>
      attempt === 1
        ? {
            status: 403,
            body: { errors: [{ id: "too_many_requests", code: 403, details: "Too many requests." }] },
            headers: { "Retry-After": "20" },
          }
        : valid(email),
    )
    const out = await verify(["a@acme.com"])

    expect(requested()).toEqual(["a@acme.com", "a@acme.com"])
    expect(out.data[0]!.status).toBe("valid")
  })

  it("does not try again when the Retry-After does not fit before the cutoff", async () => {
    stubHunter(() => ({
      status: 403,
      body: { errors: [{ id: "too_many_requests", code: 403, details: "Too many requests." }] },
      headers: { "Retry-After": "60" },
    }))
    const out = await verify(["a@acme.com", "b@acme.com"])

    expect(requested()).toEqual(["a@acme.com"])
    expect(out.data.map((row) => row.status)).toEqual(["not_verified", "not_verified"])
  })

  it("does not start a request after the cutoff and marks those addresses time_limit", async () => {
    stubHunter((email) => valid(email), 20_000)
    const out = await verify(list(12))

    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(out.meta.by_status).toEqual({ valid: 10, not_verified: 2 })
    expect(out.data.slice(10).map((row) => row.reason)).toEqual(["time_limit", "time_limit"])
    expect(out.nextAction.summary).toContain("2 were not sent because this call ran out of time")
  })

  it("aborts the requests still open at the deadline and reports them as pending", async () => {
    fetchMock = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        ),
    )
    vi.stubGlobal("fetch", fetchMock)
    const out = await verify(list(7))

    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(out.meta.by_reason).toEqual({ pending: 5, time_limit: 2 })
  })
})

describe("Verify-Emails output", () => {
  it("sums the credits Hunter reports", async () => {
    stubHunter((email) =>
      valid(email, { "X-Credits-Used": email === "repeat@acme.com" ? "0" : "0.5", "X-Credits-Unit": "credit" }),
    )
    const out = await verify(["a@acme.com", "b@acme.com", "repeat@acme.com"])

    expect(out.credits).toEqual({ used: 1, unit: "credit" })
  })

  it("leaves credits out when Hunter sends no credits header", async () => {
    stubHunter((email) => valid(email))
    const out = await verify(["a@acme.com"])

    expect(out).not.toHaveProperty("credits")
  })

  it("drops the sources and fits the published output schema", async () => {
    stubHunter((email, attempt) => (email === "slow@acme.com" && attempt < 3 ? pending : valid(email)))
    const promise = tool.handler({ emails: ["a@acme.com", "slow@acme.com", "bad"] })
    await vi.runAllTimersAsync()
    const result = await promise

    expect(result.content[0]!.text).not.toContain("sources")
    const published = z.object(tool.outputSchema).strict()
    expect(published.safeParse(result.structuredContent).success).toBe(true)
  })

  it("points to All people when an address is valid or accept_all", async () => {
    stubHunter((email) => valid(email))
    const out = await verify(["a@acme.com"])

    expect(out.nextAction).toEqual({
      kind: "complete",
      summary: expect.stringContaining(
        "Hunter saves the valid and accept_all addresses in All people (https://hunter.io/leads?utm_source=hunter-chatgpt&utm_medium=chatgpt-app&utm_content=verify-emails)",
      ),
    })
  })
})

describe("Verify-Emails descriptions", () => {
  it("states the cost of one call", () => {
    expect(tool.description).toContain("One call costs at most 25 credits (50 verifications on older plans).")
  })

  it("Email-Verifier points to Verify-Emails for 2 or more addresses", () => {
    expect(tools.get("Email-Verifier")!.description).toContain(
      "For 2 or more addresses, use Verify-Emails instead: it checks up to 50 in one call.",
    )
  })
})
