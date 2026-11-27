import { z } from 'zod'

const controlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const bidiAndZeroWidthChars = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g
const ipv4Pattern = /^(?:\d{1,3}\.){3}\d{1,3}$/

export function sanitizeText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(controlChars, '')
    .replace(bidiAndZeroWidthChars, '')
    .trim()
  if (cleaned.length <= maxLength) return cleaned
  return cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '…'
}

function sanitizedNonEmptyString(fieldName: string, maxLength: number) {
  return z
    .string()
    .transform((value) => sanitizeText(value, maxLength))
    .refine((value) => value.length >= 1, `${fieldName} must contain visible non-control text`)
}

function isSafePublicHttpsUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false
  if (host.startsWith('[') || host.includes(':')) return false
  if (ipv4Pattern.test(host)) return false
  return host.includes('.')
}

export const notifyMuseInputSchema = z.object({
  event_type: z.enum(['needs_signoff', 'blocked_question', 'digest']),
  issue_key: z.string().trim().regex(/^[A-Z][A-Z0-9_-]{0,15}-\d{1,8}$/, 'Expected issue key like POLA-3'),
  issue_id: z.uuid(),
  thread_id: z.uuid().optional(),
  title: sanitizedNonEmptyString('title', 120),
  summary: sanitizedNonEmptyString('summary', 1000),
  action_needed: sanitizedNonEmptyString('action_needed', 400),
  pr_url: z
    .string()
    .trim()
    .refine(isSafePublicHttpsUrl, 'pr_url must be a public https:// URL without credentials or IP literals')
    .optional(),
  no_callback_required: z.boolean().default(false),
  idempotency_key: z
    .string()
    .trim()
    .regex(/^[!-~]{1,128}$/, 'idempotency_key must be 1-128 printable ASCII chars')
    .optional(),
})

export type NotifyMuseInput = z.output<typeof notifyMuseInputSchema>

export type SanitizedMulticaNotification = {
  event_type: 'needs_signoff' | 'blocked_question' | 'digest'
  issue_key: string
  issue_id: string
  thread_id?: string
  title: string
  summary: string
  action_needed: string
  pr_url?: string
  no_callback_required: boolean
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function buildMulticaNotification(input: NotifyMuseInput): Promise<{
  payload: SanitizedMulticaNotification
  payloadJson: string
  idempotencyKey: string
}> {
  const payload: SanitizedMulticaNotification = {
    event_type: input.event_type,
    issue_key: input.issue_key,
    issue_id: input.issue_id,
    ...(input.thread_id ? { thread_id: input.thread_id } : {}),
    title: sanitizeText(input.title, 120),
    summary: sanitizeText(input.summary, 1000),
    action_needed: sanitizeText(input.action_needed, 400),
    ...(input.pr_url ? { pr_url: input.pr_url } : {}),
    no_callback_required: input.no_callback_required,
  }

  const keyBasis = [
    payload.issue_id,
    payload.event_type,
    payload.thread_id ?? '',
    payload.pr_url ?? '',
    payload.title,
    payload.summary,
    payload.action_needed,
  ].join(':')
  const fallbackKey = `multica-${payload.event_type}-${(await sha256Hex(keyBasis)).slice(0, 24)}`

  return {
    payload,
    payloadJson: JSON.stringify(payload),
    idempotencyKey: input.idempotency_key ?? fallbackKey,
  }
}
