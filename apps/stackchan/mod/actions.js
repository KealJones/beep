export const expressions = ['neutral', 'happy', 'sleepy', 'doubtful', 'sad']
export const poses = {
  center: [0, 0], left: [22, 0], right: [-22, 0],
  up: [0, -12], down: [0, 12], nod: [0, 12],
}

export function validateAction(name, args) {
  if (!args || typeof args !== 'object') return null
  if (name === 'speak' && typeof args.text === 'string' && args.text.trim()) {
    return { name, text: args.text.trim().slice(0, 240) }
  }
  if (name === 'set_expression' && expressions.includes(args.expression)) {
    return { name, expression: args.expression }
  }
  if (name === 'move_head' && Object.keys(poses).includes(args.pose)) {
    return { name, pose: args.pose }
  }
  return null
}

export async function perform(body, action) {
  switch (action.name) {
    case 'speak': return body.speak(action.text)
    case 'set_expression': return body.expression(action.expression)
    case 'move_head': {
      const [yaw, pitch] = poses[action.pose]
      return body.move(yaw, pitch, action.pose === 'nod')
    }
  }
}
