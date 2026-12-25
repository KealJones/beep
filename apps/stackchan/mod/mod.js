import { defineMod } from 'mod-kit'
import { emotionFromName } from 'face-state'
import { perform, validateAction } from 'beep-actions'
import { token } from 'beep-config'

function requireSuccess(result) {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

function pose(yaw, pitch) {
  return {
    position: { x: 0, y: 0, z: 0 },
    rotation: { r: 0, p: pitch * Math.PI / 180, y: yaw * Math.PI / 180 },
  }
}

export default defineMod({
  setup(context) {
    let listener
    let busy = false
    const body = {
      expression(value) { context.face.setEmotion(emotionFromName(value.toUpperCase())) },
      async speak(text) {
        const balloon = context.ui.showBalloon(text)
        try {
          requireSuccess(await context.audio.say(text))
        } finally {
          balloon[Symbol.dispose]()
        }
      },
      async move(yaw, pitch, nod) {
        const lease = requireSuccess(await context.motion.acquireTorque())
        try {
          requireSuccess(await lease.setPose(pose(yaw, pitch), 0.35))
          if (nod) requireSuccess(await lease.setPose(pose(0, 0), 0.35))
        } finally {
          requireSuccess(await lease.close())
        }
      },
    }
    context.ui.drawer.addDrawerButton({
      key: 'beep-connection',
      label: 'Toggle Beep connection',
      callback: async () => {
        if (listener) {
          if (listener.close().ok) {
            listener = undefined
            context.ui.showBalloon('Beep disconnected')
          }
          return
        }
        if (token.length < 24) {
          context.ui.showBalloon('Set a Beep token before building.')
          return
        }
        const ready = await context.connectivity.network?.ready
        if (ready?.status !== 'connected') {
          context.ui.showBalloon('Beep needs a Wi-Fi connection.')
          return
        }
        if (listener || context.lifecycle.closed) return
        const prepared = context.connectivity.HttpServer.create({
          port: 8080,
          maxRequestBodyBytes: 4096,
          routes: [{
            method: 'POST',
            path: '/beep/action',
            async handle(c) {
              if (c.req.header('authorization') !== 'Bearer ' + token) {
                return c.json({ ok: false }, 401)
              }
              if (busy) return c.json({ ok: false, error: 'Robot busy' }, 409)
              busy = true
              try {
                let request
                try { request = await c.req.json() } catch { return c.json({ ok: false }, 400) }
                const action = validateAction(request?.name, request)
                if (!action) return c.json({ ok: false }, 400)
                await perform(body, action)
                return c.json({ ok: true })
              } catch (error) {
                context.log.warn(String(error))
                return c.json({ ok: false, error: 'Action failed' }, 500)
              } finally {
                busy = false
              }
            },
          }],
        })
        if (!prepared.ok) {
          context.ui.showBalloon(prepared.error.message)
          return
        }
        const opened = prepared.value.start()
        if (!opened.ok) {
          context.ui.showBalloon(opened.error.message)
          return
        }
        listener = opened.value
        context.ui.showBalloon('Beep ready')
      },
    })
    context.ui.showBalloon('Hi. I am Beep.')
  },
})
