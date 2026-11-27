const BIDI_AND_ZERO_WIDTH_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001F\u007F]/g
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

export interface SanitizeResult {
  text: string
  truncated: boolean
}

export function sanitizeText(
  value: string,
  options: { multiline?: boolean; maxLength?: number } = {},
): SanitizeResult {
  const multiline = options.multiline ?? false
  let cleaned = value.replace(BIDI_AND_ZERO_WIDTH_RE, '')
  if (multiline) {
    cleaned = cleaned.replace(/\r\n?/g, '\n').replace(MULTILINE_CONTROL_RE, '')
  } else {
    cleaned = cleaned
      .replace(/[\r\n\t]+/g, ' ')
      .replace(SINGLE_LINE_CONTROL_RE, '')
      .replace(/ {2,}/g, ' ')
  }
  cleaned = cleaned.trim()

  if (options.maxLength !== undefined && options.maxLength >= 0) {
    const chars = Array.from(cleaned)
    if (chars.length > options.maxLength) {
      return {
        text: chars.slice(0, options.maxLength).join('').trimEnd(),
        truncated: true,
      }
    }
  }
  return { text: cleaned, truncated: false }
}

export function sanitizeRequiredText(
  value: string,
  options: { field: string; multiline?: boolean; maxLength: number },
): SanitizeResult {
  const result = sanitizeText(value, {
    multiline: options.multiline,
    maxLength: options.maxLength,
  })
  if (!result.text) {
    throw new Error(`${options.field} must not be empty after sanitization.`)
  }
  return result
}

export function validateHttpsUrl(
  raw: string,
  options: { allowPrivateHost?: boolean; label?: string } = {},
): string {
  const label = options.label ?? 'URL'
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error(`${label} must be a valid URL.`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https://.`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`)
  }
  const hostname = parsed.hostname.toLowerCase()
  if (!hostname) {
    throw new Error(`${label} must include a hostname.`)
  }
  if (!options.allowPrivateHost) {
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname.startsWith('[') ||
      hostname.includes(':') ||
      IPV4_LITERAL_RE.test(hostname) ||
      !hostname.includes('.')
    ) {
      throw new Error(`${label} must target a public HTTPS hostname.`)
    }
  }
  return parsed.toString()
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
