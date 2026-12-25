import { perform } from '/actions.mjs'

const head = document.querySelector('.head')
const status = document.querySelector('#status')
const reply = document.querySelector('#reply')
const form = document.querySelector('form')
const input = document.querySelector('input')
const send = document.querySelector('button')
const history = []
let audioUnavailable = false

function rotate(yaw, pitch) {
  head.style.setProperty('--yaw', `${yaw}deg`)
  head.style.setProperty('--pitch', `${pitch}deg`)
}

function speak(text) {
  return new Promise(resolve => {
    if (!('speechSynthesis' in window)) {
      audioUnavailable = true
      resolve()
      return
    }
    const speech = new SpeechSynthesisUtterance(text)
    speech.rate = 0.95
    speech.onstart = () => head.classList.add('speaking')
    const finish = () => {
      clearTimeout(timeout)
      head.classList.remove('speaking')
      resolve()
    }
    speech.onend = finish
    speech.onerror = () => { audioUnavailable = true; finish() }
    const timeout = setTimeout(() => { audioUnavailable = true; speechSynthesis.cancel(); finish() }, 20_000)
    speechSynthesis.speak(speech)
  })
}

form.addEventListener('submit', async event => {
  event.preventDefault()
  const content = input.value.trim()
  if (send.disabled || !content) return
  send.disabled = true
  status.textContent = 'Thinking…'
  audioUnavailable = false
  const turn = { role: 'user', content }
  const spoken = []
  let pending = ''
  try {
    const response = await fetch('/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([...history.slice(-12), turn]),
    })
    if (!response.ok) throw new Error(await response.text() || `Request failed (${response.status}).`)
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        const { action, error, device } = JSON.parse(line)
        if (error) throw new Error(error)
        status.textContent = ''
        await perform({
          expression(value) { head.dataset.expression = value },
          async move(yaw, pitch, nod) {
            rotate(yaw, pitch)
            await new Promise(resolve => setTimeout(resolve, 390))
            if (nod) {
              rotate(0, 0)
              await new Promise(resolve => setTimeout(resolve, 350))
            }
          },
          async speak(text) {
            spoken.push(text)
            reply.textContent = text
            if (!device) await speak(text)
          },
        }, action)
      }
    }
    history.push(turn, { role: 'assistant', content: spoken.join(' ') || '(gestured silently)' })
    if (history.length > 12) history.splice(0, history.length - 12)
    input.value = ''
    if (audioUnavailable) status.textContent = 'Speech playback is unavailable in this browser.'
  } catch (error) {
    status.textContent = error.message
  } finally {
    send.disabled = false
    input.focus()
  }
})
