import { describe, expect, it } from 'vitest'
import { questionKeys } from '@shared/remote/answers'
import type { RemoteQuestion } from '@shared/remote/protocol'
import { lineMessages } from '../../src/main/remote/transcript'

const opts = (...labels: string[]): { label: string }[] => labels.map((label) => ({ label }))
const one = (multi: boolean, ...labels: string[]): RemoteQuestion => ({ id: 't', questions: [{ question: 'Q?', multi, options: opts(...labels) }] })

// Each plan below was pressed by hand in Claude Code 2.1.358 and answered the prompt as expected.
describe('the keys that answer a question prompt', () => {
  it('one question, one choice: its digit, which also submits', () => {
    expect(questionKeys(one(false, 'Cat', 'Dog'), [{ picks: [1] }])).toEqual([{ keys: ['2'] }])
  })

  it('typed text goes into the row after the last choice', () => {
    expect(questionKeys(one(false, 'Cat', 'Dog'), [{ picks: [], other: ' a small\n parrot ' }])).toEqual([{ keys: ['3'] }, { text: 'a small parrot' }, { keys: ['Enter'] }])
  })

  it('many choices: tick each, walk down to Submit, Enter', () => {
    expect(questionKeys(one(true, 'Ham', 'Olives', 'Corn'), [{ picks: [2, 0, 0] }])).toEqual([{ keys: ['1', '3'] }, { keys: ['Down', 'Down', 'Down', 'Down'] }, { keys: ['Enter'] }])
    expect(questionKeys(one(true, 'Ham', 'Olives', 'Corn'), [{ picks: [1], other: 'extra cheese' }]))
      .toEqual([{ keys: ['2'] }, { keys: ['4'] }, { text: 'extra cheese' }, { keys: ['Enter'] }, { keys: ['Enter'] }])
  })

  it('several questions end on the Submit page', () => {
    const q: RemoteQuestion = { id: 't', questions: [{ question: 'Pet?', options: opts('Cat', 'Dog') }, { question: 'Top?', multi: true, options: opts('Ham', 'Olives', 'Corn') }] }
    expect(questionKeys(q, [{ picks: [], other: 'an owl' }, { picks: [0, 2] }])).toEqual([
      { keys: ['3'] }, { text: 'an owl' }, { keys: ['Enter'] },
      { keys: ['1', '3'] }, { keys: ['Down', 'Down', 'Down', 'Down'] }, { keys: ['Enter'] },
      { keys: ['Enter'] }
    ])
  })

  it('refuses an answer that does not fit', () => {
    expect(() => questionKeys(one(false, 'Cat', 'Dog'), [])).toThrow('Answer every question.')
    expect(() => questionKeys(one(false, 'Cat', 'Dog'), [{ picks: [2] }])).toThrow('not one of the choices')
    expect(() => questionKeys(one(false, 'Cat', 'Dog'), [{ picks: [0, 1] }])).toThrow('Pick one choice.')
    expect(() => questionKeys(one(true, 'Cat', 'Dog'), [{ picks: [] }])).toThrow('Pick at least one choice.')
  })
})

describe('a question in the transcript', () => {
  it('comes with its choices', () => {
    const line = JSON.stringify({
      type: 'assistant', timestamp: '2026-12-28T10:00:00.000Z',
      message: { content: [{ type: 'tool_use', id: 'toolu_9', name: 'AskUserQuestion', input: { questions: [{ question: 'Which pet?', header: 'Pet', multiSelect: false, options: [{ label: 'Cat', description: 'Purrs' }, { label: 'Dog' }] }] } }] }
    })
    expect(lineMessages(line)).toEqual([{
      role: 'tool', at: Date.parse('2026-12-28T10:00:00.000Z'), text: 'Asked: Which pet?',
      question: { id: 'toolu_9', questions: [{ question: 'Which pet?', header: 'Pet', options: [{ label: 'Cat', description: 'Purrs' }, { label: 'Dog' }] }] }
    }])
  })

  it('is a plain line when its choices are missing', () => {
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_9', name: 'AskUserQuestion', input: { questions: [{ question: 'Which pet?' }] } }] } })
    expect(lineMessages(line)).toEqual([{ role: 'tool', at: 0, text: 'Asked: Which pet?' }])
  })
})
