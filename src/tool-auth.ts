import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js"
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

type ToolHandler = (...args: unknown[]) => unknown
interface ToolConfig {
  annotations?: { readOnlyHint?: boolean }
  _meta?: Record<string, unknown>
}
type RegisterTool = (name: string, config: ToolConfig, handler: ToolHandler) => RegisteredTool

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
  return {
    ...hunterErrorResult({ code: "unauthorized", retryable: false, message: SIGN_IN_REQUIRED_MESSAGE }),
    _meta: {
      "mcp/www_authenticate": [
        `Bearer resource_metadata="${resourceMetadataUrl}", error="insufficient_scope", error_description="Sign in to Hunter to continue"`,
      ],
    },
  }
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
      options.signedIn ? handler : () => signInRequiredResult(options.resourceMetadataUrl),
    )
  server.registerTool = guarded as McpServer["registerTool"]
}
