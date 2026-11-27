import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { sideChatId } from '../muse-device.ts'
import { inbox, type WorkerEnv } from '../webhook.ts'

const rearmInput = z.strictObject({
  expected_generation: z.number().int().positive(),
})

const setupLinkInput = z.strictObject({
  session_id: z.string().regex(sideChatId),
})

export function createAdminRoutes() {
  const admin = new Hono<WorkerEnv>()

  admin.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    if (c.req.method === 'POST') {
      const origin = c.req.header('Origin')
      if (origin && origin !== new URL(c.req.url).origin) {
        return c.text('Forbidden origin', 403)
      }
    }
    return next()
  })

  admin.get('/status', async (c) => {
    const stub = inbox(c.env)
    const [setup, sideChats, bridgeHealth, breaker] = await Promise.all([
      stub.getSetupStatus(),
      stub.listSideChats(),
      stub.getMulticaBridgeHealth(),
      stub.breakerStatus(),
    ])
    return c.json({
      setup,
      side_chats: sideChats,
      bridge_health: bridgeHealth,
      breaker,
    })
  })

  admin.post('/breaker/rearm', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const parsed = rearmInput.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ error: 'expected_generation must be a positive integer.' }, 400)
    }
    const outcome = await inbox(c.env).rearmBreaker(parsed.data.expected_generation)
    return c.json(outcome, outcome.ok ? 200 : 409)
  })

  admin.post('/setup-link', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const parsed = setupLinkInput.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json({ error: 'session_id must be a valid Muse side chat session ID.' }, 400)
    }
    const issued = await inbox(c.env).createBrowserSetupLink(parsed.data.session_id)
    if (issued.state !== 'issued') {
      const status = issued.state === 'configured' ? 409 : 503
      return c.json({ error: issued.state }, status)
    }
    return c.json({
      url: new URL('/v1/setup/browser/' + issued.token, c.req.url).toString(),
      expires_at: new Date(issued.expiresAt).toISOString(),
      node_id: issued.nodeId,
      session_id: parsed.data.session_id,
    })
  })

  admin.post('/settings-link', async (c) => {
    const issued = await inbox(c.env).createSettingsLink()
    return c.json({
      url: new URL('/v1/setup/settings/' + issued.token, c.req.url).toString(),
      expires_at: new Date(issued.expiresAt).toISOString(),
    })
  })

  return admin
}
