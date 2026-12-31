import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js"
import { currentClientUserAgent } from "./client-context"
import { CODEX_FULL_SERVER_COMMANDS, isDirectCodexClient } from "./codex-hint"
import { type McpTextResult, hunterErrorResult } from "./helpers"

// Every tool needs the user's Hunter token. ChatGPT shows its sign-in prompt for
// a tool only when two things hold (developers.openai.com/plugins/build/auth):
// the tool declares an OAuth scheme, and a call answers with
// `_meta["mcp/www_authenticate"]`. With neither, a call that carried no token
// went to the API and came back as "The request contained no API key", which a
// ChatGPT user has no way to act on (HUN-26431).

export const PRODUCTION_RESOURCE_METADATA_URL = "https://chatgpt.hunter.io/.well-known/oauth-protected-resource"

const SIGN_IN_REQUIRED_MESSAGE =
  "You are not signed in to Hunter. This call had no Hunter access token. Sign in to Hunter, then try again."

// The Codex client on the user's machine sends this server no token, also after
// the user signs in: OpenAI keeps the token of that sign-in, and only OpenAI's
// relay sends it. "Sign in, then try again" sent those users round in a loop
// (HUN-26431, openai/codex issues 57093 and 63552). The same client does send a
// token to the full server after `codex mcp login`, so this text names it.
const DIRECT_CODEX_SIGN_IN_REQUIRED_MESSAGE = `You are not signed in to Hunter. This call had no Hunter access token. If you signed in and this error comes back, this app did not send your token. To connect to Hunter directly, run two commands in a terminal: ${CODEX_FULL_SERVER_COMMANDS}.`

type ToolHandler = (...args: unknown[]) => unknown
interface ToolConfig {
  annotations?: { readOnlyHint?: boolean }
  _meta?: Record<string, unknown>
}
type RegisterTool = (name: string, config: ToolConfig, handler: ToolHandler) => RegisteredTool
// The part of the SDK's `extra` that this file reads: the `_meta` of the request.
interface RequestExtra {
  _meta?: Record<string, unknown>
}

// The API does not check scopes per endpoint, so this states what a tool needs,
// not what Rails enforces: a read-only tool must not ask for `write`.
function securitySchemes(config: ToolConfig): { type: "oauth2"; scopes: string[] }[] {
  return [{ type: "oauth2", scopes: config.annotations?.readOnlyHint ? ["read"] : ["read", "write"] }]
}

// Public: the answer to a tool call that carried no token.
//
// OpenAI requires both `error` and `error_description` in the challenge, and its
// own no-token example sends `insufficient_scope`.
export function signInRequiredResult(resourceMetadataUrl: string): McpTextResult {
  const message = isDirectCodexClient() ? DIRECT_CODEX_SIGN_IN_REQUIRED_MESSAGE : SIGN_IN_REQUIRED_MESSAGE
  return {
    ...hunterErrorResult({ code: "unauthorized", retryable: false, message }),
    _meta: {
      "mcp/www_authenticate": [
        `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", error_description="Sign in to Hunter to continue"`,
      ],
    },
  }
}

// Public: the `event` of the log line for a tool call that carried no token.
export const TOKENLESS_TOOL_CALL_EVENT = "tool_call_without_token"

// The anonymized ids ChatGPT sends in the `_meta` of a tool call: the user, the
// conversation, and the ChatGPT organization when there is one
// (developers.openai.com/apps-sdk/reference, "`_meta` fields the client provides").
const ANONYMIZED_ID_KEYS = {
  openai_subject: "openai/subject",
  openai_session: "openai/session",
  openai_organization: "openai/organization",
} as const

// A call with no token needs no sign-in, so anyone can send these values.
export const MAX_ANONYMIZED_ID_LENGTH = 200

// A call with no token stops in this worker. It reaches neither the Hunter API
// logs nor PostHog, so this line is the only record of its time and its tool
// (HUN-26431). Workers Logs indexes the keys of a logged object.
//
// The line holds no token, no tool argument and no Hunter identity: with no
// token, the worker cannot know the Hunter account. Do not write these ids for a
// signed-in call. That would tie a ChatGPT user to a Hunter account.
function logTokenlessToolCall(tool: string, extra: RequestExtra | undefined): void {
  const { _meta: meta } = extra ?? {}
  const line: Record<string, string> = { event: TOKENLESS_TOOL_CALL_EVENT, tool }

  const userAgent = currentClientUserAgent()
  if (userAgent) line.user_agent = userAgent

  for (const [field, key] of Object.entries(ANONYMIZED_ID_KEYS)) {
    const id = meta?.[key]
    if (typeof id === "string" && id !== "") line[field] = id.slice(0, MAX_ANONYMIZED_ID_LENGTH)
  }

  console.log(line)
}

// Public: make every tool registered on `server` from now on declare the OAuth
// scheme and, when the request carried no token, answer with the sign-in
// challenge in place of its handler. Call it before the first registerTool.
//
// The SDK publishes only the fields of a tool config that it knows, so the
// scheme goes under `_meta`, as in OpenAI's TypeScript example.
export function requireSignIn(server: McpServer, options: { signedIn: boolean; resourceMetadataUrl: string }): void {
  const registerTool = server.registerTool.bind(server) as RegisterTool
  const guarded: RegisterTool = (name, { _meta: meta, ...config }, handler) =>
    registerTool(
      name,
      { ...config, _meta: { ...meta, securitySchemes: securitySchemes(config) } },
      options.signedIn
        ? handler
        : // The SDK passes the request's `extra` last: `(args, extra)`, or `(extra)`
          // for a tool with no input schema.
          (...args) => {
            logTokenlessToolCall(name, args.at(-1) as RequestExtra | undefined)
            return signInRequiredResult(options.resourceMetadataUrl)
          },
    )
  server.registerTool = guarded as McpServer["registerTool"]
}
