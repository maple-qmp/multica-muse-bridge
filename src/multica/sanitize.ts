import { z } from 'zod'

const controlChars = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

export function sanitizeText(value: string, maxLength: number): string {
  const cleaned = value.replace(controlChars, '').trim()
  if (cleaned.length <= maxLength) return cleaned
  return cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '…'
}

export const notifyMuseInputSchema = z.object({
  event_type: z.enum(['needs_signoff', 'blocked_question', 'digest']),
  issue_key: z.string().trim().regex(/^[A-Z][A-Z0-9_-]{0,15}-\d{1,8}$/, 'Expected issue key like POLA-3'),
  issue_id: z.uuid(),
  thread_id: z.uuid().optional(),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(1000),
  action_needed: z.string().trim().min(1).max(400),
  pr_url: z
    .string()
    .trim()
    .url()
    .refine((value) => value.startsWith('https://'), 'pr_url must use https://')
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

  const keyBasis = `${payload.issue_id}:${payload.event_type}:${payload.title}:${payload.summary}:${payload.action_needed}`
  const fallbackKey = `multica-${payload.event_type}-${(await sha256Hex(keyBasis)).slice(0, 24)}`

  return {
    payload,
    payloadJson: JSON.stringify(payload),
    idempotencyKey: input.idempotency_key ?? fallbackKey,
  }
}
