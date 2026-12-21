// One line per task, both in the native tool result and in provider plan
// notifications. A newline in a task must not introduce another status.
export function todoText(items: { text: string; status: 'pending' | 'in_progress' | 'done' | 'blocked' }[]) {
  return items.map(({ text, status }) => `[${status}] ${text.replace(/[\r\n]+/g, ' ')}`).join('\n') || 'No tasks.'
}
