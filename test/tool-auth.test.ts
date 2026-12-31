import { type MockInstance, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { TOOL_NAMES } from "../src/helpers"
import worker, { createServer } from "../src/index"
import { MAX_ANONYMIZED_ID_LENGTH, TOKENLESS_TOOL_CALL_EVENT, requireSignIn } from "../src/tool-auth"

// HUN-26431: ChatGPT shows its sign-in prompt only when a tool declares an OAuth
// scheme AND a call with no token answers with `_meta["mcp/www_authenticate"]`.
// These tests drive the real McpServer, since both halves are what it publishes.

const BASE = "https://api.hunter.io/v2"
const PRODUCTION_CHALLENGE =
  'Bearer resource_metadata="https://chatgpt.hunter.io/.well-known/oauth-protected-resource", error="insufficient_scope", error_description="Sign in to Hunter to continue"'

async function connectTo(server: McpServer) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "tool-auth-test", version: "1.0.0" })
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return client
}

function connectClient(apiKey: string) {
  return connectTo(createServer(apiKey, BASE))
}

function okResponse(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(JSON.stringify(body)) }
}

// A call with no token writes a log line. The spy keeps it out of the test output.
let logSpy: MockInstance<typeof console.log>

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("published security scheme", () => {
  it("declares OAuth on every tool, with write only where the tool writes", async () => {
    const client = await connectClient("test-api-key")
    const { tools } = await client.listTools()

    expect(tools.length).toBeGreaterThan(90)
    for (const tool of tools) {
      const scopes = tool.annotations?.readOnlyHint ? ["read"] : ["read", "write"]
      expect(tool._meta?.securitySchemes, tool.name).toEqual([{ type: "oauth2", scopes }])
    }
  })

  it("publishes the same schemes before sign-in, when ChatGPT discovers the tools", async () => {
    const signedIn = await (await connectClient("test-api-key")).listTools()
    const signedOut = await (await connectClient("")).listTools()

    expect(signedOut.tools).toEqual(signedIn.tools)
  })

  it("keeps the metadata a tool already had", async () => {
    const client = await connectClient("test-api-key")
    const { tools } = await client.listTools()

    expect(tools.find((tool) => tool.name === TOOL_NAMES.discover)?._meta).toMatchObject({
      "openai/outputTemplate": "ui://widget/discover-widget.html",
      securitySchemes: [{ type: "oauth2", scopes: ["read"] }],
    })
  })
})

describe("a tool call with no token", () => {
  it.each([
    { name: "Get-Account-Details", arguments: {} },
    { name: "Email-Verifier", arguments: { email: "jane@example.com" } },
    { name: "Save-Company", arguments: { domain: "example.com" } },
  ])("answers $name with the sign-in challenge and does not call the API", async (call) => {
    const mockFetch = vi.fn()
    vi.stubGlobal("fetch", mockFetch)
    const client = await connectClient("")

    const result = await client.callTool(call)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(result.isError).toBe(true)
    expect(result._meta).toEqual({ "mcp/www_authenticate": [PRODUCTION_CHALLENGE] })
    expect(result.structuredContent).toEqual({
      error: { code: "unauthorized", retryable: false, message: expect.stringContaining("Sign in to Hunter") },
    })
    // The old answer told a ChatGPT user to send an API key, which they cannot do.
    expect(JSON.stringify(result.content)).not.toMatch(/api.?key/i)
  })

  it("points the challenge at the origin that served the request", async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal("fetch", mockFetch)
    const env = {} as Env
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext

    const response = await worker.fetch(
      new Request("http://localhost:8787/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "Get-Account-Details", arguments: {} },
        }),
      }),
      env,
      ctx,
    )

    expect(response.status).toBe(200)
    expect(mockFetch).not.toHaveBeenCalled()
    const body = await response.text()
    const message = JSON.parse(body.slice(body.indexOf("{"))) as {
      result: { isError: boolean; _meta: Record<string, string[]> }
    }
    expect(message.result.isError).toBe(true)
    expect(message.result._meta["mcp/www_authenticate"][0]).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource"',
    )
  })

  // The answer to one call with no token from the client that sends `userAgent`.
  async function answerTo(userAgent: string) {
    vi.stubGlobal("fetch", vi.fn())
    const response = await worker.fetch(
      new Request("https://chatgpt.hunter.io/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": userAgent,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "Get-Account-Details", arguments: {} },
        }),
      }),
      {} as Env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext,
    )
    const body = await response.text()
    const { result } = JSON.parse(body.slice(body.indexOf("{"))) as {
      result: {
        content: { text: string }[]
        structuredContent: { error: { code: string; message: string } }
        _meta: Record<string, string[]>
      }
    }
    return result
  }

  // HUN-26431: this client sends no token, also after the user signs in, so "sign
  // in, then try again" is a loop. Codex can sign in to mcp.hunter.io by itself.
  it.each(["codex-mcp-client/0.0.0", "codex-mcp-client/0.180.0-alpha.5.1"])(
    "gives %s, the Codex client on the user's machine, the two commands for the full server",
    async (userAgent) => {
      const result = await answerTo(userAgent)

      const { message } = result.structuredContent.error
      expect(message).toContain("`codex mcp add hunter --url https://mcp.hunter.io/mcp`, then `codex mcp login hunter`")
      expect(message).not.toContain("then try again")
      expect(result.content[0].text).toBe(message)
      // The code and the challenge stay, for a Codex build that signs in from them.
      expect(result.structuredContent.error.code).toBe("unauthorized")
      expect(result._meta).toEqual({ "mcp/www_authenticate": [PRODUCTION_CHALLENGE] })
    },
  )

  // OpenAI's relay sends the token after a sign-in, for ChatGPT and for Codex.
  it.each(["openai-mcp/1.0.0", "openai-mcp/1.0.0 (Codex)"])("keeps the sign-in text for %s", async (userAgent) => {
    const { message } = (await answerTo(userAgent)).structuredContent.error

    expect(message).toContain("Sign in to Hunter, then try again.")
    expect(message).not.toContain("codex mcp")
  })
})

// HUN-26431: a call with no token stops in the worker, so this line is the only
// record of its time and its tool. Each test compares every console.log call, so
// a field that is not listed here fails the test.
describe("the log line for a tool call with no token", () => {
  // What ChatGPT sends in `_meta` (developers.openai.com/apps-sdk/reference). Only
  // the three anonymized ids go to the line. The other three keys do not.
  const CHATGPT_META = {
    "openai/subject": "v1/anonymized-user",
    "openai/session": "v1/anonymized-conversation",
    "openai/organization": "org-anonymized",
    "openai/locale": "fr-FR",
    "openai/userAgent": "ChatGPT/1.2026.350",
    "openai/userLocation": { city: "Paris", country: "FR" },
  }
  const ANONYMIZED_IDS = {
    openai_subject: "v1/anonymized-user",
    openai_session: "v1/anonymized-conversation",
    openai_organization: "org-anonymized",
  }

  it("holds the tool, the client and the anonymized ids, and no tool argument", async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal("fetch", mockFetch)
    const env = {} as Env
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext

    const response = await worker.fetch(
      new Request("https://chatgpt.hunter.io/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": "openai-mcp/1.0.0",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "Email-Verifier", arguments: { email: "jane@example.com" }, _meta: CHATGPT_META },
        }),
      }),
      env,
      ctx,
    )

    expect(logSpy.mock.calls).toStrictEqual([
      [
        {
          event: TOKENLESS_TOOL_CALL_EVENT,
          tool: "Email-Verifier",
          user_agent: "openai-mcp/1.0.0",
          ...ANONYMIZED_IDS,
        },
      ],
    ])
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain("jane@example.com")
    // The caller still gets the sign-in challenge, and the API gets no call.
    expect(mockFetch).not.toHaveBeenCalled()
    expect(await response.text()).toContain("mcp/www_authenticate")
  })

  it.each([
    { name: "Get-Account-Details", arguments: {} },
    { name: "Save-Company", arguments: { domain: "example.com" } },
  ])("is written once for $name", async (call) => {
    const client = await connectClient("")

    const result = await client.callTool({ ...call, _meta: CHATGPT_META })

    expect(logSpy.mock.calls).toStrictEqual([
      [{ event: TOKENLESS_TOOL_CALL_EVENT, tool: call.name, ...ANONYMIZED_IDS }],
    ])
    expect(result._meta).toEqual({ "mcp/www_authenticate": [PRODUCTION_CHALLENGE] })
  })

  it("holds only the event and the tool when the client sends no id and no User-Agent", async () => {
    const client = await connectClient("")

    await client.callTool({ name: "Get-Account-Details", arguments: {} })

    expect(logSpy.mock.calls).toStrictEqual([[{ event: TOKENLESS_TOOL_CALL_EVENT, tool: "Get-Account-Details" }]])
  })

  // A call with no token needs no sign-in, so anyone can send these values.
  it("cuts an overlong id and drops one that is not a string or is empty", async () => {
    const client = await connectClient("")

    await client.callTool({
      name: "Get-Account-Details",
      arguments: {},
      _meta: { "openai/subject": "s".repeat(5000), "openai/session": { id: "nested" }, "openai/organization": "" },
    })

    expect(logSpy.mock.calls).toStrictEqual([
      [
        {
          event: TOKENLESS_TOOL_CALL_EVENT,
          tool: "Get-Account-Details",
          openai_subject: "s".repeat(MAX_ANONYMIZED_ID_LENGTH),
        },
      ],
    ])
  })

  // The SDK calls the handler of a tool with no input schema as `handler(extra)`.
  it("reads the ids of a tool that has no input schema", async () => {
    const server = new McpServer({ name: "tool-auth-test", version: "1.0.0" })
    requireSignIn(server, { signedIn: false, resourceMetadataUrl: "https://example.test/metadata" })
    server.registerTool("No-Input", { description: "A tool with no input schema." }, () => ({ content: [] }))
    const client = await connectTo(server)

    await client.callTool({ name: "No-Input", _meta: CHATGPT_META })

    expect(logSpy.mock.calls).toStrictEqual([
      [{ event: TOKENLESS_TOOL_CALL_EVENT, tool: "No-Input", ...ANONYMIZED_IDS }],
    ])
  })

  it("is not written when ChatGPT lists the tools before sign-in", async () => {
    const client = await connectClient("")

    await client.listTools()

    expect(logSpy).not.toHaveBeenCalled()
  })

  // With a token the ids would tie a ChatGPT user to a Hunter account.
  it("is not written for a call with a token, even when the call carries the ids", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse({ data: { plan_name: "Free" } })))
    const client = await connectClient("test-api-key")

    const result = await client.callTool({ name: "Get-Account-Details", arguments: {}, _meta: CHATGPT_META })

    expect(result.isError).toBeFalsy()
    expect(logSpy).not.toHaveBeenCalled()
  })
})

describe("a tool call with a token", () => {
  it("runs the tool and sends no challenge", async () => {
    const mockFetch = vi.fn().mockResolvedValue(okResponse({ data: { plan_name: "Free" } }))
    vi.stubGlobal("fetch", mockFetch)
    const client = await connectClient("test-api-key")

    const result = await client.callTool({ name: "Get-Account-Details", arguments: {} })

    const [, options] = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(options.headers.Authorization).toBe("Bearer test-api-key")
    expect(result.isError).toBeFalsy()
    expect(result._meta?.["mcp/www_authenticate"]).toBeUndefined()
  })

  // `bearer <token>` used to count as no token, so the call went out keyless.
  it.each(["Bearer", "bearer", "BEARER"])("reads the token after the scheme %s", async (scheme) => {
    const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    vi.stubGlobal("fetch", mockFetch)
    const env = {} as Env
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as ExecutionContext

    const response = await worker.fetch(
      new Request("https://chatgpt.hunter.io/mcp", {
        method: "POST",
        headers: { authorization: `${scheme} stale-token`, "content-type": "application/json" },
        body: "{}",
      }),
      env,
      ctx,
    )

    // The token reached the /account check, and that check refused it.
    expect(mockFetch).toHaveBeenCalledWith(`${BASE}/account`, { headers: { Authorization: "Bearer stale-token" } })
    expect(response.status).toBe(401)
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer resource_metadata="https://chatgpt.hunter.io/.well-known/oauth-protected-resource"',
    )
  })
})
