import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import {
  AUTO_SAVE_CONDITION,
  BILLABLE_DESTRUCTIVE_ANNOTATIONS,
  READ_ONLY_PUBLIC_ANNOTATIONS,
  TOOL_NAMES,
  buildNextAction,
  callHunterApi,
  desc,
  domainStringSchema,
  embedNextAction,
  hunterDomainSearchPath,
  hunterLink,
  hunterResultText,
  parseHunterApiData,
  verifierAutoSaveNote,
  withDeepLink,
  verifierNoAnswerAsUnknown,
  isVerifierPending,
  VERIFICATION_PENDING_MESSAGE,
  VERIFICATION_PENDING_REASON,
  type McpTextResult,
} from "../helpers"
import {
  buildResponseSchema,
  errorSchema,
  nullableNumber,
  type HunterError,
  type HunterErrorCode,
} from "../schemas/common"
import { withCodexFullServerHint } from "../codex-hint"

interface EmailVerifierData {
  status?: string
  email?: string
}

const emailVerifierDataSchema = z
  .object({
    status: z.string(),
    result: z.string().optional(),
    score: nullableNumber(),
    email: z.string(),
    regexp: z.union([z.boolean(), z.null()]).optional(),
    gibberish: z.union([z.boolean(), z.null()]).optional(),
    disposable: z.union([z.boolean(), z.null()]).optional(),
    webmail: z.union([z.boolean(), z.null()]).optional(),
    mx_records: z.union([z.boolean(), z.null()]).optional(),
    smtp_server: z.union([z.boolean(), z.null()]).optional(),
    smtp_check: z.union([z.boolean(), z.null()]).optional(),
    accept_all: z.union([z.boolean(), z.null()]).optional(),
    block: z.union([z.boolean(), z.null()]).optional(),
    sources: z.array(z.unknown()).optional(),
  })
  .loose()

const emailVerifierOutputSchema = buildResponseSchema(emailVerifierDataSchema)

const emailCountDataSchema = z
  .object({
    total: z.number().int().nonnegative(),
    personal_emails: z.number().int().nonnegative().optional(),
    generic_emails: z.number().int().nonnegative().optional(),
    department: z.object({}).loose().optional(),
    seniority: z.object({}).loose().optional(),
  })
  .loose()

const emailCountOutputSchema = buildResponseSchema(emailCountDataSchema)

// Email-Verifier for a list, in one tool call (HUN-26385). chatgpt-mcp only, so
// the name is not in the shared TOOL_NAMES.
export const VERIFY_EMAILS = "Verify-Emails"
const VERIFY_EMAILS_MAX = 50
// A Worker keeps at most 6 connections open.
const VERIFY_CONCURRENCY = 5
// Rails throttles /v2/email-verifier at 10 requests a second per API key.
const VERIFY_START_INTERVAL_MS = 125
// ChatGPT drops a tool call after about 60 s, and Rails answers a slow check with
// a 202 after about 23 s. No request starts after the cutoff, and the deadline
// aborts the requests still open.
const VERIFY_START_CUTOFF_MS = 35_000
const VERIFY_DEADLINE_MS = 45_000
const VERIFY_PENDING_RETRY_MS = 3_000
// Errors that every later request of the call would get too.
const VERIFY_BATCH_STOPPING_ERRORS = new Set<HunterErrorCode>([
  "quota_exceeded",
  "rate_limited",
  "unauthorized",
  "feature_not_in_plan",
])

const optionalFlag = () => z.union([z.boolean(), z.null()]).optional()

const verifyEmailsRowSchema = z.object({
  email: z.string(),
  status: z
    .string()
    .describe("Hunter's status (valid, invalid, accept_all, webmail, disposable, unknown), or not_verified."),
  reason: z
    .enum(["out_of_credits", "pending", "time_limit", "invalid_input", "error"])
    .optional()
    .describe(
      "Why Hunter has no definite status for this address. pending: Hunter is still checking it. time_limit: not sent before the call ran out of time.",
    ),
  score: nullableNumber().optional(),
  accept_all: optionalFlag(),
  disposable: optionalFlag(),
  webmail: optionalFlag(),
  block: optionalFlag(),
  gibberish: optionalFlag(),
  regexp: optionalFlag(),
  mx_records: optionalFlag(),
  smtp_server: optionalFlag(),
  smtp_check: optionalFlag(),
  error: errorSchema.optional(),
})

const verifyEmailsMetaSchema = z.object({
  addresses: z.number().int().nonnegative(),
  duplicates_removed: z.number().int().nonnegative(),
  by_status: z.record(z.string(), z.number().int().nonnegative()),
  by_reason: z.record(z.string(), z.number().int().nonnegative()),
})

const verifyEmailsOutputSchema = buildResponseSchema(z.array(verifyEmailsRowSchema), verifyEmailsMetaSchema).extend({
  credits: z
    .object({ used: z.number().nonnegative(), unit: z.enum(["credit", "search", "verification"]) })
    .optional()
    .describe("What Hunter charged for the requests of this call that returned."),
})

type VerifyEmailsRow = z.infer<typeof verifyEmailsRowSchema>
type CreditUnit = "credit" | "search" | "verification"

const VERIFY_FLAGS = [
  "accept_all",
  "disposable",
  "webmail",
  "block",
  "gibberish",
  "regexp",
  "mx_records",
  "smtp_server",
  "smtp_check",
] as const

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function errorOf(result: McpTextResult): HunterError {
  const error = (result.structuredContent as { error?: HunterError } | undefined)?.error
  return error ?? { code: "upstream_error", retryable: true, message: "Hunter returned an error." }
}

function networkFailure(error: unknown): McpTextResult {
  const message = `Network failure calling Hunter: ${error instanceof Error ? error.message : String(error)}`
  return {
    content: [{ type: "text" as const, text: message, annotations: { audience: ["user"] } }],
    structuredContent: { error: { code: "upstream_error" as const, retryable: true, message } },
    isError: true,
  }
}

// What Email-Verifier returns for a check still running when the deadline aborts it.
function stillPending(email: string): McpTextResult {
  return {
    content: [],
    structuredContent: { data: { email, status: "unknown", score: null }, message: VERIFICATION_PENDING_MESSAGE },
  }
}

// The distinct addresses in input order. Two spellings that differ only in case
// are one address.
function distinctAddresses(emails: string[]): string[] {
  const seen = new Set<string>()
  return emails.filter((email) => {
    const key = email.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function verifiedRow(email: string, result: McpTextResult): VerifyEmailsRow {
  if (result.isError) {
    const error = errorOf(result)
    if (error.code === "quota_exceeded") return { email, status: "not_verified", reason: "out_of_credits" }
    const reason = error.code === "validation" || error.code === "invalid_input" ? "invalid_input" : "error"
    return { email, status: "not_verified", reason, error }
  }
  if (isVerifierPending(result)) return { email, status: "unknown", reason: "pending", score: null }
  const data = (result.structuredContent as { data?: Record<string, unknown> } | undefined)?.data ?? {}
  const row: VerifyEmailsRow = {
    email,
    status: typeof data.status === "string" ? data.status : "unknown",
    score: typeof data.score === "number" ? data.score : null,
  }
  for (const flag of VERIFY_FLAGS) {
    const value = data[flag]
    if (typeof value === "boolean" || value === null) row[flag] = value
  }
  return row
}

// The time before a second try, or undefined when the answer is final. A rate limit
// waits its full Retry-After: an earlier try gets the same limit. When the wait does
// not fit before the cutoff, the caller does not try again.
function retryDelay(result: McpTextResult): number | undefined {
  if (isVerifierPending(result)) return VERIFY_PENDING_RETRY_MS
  if (!result.isError) return undefined
  const error = errorOf(result)
  if (error.code !== "rate_limited") return undefined
  return Math.max(error.retry_after_seconds ?? 1, 1) * 1000
}

/**
 * Verifies each address with /v2/email-verifier, which charges and saves leads as
 * Email-Verifier does. Up to VERIFY_CONCURRENCY requests are open at once. Each
 * address gets one more try after a pending answer or a rate limit. Every address
 * gets a row, also when the call stops early.
 */
async function verifyAddresses(emails: string[], apiKey: string, baseUrl: string) {
  const startedAt = Date.now()
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), VERIFY_DEADLINE_MS)
  let stoppedBy: HunterError | undefined
  let nextStartAt = startedAt
  let credits: { used: number; unit: CreditUnit } | undefined

  const addCredits = (headers: Headers) => {
    const used = Number(headers.get("x-credits-used"))
    const unit = headers.get("x-credits-unit")
    if (!Number.isFinite(used) || (unit !== "credit" && unit !== "search" && unit !== "verification")) return
    if (!credits) credits = { used, unit }
    else if (credits.unit === unit) credits.used += used
  }

  const mayStart = () => stoppedBy === undefined && Date.now() - startedAt < VERIFY_START_CUTOFF_MS

  // Undefined when the request did not start.
  const attempt = async (email: string): Promise<McpTextResult | undefined> => {
    if (!mayStart()) return undefined
    const now = Date.now()
    const startAt = Math.max(now, nextStartAt)
    nextStartAt = startAt + VERIFY_START_INTERVAL_MS
    if (startAt > now) await sleep(startAt - now)
    if (!mayStart()) return undefined
    try {
      const result = await callHunterApi({
        path: "/email-verifier",
        apiKey,
        baseUrl,
        params: { email },
        signal: deadline.signal,
        onHeaders: addCredits,
      })
      return verifierNoAnswerAsUnknown(result, email)
    } catch (error) {
      return deadline.signal.aborted ? stillPending(email) : networkFailure(error)
    }
  }

  const verify = async (email: string): Promise<VerifyEmailsRow> => {
    let result = await attempt(email)
    const delay = result && retryDelay(result)
    if (result && delay !== undefined && Date.now() - startedAt + delay < VERIFY_START_CUTOFF_MS) {
      await sleep(delay)
      result = (await attempt(email)) ?? result
    }
    if (result?.isError && VERIFY_BATCH_STOPPING_ERRORS.has(errorOf(result).code)) stoppedBy ??= errorOf(result)
    if (result) return verifiedRow(email, result)
    if (stoppedBy?.code === "quota_exceeded") return { email, status: "not_verified", reason: "out_of_credits" }
    if (stoppedBy) return { email, status: "not_verified", reason: "error", error: stoppedBy }
    return { email, status: "not_verified", reason: "time_limit" }
  }

  const rows: VerifyEmailsRow[] = Array.from({ length: emails.length })
  const queue = emails.flatMap((email, index) => {
    if (z.email().safeParse(email).success) return [index]
    rows[index] = {
      email,
      status: "not_verified",
      reason: "invalid_input",
      error: { code: "invalid_input", retryable: false, message: "This is not a valid email address." },
    }
    return []
  })
  let next = 0
  const worker = async () => {
    while (next < queue.length) {
      const index = queue[next++]!
      rows[index] = await verify(emails[index]!)
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, queue.length) }, worker))
  } finally {
    clearTimeout(timer)
  }
  return {
    rows,
    stoppedBy,
    credits: credits && { used: Math.round(credits.used * 10) / 10, unit: credits.unit },
  }
}

function countBy(rows: VerifyEmailsRow[], key: "status" | "reason"): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const row of rows) {
    const value = row[key]
    if (value !== undefined) counts[value] = (counts[value] ?? 0) + 1
  }
  return counts
}

function verifyEmailsSummary(rows: VerifyEmailsRow[], stoppedBy: HunterError | undefined): string {
  const byStatus = countBy(rows, "status")
  const byReason = countBy(rows, "reason")
  const statuses = Object.entries(byStatus)
    .map(([status, count]) => `${count} ${status}`)
    .join(", ")
  const parts = [`Results for ${rows.length} addresses: ${statuses}.`]
  if (byReason.out_of_credits) {
    parts.push(
      `${byReason.out_of_credits} were not verified because the Hunter quota is used up. The quota resets at the start of the next billing cycle.`,
    )
  }
  if (byReason.pending) {
    parts.push(
      `Hunter is still checking ${byReason.pending} (reason pending). In about a minute, call ${VERIFY_EMAILS} again with only those addresses. Hunter does not charge twice for an address in the same billing period.`,
    )
  }
  if (byReason.time_limit) {
    parts.push(
      `${byReason.time_limit} were not sent because this call ran out of time (reason time_limit). Call ${VERIFY_EMAILS} again with only those addresses.`,
    )
  }
  if (byReason.invalid_input) {
    parts.push(`${byReason.invalid_input} were not checked: see each row's error.message.`)
  }
  if (byReason.error) {
    parts.push(
      stoppedBy && stoppedBy.code !== "quota_exceeded"
        ? `The call stopped early (${stoppedBy.code}): ${stoppedBy.message} Tell the user why. Once it is fixed, call ${VERIFY_EMAILS} again with only the addresses that have reason error.`
        : `${byReason.error} failed: see each row's error.`,
    )
  }
  if (byStatus.valid || byStatus.accept_all) {
    parts.push(
      `${AUTO_SAVE_CONDITION}, Hunter saves the valid and accept_all addresses in All people (${hunterLink("/leads", "verify-emails")}) unless the team is at its leads limit. Tell the user to look there before you say that nothing was saved or offer to save or import them again.`,
    )
  }
  return parts.join(" ")
}

// The ChatGPT app ships no tool that returns a person or an email address
// (HUN-23709). Email-Verifier and Verify-Emails only check addresses the user
// gives, and Email-Count returns counts with a link to the addresses on hunter.io.
export function registerSearchTools(server: McpServer, apiKey: string, baseUrl: string) {
  server.registerTool(
    TOOL_NAMES.emailVerifier,
    {
      description: `Use this when the user wants to check whether an email address they provide is deliverable. For 2 or more addresses, use ${VERIFY_EMAILS} instead: it checks up to ${VERIFY_EMAILS_MAX} in one call. Returns a status (valid, invalid, accept_all, etc.) and a confidence score. Costs 1 verification (0.5 credit on plans with a shared credit pool), charged only for valid, invalid, or accept_all results. Verify a role address (info@, support@, geral@, etc.) when the user asks. When you choose which addresses to verify, skip role addresses: they often return accept_all, which is billed. ${AUTO_SAVE_CONDITION}, Hunter itself saves a valid or accept_all address as a lead in All people (https://hunter.io/leads, the Leads page with no list selected), whatever save_leads is. In that case, an existing lead with this address also takes the new verification status, and if that status is invalid, Hunter cancels the lead's unsent Sequence emails. When the user asks where verified contacts are, point them to All people.`,
      inputSchema: {
        email: z.string().email().max(254).describe("Email address to verify"),
        save_leads: z
          .boolean()
          .optional()
          .describe(
            desc`Only decides whether a valid result chains to ${TOOL_NAMES.createLeadIfMissing}, which creates the lead if it is missing and adds a new or unlisted lead to leads_list_id. A lead that is already in another list stays there. This flag does not decide whether Hunter stores the address: the team's automatic lead saving applies either way (see the tool description). Set true only when the user asked to save this address as a lead or add it to a list. Leave unset when the user only wants the check.`,
          ),
        leads_list_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            desc`The leads list to save into when save_leads is true. ${TOOL_NAMES.emailVerifier} does not use it, only forwards it to ${TOOL_NAMES.createLeadIfMissing}.`,
          ),
      },
      outputSchema: emailVerifierOutputSchema.shape,
      annotations: { ...BILLABLE_DESTRUCTIVE_ANNOTATIONS, title: "Verify Email" },
    },
    async ({ email, save_leads, leads_list_id }) => {
      const result = verifierNoAnswerAsUnknown(
        await callHunterApi({ path: "/email-verifier", apiKey, baseUrl, params: { email } }),
        email,
      )
      if (result.isError) return result

      // HUN-25357: Hunter is still checking. Ask for the same call again rather than completing.
      if (isVerifierPending(result)) {
        return embedNextAction(
          result,
          buildNextAction({
            kind: "call_tool",
            tool: TOOL_NAMES.emailVerifier,
            reason: VERIFICATION_PENDING_REASON,
            suggestedArgs: {
              email,
              ...(save_leads !== undefined && { save_leads }),
              ...(leads_list_id !== undefined && { leads_list_id }),
            },
          }),
        )
      }

      const status = parseHunterApiData<EmailVerifierData>(result)?.status
      // Only a save request may chain into a write (HUN-20651 review fix K).
      const isSave = save_leads === true

      if (status === "valid" && isSave) {
        return embedNextAction(
          result,
          buildNextAction({
            kind: "call_tool",
            tool: TOOL_NAMES.createLeadIfMissing,
            reason: "Save the verified contact as a new lead without overwriting any existing record.",
            suggestedArgs: leads_list_id !== undefined ? { email, leads_list_id } : { email },
          }),
        )
      }

      return embedNextAction(
        result,
        buildNextAction({
          kind: "complete",
          // Says where the team's automatic lead saving put a valid or accept_all
          // address (HUN-24663).
          summary:
            (isSave
              ? status
                ? `Email is ${status} — only a valid address goes on to ${TOOL_NAMES.createLeadIfMissing}.`
                : `Email verification status unavailable — ${TOOL_NAMES.createLeadIfMissing} skipped.`
              : status
                ? `Email is ${status}.`
                : "Email verification status unavailable.") + verifierAutoSaveNote(status),
        }),
      )
    },
  )

  server.registerTool(
    VERIFY_EMAILS,
    {
      description: `Use this when the user gives 2 or more email addresses and wants to know which are deliverable. Checks up to ${VERIFY_EMAILS_MAX} addresses in one call and returns one row per address, with a status (valid, invalid, accept_all, etc.) and a confidence score. It checks only the addresses that the user gives: never add an address to the list or make one up. Costs 1 verification per address (0.5 credit on plans with a shared credit pool), charged only for valid, invalid, or accept_all results. A repeat check of an address in the same billing period is free. One call costs at most ${VERIFY_EMAILS_MAX / 2} credits (${VERIFY_EMAILS_MAX} verifications on older plans). When Hunter has no definite status for an address, its row gives a reason: out_of_credits, pending (Hunter is still checking it), time_limit, invalid_input, or error. ${AUTO_SAVE_CONDITION}, Hunter itself saves each valid or accept_all address as a lead in All people (https://hunter.io/leads, the Leads page with no list selected). An existing lead with a checked address takes the new status, and if that status is invalid, Hunter cancels the lead's unsent Sequence emails. For one address, use ${TOOL_NAMES.emailVerifier}.`,
      inputSchema: {
        emails: z
          .array(z.string().trim().min(1).max(254))
          .min(1)
          .max(VERIFY_EMAILS_MAX)
          .describe(
            `The email addresses to verify, as the user gave them, at most ${VERIFY_EMAILS_MAX}. Hunter checks a repeated address once.`,
          ),
      },
      outputSchema: verifyEmailsOutputSchema.shape,
      annotations: { ...BILLABLE_DESTRUCTIVE_ANNOTATIONS, title: "Verify Emails" },
    },
    async ({ emails }) => {
      const addresses = distinctAddresses(emails)
      const { rows, stoppedBy, credits } = await verifyAddresses(addresses, apiKey, baseUrl)
      const structuredContent = {
        data: rows,
        meta: {
          addresses: addresses.length,
          duplicates_removed: emails.length - addresses.length,
          by_status: countBy(rows, "status"),
          by_reason: countBy(rows, "reason"),
        },
        ...(credits && { credits }),
      }
      return embedNextAction(
        {
          content: [
            { type: "text" as const, text: hunterResultText(structuredContent), annotations: { audience: ["user"] } },
          ],
          structuredContent,
        },
        buildNextAction({ kind: "complete", summary: verifyEmailsSummary(rows, stoppedBy) }),
      )
    },
  )

  server.registerTool(
    TOOL_NAMES.emailCount,
    {
      description:
        "Use this when the user wants to know how many email addresses Hunter has for a company domain, optionally split by personal vs generic. Returns counts only, and a link to hunter.io where the user can see the addresses. Free to call.",
      inputSchema: {
        domain: domainStringSchema.describe("Domain name to count email addresses for"),
        type: z.enum(["personal", "generic"]).optional().describe("Type of email addresses to count"),
      },
      outputSchema: emailCountOutputSchema.shape,
      annotations: READ_ONLY_PUBLIC_ANNOTATIONS,
    },
    async ({ domain, type }) => {
      const params: Record<string, string> = { domain }
      if (type) params.type = type
      const result = await callHunterApi({ path: "/email-count", apiKey, baseUrl, params })
      // The ChatGPT app cannot show the addresses (HUN-23709). Hand the user the
      // Hunter page that does.
      const linked = withDeepLink(result, hunterDomainSearchPath(domain), "email-count")
      return withCodexFullServerHint(
        embedNextAction(
          linked,
          buildNextAction({
            kind: "complete",
            summary:
              "Tell the user how many email addresses Hunter has for this domain, and that they can see them on Hunter with the viewInHunter link.",
          }),
        ),
      )
    },
  )
}
