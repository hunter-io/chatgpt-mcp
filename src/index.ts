import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import * as Sentry from "@sentry/cloudflare"
import { z } from "zod"
import companyComponent from "../bundle/company.html.ts"
import discoverComponent from "../bundle/discover.html.ts"
import {
  BASE_API_URL_DEVELOPMENT,
  BASE_API_URL_PRODUCTION,
  BILLABLE_LOOKUP_ANNOTATIONS,
  type McpTextResult,
  PRIVATE_WRITE_ANNOTATIONS,
  READ_ONLY_PUBLIC_ANNOTATIONS,
  TOOL_NAMES,
  buildNextAction,
  callHunterApi,
  desc,
  embedNextAction,
  hunterLink,
  withDeepLink,
} from "./helpers"
import { withClientUserAgent } from "./client-context"
import { withCodexFullServerHint } from "./codex-hint"
import { buildResponseSchema, nullableString, nullish, paginationMetaSchema } from "./schemas/common"
import { stripDialectOnSend } from "./schema-dialect"
import { PRODUCTION_RESOURCE_METADATA_URL, requireSignIn } from "./tool-auth"
import { scopeToolHandlers } from "./tool-context"

// ─── Widget tool output schemas ──────────────────────────────────────────────
//
// Two widget tools (Discover, Company-Enrichment) have a hard contract with
// their React widgets in `src/discover-widget.tsx` and `src/company-widget.tsx`.
// The schemas below enumerate every field the widget reads PLUS allow
// passthrough via .loose() so jbuilder additions don't break validation.
//
// Critical: if you change the structuredContent shape for these tools, verify
// the widget still renders against the new payload before merging — the SDK
// validator will reject a mismatch and the widget never receives the data.

// Discover widget reads: data[].domain, data[].organization, data[].logo,
// data[].industry, data[].location, data[].hiring, data[].already_saved,
// data[].emails_count.{personal,generic,total}, meta.permalink, meta.results.
// See src/discover-widget.tsx:7-20 for DiscoverCompany type and :200-208 for
// the meta read.
const discoverCompanySchema = z
  .object({
    domain: z.string().optional(),
    organization: nullableString().optional(),
    logo: nullableString().optional(),
    emails_count: z
      .object({
        personal: nullish(z.number().int().nonnegative()),
        generic: nullish(z.number().int().nonnegative()),
        total: nullish(z.number().int().nonnegative()),
      })
      .loose()
      .optional(),
    industry: nullableString().optional(),
    location: nullableString().optional(),
    hiring: z.boolean().optional(),
    already_saved: z.boolean().optional(),
  })
  .loose()

const discoverDataSchema = z.array(discoverCompanySchema)
// Discover returns `meta.permalink` alongside the pagination counters — keep
// the pagination shape strict and let `.loose()` absorb the permalink.
const discoverOutputSchema = buildResponseSchema(discoverDataSchema, paginationMetaSchema)

// HUN-24706: an empty page must not tell the model that companies were found.
function discoverQuestion(result: McpTextResult, offset: number | undefined): string {
  const companies = (result.structuredContent as { data?: unknown } | undefined)?.data
  if (Array.isArray(companies) && companies.length > 0) {
    return "I found matching companies. Should I save any of them, look one up in detail, or refine the search?"
  }
  if (offset) return "There are no more matching companies after this page. Should I refine the search?"
  return "No companies matched this search. Should I change or widen the criteria?"
}

// Company-Enrichment widget reads: id, name, domain, logo, location, description,
// already_saved / alreadySaved (both forms tolerated), emails_count, metrics.employees,
// site.emailAddresses. See src/company-widget.tsx:25-44 for CompanyData type and
// :47-58 for the snake↔camel reconciliation.
//
// IMPORTANT: this tool's handler stores `json.data` directly into structuredContent
// (not `json` — see index.ts handler). So the outputSchema's `data` field is the
// company envelope (not nested again).
const companyEnrichmentDataSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    // `name`/`domain` come from `domain.company_name` / `domain.value` in
    // `_company.jbuilder` as raw scalars; `company_name` is null for a found-
    // but-nameless company, so `z.string()` would reject it and the SDK would
    // -32602. Same null-tolerance class as the email-finder accept_all bug
    // (HUN-20344). Mirrors remote-mcp's companyEnrichmentDataSchema.
    name: nullableString().optional(),
    domain: nullableString().optional(),
    legalName: nullableString().optional(),
    logo: nullableString().optional(),
    location: nullableString().optional(),
    description: nullableString().optional(),
    foundedYear: z.union([z.number(), z.null()]).optional(),
    alreadySaved: z.boolean().optional(),
    already_saved: z.boolean().optional(),
    // Clearbit-style enrichment bags. Genuinely evolving surfaces — keep
    // loose so jbuilder additions flow through to the widget without
    // breaking validation. See HUN-19943 todos/018.
    emailsCount: z.object({}).loose().optional(),
    emails_count: z.object({}).loose().optional(),
    metrics: z.object({}).loose().optional(),
    site: z.object({}).loose().optional(),
    category: z.object({}).loose().optional(),
    geo: z.object({}).loose().optional(),
    tech: z.array(z.string()).optional(),
  })
  .loose()

// Company-Enrichment now routes through callHunterApi (HUN-19943 todos/011), so
// structuredContent is the standard `{ data, meta, viewInHunter?, nextAction? }`
// envelope. The widget at src/company-widget.tsx:47 reads either
// `toolOutput.data` OR `toolOutput` directly, so rendering is preserved.
const companyEnrichmentOutputSchema = buildResponseSchema(companyEnrichmentDataSchema)

const saveCompanyOutputSchema = buildResponseSchema(
  z
    .object({
      id: z.union([z.number(), z.string()]).optional(),
      domain: z.string().optional(),
    })
    .loose(),
)
import { registerPrompts } from "./prompts"
import { CAPABILITIES_RECOVERY_MD, CAPABILITIES_RECOVERY_URI } from "./resources/capabilities-recovery"
import { registerAccountTools } from "./tools/account"
import { registerAccountManagementTools } from "./tools/account-management"
import { registerBriefingTools } from "./tools/briefing"
import { registerBulkOperationTools } from "./tools/bulk-operations"
import { registerCompanyListTools } from "./tools/company-lists"
import { registerConnectedAppTools } from "./tools/connected-apps"
import { registerCustomAttributeTools } from "./tools/custom-attributes"
import { registerDiscoverTools } from "./tools/discover"
import { registerEmailAccountTools } from "./tools/email-accounts"
import { registerFeedbackTools } from "./tools/feedback"
import { registerIntegrationTools } from "./tools/integrations"
import { registerLeadOrganizationTools } from "./tools/lead-organization"
import { registerLeadTools } from "./tools/leads"
import { registerLeadsListTools } from "./tools/leads-lists"
import { registerMessageTemplateTools } from "./tools/message-templates"
import { VERIFY_EMAILS, registerSearchTools } from "./tools/search"
import { registerSequenceTools } from "./tools/sequences"

// The ChatGPT app returns no email address (HUN-23709). `/companies/find` renders
// the domain's generic addresses under `site.emailAddresses`; drop them. The
// widget's count comes from `emailsCount`, which stays.
function withoutEmailAddresses(result: McpTextResult): McpTextResult {
  const sc = result.structuredContent as { data?: { site?: Record<string, unknown> | null } } | undefined
  const data = sc?.data
  if (!data?.site || !("emailAddresses" in data.site)) return result
  const site = { ...data.site }
  delete site.emailAddresses
  return { ...result, structuredContent: { ...sc, data: { ...data, site } } }
}

// The largest legitimate tool call (a 100-id bulk operation or CRM push, a
// 50-recipient sequence add) carries a few hundred elements. Without a ceiling,
// one request within the transport's 4 MiB body limit can pack millions of
// elements and exhaust memory in the SDK's input validation
// (GHSA-46jr-4wx8-v453). /mcp lets keyless requests through, so the cap must
// hold before any authentication.
export const MAX_TOOL_INPUT_ELEMENTS = 10_000

// The element cap is per call, and a JSON-RPC batch carries up to 100 calls, so
// the body size bounds the total a request can make the Worker validate. The
// largest legitimate body is a message template update: a 50,000-character
// body, under 200 KB even if every character takes 3 bytes in UTF-8. 512 KiB
// leaves room for that and holds a request to about 260,000 elements, against
// roughly 2 million at the SDK's 4 MiB default.
export const MAX_REQUEST_BODY_BYTES = 512 * 1024

// The same note remote-mcp sends every host (HUN-24652), cut to the tools this
// app has and kept neutral for OpenAI's MCP scan: no plan or upsell copy, no
// steering toward or away from other tools (#17222). The ChatGPT paragraph
// stays last and unchanged, so a host line can follow it.
export const SERVER_INSTRUCTIONS = desc`Hunter is an outbound platform: it finds companies, verifies email addresses, and sends cold email with Sequences. Never guess an email address: show only ones the user or a tool gave in this conversation, and never build or verify one from a pattern. Never rank, score or judge people, or rate their ability, performance or character; filtering by role, seniority or location is fine. Only verifying and enriching spend credits, and only when they return data.

Find leads with ${TOOL_NAMES.discover}, ${TOOL_NAMES.findSimilarCompanies} and ${TOOL_NAMES.emailCount}. Verify with ${TOOL_NAMES.emailVerifier}, or ${VERIFY_EMAILS} for a list of addresses, enrich companies with ${TOOL_NAMES.companyEnrichment}, save leads and companies to lists, and push leads to a CRM (${TOOL_NAMES.pushLeadsToCrm}). Reach out with Sequences from the user's connected Gmail or Outlook address.

Each tool's description gives its cost. Call ${TOOL_NAMES.getUsage} only when the user asks or before a large batch.

Follow a result's nextAction; for ask_user, ask the user and act only on their answer. Share viewInHunter and permalink links.

Use Hunter's names: Sequences (not campaigns), and the labels Valid, Accept all, Unknown and Invalid. Accept all: the server accepts any address, so it may bounce. Keep your own style and the user's settings.

This app cannot find new person email addresses in ChatGPT. Addresses already saved in the user's Hunter account stay available through the lead and sequence tools. When the user asks for a person's email address that is not saved in Hunter, do not give or invent an address. Say that it is not available in ChatGPT, and give this link: ${hunterLink("/", "instructions")}.`

export function createServer(
  apiKey: string,
  baseUrl: string,
  resourceMetadataUrl = PRODUCTION_RESOURCE_METADATA_URL,
): McpServer {
  const server = new McpServer(
    {
      name: "Hunter ChatGPT",
      // The ChatGPT app version moves only with an OpenAI resubmission, not per dev
      // PR. 4.0.0 is the HUN-23709 resubmission, which removes the person-email,
      // people-finding, and API-key tools. A change that alters a constraint (a new
      // required field, a renamed property, a removed tool) needs a bump; an
      // additive or schema-neutral change can ride the current version. 4.0.1 adds
      // the feature_not_in_plan error code (HUN-24654); 4.0.2 lets Create-Leads-List
      // and Update-Leads-List save a dynamic list (HUN-24762); 4.0.3 accepts * and ~
      // in a dynamic list's verification_status and sending_status; 4.0.4 lets List-Leads
      // use every lead filter and the Leads-page filters (HUN-25033); 4.0.5 accepts
      // email_invalidated in the List-Signals types filter (HUN-25031); 4.0.6 adds
      // List-Company-List-Companies (HUN-25417); 4.0.7 publishes lead_tags on Get-Lead and
      // List-Leads and says what List-Leads meta.total is (HUN-25342, HUN-25423); 4.0.8 publishes
      // pause_reason and paused_at on Get-Sequence and List-Sequences (HUN-25429); 4.0.9 publishes
      // the warmup summary on List-Email-Accounts; 4.1.0 adds Verify-Emails (HUN-26385); 4.1.1
      // declares the OAuth scheme on every tool and answers a call with no token with the
      // sign-in challenge (HUN-26431); 4.1.2 marks Email-Verifier and Verify-Emails as
      // destructive, because OpenAI's scan held both.
      version: "4.1.2",
    },
    {
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
      instructions: SERVER_INSTRUCTIONS,
    },
  )
  scopeToolHandlers(server)
  requireSignIn(server, { signedIn: apiKey !== "", resourceMetadataUrl })

  // --- ChatGPT widget resources ---
  server.registerResource("company-widget", "ui://widget/company-widget.html", {}, async () => ({
    contents: [
      {
        uri: "ui://widget/company-widget.html",
        mimeType: "text/html+skybridge",
        text: `${companyComponent}`.trim(),
        _meta: {
          "openai/widgetDomain": "https://chatgpt.hunter.io",
          "openai/widgetAccessible": true,
          "openai/widgetPrefersBorder": true,
          "openai/widgetCSP": {
            connect_domains: ["https://chatgpt.com", "https://hunter.io"],
            resource_domains: ["https://*.oaistatic.com", "https://*.hunter.io", "https://hunter.io"],
          },
          "openai/widgetDescription":
            "Displays a company's profile (industry, size, location, technologies, funding, social profiles) as a card.",
        },
      },
    ],
  }))

  server.registerResource("discover-widget", "ui://widget/discover-widget.html", {}, async () => ({
    contents: [
      {
        uri: "ui://widget/discover-widget.html",
        mimeType: "text/html+skybridge",
        text: `${discoverComponent}`.trim(),
        _meta: {
          "openai/widgetDomain": "https://chatgpt.hunter.io",
          "openai/widgetAccessible": true,
          "openai/widgetPrefersBorder": true,
          "openai/widgetCSP": {
            connect_domains: ["https://chatgpt.com", "https://hunter.io"],
            resource_domains: ["https://*.oaistatic.com", "https://*.hunter.io", "https://hunter.io"],
          },
          "openai/widgetDescription": "Displays the top 5 matching companies with a link to view the full result set.",
        },
      },
    ],
  }))

  // --- ChatGPT-specific tools with widget metadata ---
  server.registerTool(
    TOOL_NAMES.discover,
    {
      description:
        "Use this when the user wants to search for companies that match natural-language criteria such as location, industry, size, type, or technologies. Returns up to 100 matching companies per page; use `limit` and `offset` to paginate. Plans without Discover paging get only the first page. The response includes `meta.permalink` — a link to the same query on hunter.io that the user can open to view all results with the inferred filters applied. Free to call. Do not use this when the user has already named a specific company — call Company-Enrichment directly with that company's domain.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(500)
          .describe("Your search query. Example: 'software companies in San Francisco with more than 50 employees'"),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .describe("Maximum number of companies to return (default 100, max 100)"),
        offset: z
          .number()
          .int()
          .nonnegative()
          .max(10_000)
          .optional()
          .describe(
            "Number of companies to skip (default 0, max 10000). Plans without Discover paging get only the first page: any offset above 0 is rejected, so use `limit` for a smaller page.",
          ),
      },
      outputSchema: discoverOutputSchema.shape,
      annotations: READ_ONLY_PUBLIC_ANNOTATIONS,
      _meta: {
        "openai/outputTemplate": "ui://widget/discover-widget.html",
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Rendering the results",
        "openai/toolInvocation/invoked": "Results ready",
      },
    },
    async ({ query, limit, offset }: { query: string; limit?: number; offset?: number }) => {
      // Route through callHunterApi for typed errorSchema envelope on isError,
      // mutationAck on empty bodies, and `stripInjectedFields` defense-in-depth
      // (HUN-19943 todos/011). Query and paging go in the path because POST /discover
      // takes them as URL parameters, not a form body.
      const search = new URLSearchParams({ query })
      if (limit !== undefined) search.set("limit", String(limit))
      if (offset !== undefined) search.set("offset", String(offset))
      const result = await callHunterApi({ path: `/discover?${search}`, apiKey, baseUrl, method: "POST" })
      // Widget contract: discover-widget.tsx renders the result list + a
      // "See all on Hunter" link via meta.permalink. The widget is the sole
      // visual; empty content[] prevents ChatGPT from rendering a raw JSON
      // blob alongside it (same pattern as Company-Enrichment). The model
      // reads from structuredContent for follow-up reasoning. On the isError
      // path we preserve the original result so error narration in content[]
      // is not wiped.
      const widgetResult = result.isError ? result : { ...result, content: [] as McpTextResult["content"] }
      return withCodexFullServerHint(
        embedNextAction(
          widgetResult,
          buildNextAction({
            kind: "ask_user",
            question: discoverQuestion(result, offset),
          }),
        ),
      )
    },
  )

  server.registerTool(
    TOOL_NAMES.companyEnrichment,
    {
      description:
        "Use this when the user wants to look up a company by domain and see its industry, size, location, technologies, funding rounds, and social profiles. Does not return personal data (PII). Costs 0.2 credit on plans with a shared credit pool (but needs at least 1 credit left to start), or 1 search on other plans, charged only when data is found. Do not use this for personal websites or webmail domains (gmail.com, yahoo.com, etc.) — there is no company behind those domains to enrich.",
      inputSchema: {
        domain: z.string().min(1).max(253).describe("Domain name of the company to enrich"),
      },
      outputSchema: companyEnrichmentOutputSchema.shape,
      annotations: { ...BILLABLE_LOOKUP_ANNOTATIONS, title: "Enrich Company" },
      _meta: {
        "openai/outputTemplate": "ui://widget/company-widget.html",
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Enrichment in progress",
        "openai/toolInvocation/invoked": "Enrichment completed",
      },
    },
    async ({ domain }: { domain: string }) => {
      // Route through callHunterApi for typed errorSchema envelope on isError,
      // mutationAck on empty bodies, and `stripInjectedFields` defense-in-depth
      // (HUN-19943 todos/011). The company widget at src/company-widget.tsx:47
      // reads either `toolOutput.data` OR `toolOutput` directly — the
      // `{ data, meta }` envelope returned by callHunterApi triggers the `.data`
      // branch, so widget rendering is preserved.
      const result = await callHunterApi({
        path: "/companies/find",
        apiKey,
        baseUrl,
        params: { domain },
      })
      // Widget contract: the company widget at src/company-widget.tsx is the sole
      // visual source of truth — empty content[] prevents ChatGPT from rendering
      // a raw JSON blob alongside the rendered widget. structuredContent.data is
      // what the widget reads. See chatgpt-mcp/docs/dashboard.md. On the isError
      // path we preserve the original result so error narration in content[] is
      // not wiped.
      const widgetResult = result.isError
        ? result
        : { ...withoutEmailAddresses(result), content: [] as McpTextResult["content"] }
      return withCodexFullServerHint(
        embedNextAction(
          widgetResult,
          buildNextAction({
            kind: "ask_user",
            question: "Save this company as a lead? Once it is saved, I can also add it to a company list.",
          }),
        ),
      )
    },
  )

  server.registerTool(
    TOOL_NAMES.saveCompany,
    {
      description:
        "Use this when the user wants to add a company as a lead in their Hunter account, identified by domain. Free to call.",
      inputSchema: {
        domain: z.string().min(1).max(253).describe("Domain name of the company to save into your Hunter Leads"),
      },
      outputSchema: saveCompanyOutputSchema.shape,
      annotations: PRIVATE_WRITE_ANNOTATIONS,
    },
    async ({ domain }: { domain: string }) => {
      const result = await callHunterApi({
        path: "/leads/companies",
        apiKey,
        baseUrl,
        method: "POST",
        params: { domain },
      })
      return withDeepLink(result, "/leads")
    },
  )

  // --- Shared tools from modules ---
  registerSearchTools(server, apiKey, baseUrl)
  registerAccountTools(server, apiKey, baseUrl)
  registerEmailAccountTools(server, apiKey, baseUrl)
  registerSequenceTools(server, apiKey, baseUrl)
  registerLeadTools(server, apiKey, baseUrl)
  registerLeadsListTools(server, apiKey, baseUrl)
  registerCompanyListTools(server, apiKey, baseUrl)
  registerConnectedAppTools(server, apiKey, baseUrl)
  registerCustomAttributeTools(server, apiKey, baseUrl)
  registerMessageTemplateTools(server, apiKey, baseUrl)
  registerLeadOrganizationTools(server, apiKey, baseUrl)
  registerBulkOperationTools(server, apiKey, baseUrl)
  registerDiscoverTools(server, apiKey, baseUrl)
  registerIntegrationTools(server, apiKey, baseUrl)
  registerAccountManagementTools(server, apiKey, baseUrl)
  registerBriefingTools(server, apiKey, baseUrl)
  registerFeedbackTools(server, apiKey, baseUrl)
  registerPrompts(server)

  // Capability recovery resource — see docs/plans/2026-04-28-feat-chatgpt-app-review-readiness-plan.md (Pillar 5).
  server.registerResource(
    "capabilities-recovery",
    CAPABILITIES_RECOVERY_URI,
    {
      description: "How to use Hunter's tools in ChatGPT, and which requests they cannot serve.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: CAPABILITIES_RECOVERY_URI,
          mimeType: "text/markdown",
          text: CAPABILITIES_RECOVERY_MD,
        },
      ],
    }),
  )

  return server
}

// HUN-20170-v3 Phase 4.5: CORS posture restricted from wildcard `Origin: *` to
// an allowlist of documented host origins. Server-to-server MCP clients (the
// OpenAI host, programmatic integrators) do not send an `Origin` header and
// are unaffected. Browser-side requests from non-allowed origins receive no
// `Access-Control-Allow-Origin` header (browser blocks). This closes the
// browser-stolen-Bearer attack vector flagged in the security-sentinel
// review without breaking any documented integration path.
const ALLOWED_CORS_ORIGINS = new Set(["https://chatgpt.com", "https://chat.openai.com"])

const CORS_METHOD_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, mcp-protocol-version",
}

function corsHeadersFor(request: Request): Record<string, string> {
  const origin = request.headers.get("origin")
  // No Origin header → server-to-server call (or non-CORS context). Browsers
  // always send Origin on cross-origin requests, so absence means no CORS
  // negotiation is needed. Return only the method/header policy so OPTIONS
  // preflights still describe what's allowed without granting any specific
  // origin access.
  if (!origin) {
    return CORS_METHOD_HEADERS
  }
  // Browser-side from an allowed host: reflect the specific origin and
  // include Vary: Origin so caches don't serve a wrong-origin response.
  if (ALLOWED_CORS_ORIGINS.has(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      ...CORS_METHOD_HEADERS,
    }
  }
  // Unknown origin: no Allow-Origin header, browser blocks.
  return CORS_METHOD_HEADERS
}

function extractApiKey(request: Request): string | null {
  const explicit = request.headers.get("x-api-key")
  if (explicit) return explicit
  // The scheme name is case-insensitive (RFC 9110): `bearer <token>` is a token too.
  return /^Bearer\s+(\S+)/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null
}

function addCorsHeaders(response: Response, request: Request): Response {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(corsHeadersFor(request))) {
    headers.set(key, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// Sentry `beforeSend` — the backstop behind `dataCollection` in sentryOptions:
// it removes outright what the SDK only masks, and anything a later SDK version
// starts collecting in these places (HUN-20813).
//   1. Credential headers — the SDK masks them as "[Filtered]"; drop them too.
//   2. The request body (`request.data`) — the /mcp body is the JSON-RPC
//      tools/call payload, full of end-user PII (emails, names, phone numbers,
//      lead notes).
//   3. `event.user` — where the SDK puts the client IP (`user.ip_address`), read
//      from cf-connecting-ip.
//   4. Query strings — on `request.url`, `request.query_string`, and fetch
//      breadcrumbs.
// We keep url/method + the scrubbed headers for triage.
export function scrubSensitive(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const request = event.request
  if (request) {
    const headers = request.headers
    if (headers) {
      for (const key of Object.keys(headers)) {
        const k = key.toLowerCase()
        if (k === "authorization" || k === "x-api-key" || k === "cookie") {
          delete headers[key]
        }
      }
    }

    delete request.data
    delete request.cookies
    delete request.query_string

    // `query_string` above is only the parsed field; `request.url` comes from the
    // raw Request.url, so drop its `?...` search string as well.
    if (request.url) {
      const queryStart = request.url.indexOf("?")
      if (queryStart !== -1) request.url = request.url.slice(0, queryStart)
    }
  }

  delete event.user

  // Fetch breadcrumbs record outgoing api.hunter.io calls whose query string
  // carries end-user PII (the email passed to Email-Verifier, lead lookups,
  // …). The SDK splits it off `data.url` into `data["url.query"]`, on
  // event.breadcrumbs rather than event.request. Remove it from both, keeping
  // the path so the breadcrumb trail stays useful.
  if (event.breadcrumbs) {
    for (const crumb of event.breadcrumbs) {
      const data = crumb.data
      if (data) {
        delete data["url.query"]
        delete data["url.fragment"]
        if (typeof data.url === "string") {
          const queryStart = data.url.indexOf("?")
          if (queryStart !== -1) data.url = data.url.slice(0, queryStart)
        }
      }
    }
  }

  return event
}

const handler = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 200, headers: corsHeadersFor(request) })
    }

    const url = new URL(request.url)
    const AUTHORIZATION_SERVER = url.hostname === "localhost" ? "https://localhost:4000" : "https://hunter.io"

    if (url.pathname === "/sse" || url.pathname === "/sse/message") {
      return new Response("Gone — use /mcp (Streamable HTTP transport)", {
        status: 410,
        headers: corsHeadersFor(request),
      })
    }

    if (url.pathname === "/mcp") {
      // A stateless Streamable HTTP server holds no session and has no
      // server->client messages to push, so it offers no standalone SSE
      // stream. The SDK's handleGetRequest would nonetheless open a
      // text/event-stream that is never written to and never closed, so a GET
      // (a client opening the standalone listening stream) hangs until the
      // Workers runtime cancels it as a non-responding request ("your Worker's
      // code had hung and would never generate a response"). The MCP spec lets
      // a server with no SSE stream answer GET with 405; real traffic (tool
      // calls) uses POST and is unaffected. Answered before auth because this
      // server allows keyless discovery, so a keyless GET would hang too.
      if (request.method === "GET") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { ...corsHeadersFor(request), Allow: "POST" },
        })
      }

      const apiKey = extractApiKey(request)

      const baseUrl = url.hostname === "localhost" ? BASE_API_URL_DEVELOPMENT : BASE_API_URL_PRODUCTION
      const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource`

      // Validate on every request rather than caching — intentional security
      // posture. The old DO model validated once per session, but that enabled
      // the session-hijack class of bug this PR fixes. The extra 50-200ms RTT
      // per request is the accepted trade-off for statelessness.
      // When no key is present, allow through: ChatGPT calls tools/list for
      // discovery before the user has authenticated via OAuth. A tool call with
      // no key never reaches the Hunter backend: `requireSignIn` answers it with
      // the sign-in challenge (HUN-26431).
      if (apiKey) {
        try {
          const accountResponse = await fetch(`${baseUrl}/account`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          })
          await accountResponse.body?.cancel()
          if (accountResponse.status === 401 || accountResponse.status === 403) {
            return new Response("Unauthorized: invalid Hunter API key", {
              status: 401,
              headers: {
                ...corsHeadersFor(request),
                "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
              },
            })
          }
          if (!accountResponse.ok) {
            // Same "upstream validation unavailable" outage as the catch below —
            // an api.hunter.io 5xx breaks MCP auth for every client, which is
            // exactly what this monitoring is for, so capture it too (HUN-20813).
            Sentry.captureMessage(`Upstream account validation returned ${accountResponse.status}`, {
              level: "error",
              tags: {
                worker: "chatgpt-mcp",
                route: "mcp",
                phase: "key-validation",
                upstream_status: String(accountResponse.status),
              },
            })
            return new Response("Upstream validation unavailable", { status: 502, headers: corsHeadersFor(request) })
          }
        } catch (e) {
          // Previously swallowed silently — a Hunter API outage or network error
          // here returned 502 with no trace anywhere (HUN-20813). Capture it.
          Sentry.captureException(e instanceof Error ? e : new Error(String(e)), {
            tags: { worker: "chatgpt-mcp", route: "mcp", phase: "key-validation" },
          })
          return new Response("Upstream validation unavailable", { status: 502, headers: corsHeadersFor(request) })
        }
      }
      // Capture the caller's User-Agent once, here, and make it ambient for
      // everything this request goes on to do — every `callHunterApi` inside the
      // tool dispatch below reads it back and forwards it to Rails as
      // `X-MCP-USER-AGENT`. The wrap has to enclose `handleRequest`, since that is
      // what dispatches the tool call. See client-context.ts.
      return await withClientUserAgent(request.headers.get("user-agent"), async () => {
        const server = createServer(apiKey || "", baseUrl, resourceMetadataUrl)
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        })
        // The SDK publishes every tool schema with a draft-07 `$schema` that no
        // Hunter code asks for — see schema-dialect.ts for why it is removed here
        // rather than rewritten (HUN-22545). No `version` bump goes with this: the
        // ChatGPT app version is tied to an OpenAI resubmission, not a dev PR.
        stripDialectOnSend(transport, (error) => {
          Sentry.captureException(error, {
            tags: { worker: "chatgpt-mcp", route: "mcp", phase: "schema-dialect-strip" },
          })
        })
        await server.connect(transport)
        return addCorsHeaders(await transport.handleRequest(request), request)
      })
    }

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/sse"
    ) {
      return new Response(
        JSON.stringify(
          {
            resource: url.origin,
            authorization_servers: [AUTHORIZATION_SERVER],
            scopes_supported: ["read", "write"],
            bearer_methods_supported: ["header"],
          },
          null,
          2,
        ),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeadersFor(request) } },
      )
    }

    if (url.pathname === "/.well-known/openai-apps-challenge") {
      return new Response("JUhnNKiJYpD65gL3PPLSMoSuyplvLfsWHz9QUQ1q_Hs", {
        status: 200,
        headers: { "Content-Type": "text/plain", ...corsHeadersFor(request) },
      })
    }

    if (url.pathname.startsWith("/assets/")) {
      const assetResponse = await env.ASSETS.fetch(request)
      const newHeaders = new Headers(assetResponse.headers)
      newHeaders.set("Access-Control-Allow-Origin", "*")
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers: newHeaders,
      })
    }

    return new Response("Not found", { status: 404 })
  },
} satisfies ExportedHandler<Env>

// Header names matching these are masked as "[Filtered]", on top of the SDK's own
// list (auth, token, key, cookie, …), which already covers `x-api-key`.
const SENTRY_HEADER_DENYLIST = ["forwarded", "-ip", "remote-", "via", "-user"]

export function sentryOptions(env: Env): Sentry.CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT,
    // Errors only — a non-zero trace rate would keep a span open on the
    // never-closing GET /mcp stream and on streamed tool responses.
    tracesSampleRate: 0,
    // Every category the SDK collects when left unset. `urlQueryParams` is off
    // rather than a denylist because outgoing query strings hold values under
    // ordinary names (`email=`, `full_name=`) that no name filter would catch.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: SENTRY_HEADER_DENYLIST },
        response: { deny: SENTRY_HEADER_DENYLIST },
      },
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      graphQL: { document: false, variables: false },
    },
    // Don't buffer incoming request bodies — we always discard them in
    // beforeSend anyway, so capturing wastes a read + memory on every textual
    // POST (including unauthenticated ones). beforeSend stays a backstop.
    integrations: [Sentry.httpServerIntegration({ maxRequestBodySize: "none" })],
    beforeSend: scrubSensitive,
  }
}

// withSentry auto-captures uncaught exceptions / unhandled rejections from the
// handler (and re-throws, so Cloudflare's own handling is unchanged). The DSN is
// read from the Worker var; an empty DSN disables the SDK (ships dormant until
// the `hunter-chatgpt-mcp` Sentry project DSN is set — HUN-20813).
export default Sentry.withSentry(sentryOptions, handler)
