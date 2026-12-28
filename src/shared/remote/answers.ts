import { stripControl, type QuestionAnswer, type RemoteQuestion } from './protocol'

/** One thing to do in the terminal: press keys (tmux names), or type text as it is. */
export type KeyStep = { keys: string[] } | { text: string }

/**
 * The key presses that answer a Claude Code question prompt (AskUserQuestion), as observed in Claude Code 2.1.358:
 *
 * - a digit picks that option. Where one option may be picked that moves on (or submits, when it is the only question);
 *   where many may be picked it ticks the box and stays.
 * - the option after the last is "Type something else": its digit, the text, then Enter.
 * - a many-pick question ends on its Next/Submit row: Enter after typed text lands there, else Down as often as there
 *   are rows (Down stops at the last row), then Enter.
 * - several questions end on a Submit page, where Enter submits.
 *
 * Throws when an answer doesn't fit its question.
 */
export function questionKeys(q: RemoteQuestion, answers: QuestionAnswer[]): KeyStep[] {
  if (answers.length !== q.questions.length || !answers.length) throw new Error('Answer every question.')
  const steps: KeyStep[] = []
  q.questions.forEach((one, i) => {
    const a = answers[i]
    const n = one.options.length
    const other = stripControl(a.other ?? '').replace(/\s+/g, ' ').trim().slice(0, 500) || undefined
    const picks = [...new Set(a.picks)].sort((x, y) => x - y)
    if (n < 1 || n > 8 || picks.some((p) => !Number.isInteger(p) || p < 0 || p >= n)) throw new Error('That is not one of the choices.')
    if (one.multi) {
      if (!picks.length && !other) throw new Error('Pick at least one choice.')
      if (picks.length) steps.push({ keys: picks.map((p) => String(p + 1)) })
      if (other) steps.push({ keys: [String(n + 1)] }, { text: other }, { keys: ['Enter'] })
      else steps.push({ keys: Array.from({ length: n + 1 }, () => 'Down') })
      steps.push({ keys: ['Enter'] })
    } else if (other) {
      steps.push({ keys: [String(n + 1)] }, { text: other }, { keys: ['Enter'] })
    } else {
      if (picks.length !== 1) throw new Error('Pick one choice.')
      steps.push({ keys: [String(picks[0] + 1)] })
    }
  })
  if (q.questions.length > 1) steps.push({ keys: ['Enter'] })
  return steps
}
