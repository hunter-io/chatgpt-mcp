import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { TOOL_NAMES } from "../src/helpers"
import worker, { createServer } from "../src/index"

// HUN-26431: ChatGPT shows its sign-in prompt only when a tool declares an OAuth
// scheme AND a call with no token answers with `_meta["mcp/www_authenticate"]`.
// These tests drive the real McpServer, since both halves are what it publishes.

const BASE = "https://api.hunter.io/v2"
const PRODUCTION_CHALLENGE =
  'Bearer resource_metadata="https://chatgpt.hunter.io/.well-known/oauth-protected-resource", error="insufficient_scope", error_description="Sign in to Hunter to continue"'

async function connectClient(apiKey: string) {
  const server = createServer(apiKey, BASE)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "tool-auth-test", version: "1.0.0" })
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  return client
}

function okResponse(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve(JSON.stringify(body)) }
}

afterEach(() => {
  vi.unstubAllGlobals()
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
