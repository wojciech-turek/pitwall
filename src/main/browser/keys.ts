/** A key as the DevTools protocol wants it (Input.dispatchKeyEvent). */
export interface KeySpec { key: string; code: string; keyCode: number; text?: string }

const NAMED: Record<string, KeySpec> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
}

const MODIFIERS: Record<string, number> = {
  alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8
}

/** The editing commands Chromium runs for a chord on macOS (a synthetic key event alone doesn't trigger them). */
const MAC_COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' }

export interface Chord { spec: KeySpec; modifiers: number; commands?: string[] }

/**
 * "Enter", "a", "Control+A", "Meta+Shift+Z", "ControlOrMeta+A" as a key and a modifier mask, or an error text.
 * `mac` picks Meta for ControlOrMeta and adds the editing command for ⌘A/C/V/X/Z.
 */
export function parseChord(input: string, mac: boolean): Chord | string {
  const parts = input === '+' ? ['+'] : input.split('+').map((p) => (p === '' ? '+' : p))
  const last = parts.pop()
  if (last === undefined || last === '') return `"${input}" is not a key.`
  let modifiers = 0
  for (const p of parts) {
    const name = p.trim().toLowerCase()
    const bit = name === 'controlormeta' || name === 'cmdorctrl' ? (mac ? 4 : 2) : MODIFIERS[name]
    if (bit === undefined) return `"${p}" is not a modifier (Alt, Control, Meta, Shift).`
    modifiers |= bit
  }
  const lower = last.toLowerCase()
  let spec: KeySpec | undefined = NAMED[lower]
  if (!spec && /^f([1-9]|1[0-2])$/.test(lower)) {
    const n = Number(lower.slice(1))
    spec = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n }
  }
  if (!spec && [...last].length === 1) {
    const ch = modifiers & 8 ? last.toUpperCase() : last
    const upper = last.toUpperCase()
    const code = /^[a-z]$/i.test(last) ? `Key${upper}` : /^\d$/.test(last) ? `Digit${last}` : ''
    const keyCode = /^[a-z0-9]$/i.test(last) ? upper.charCodeAt(0) : last.charCodeAt(0)
    // With Control/Meta/Alt held the key types nothing.
    spec = { key: ch, code, keyCode, ...(modifiers & 7 ? {} : { text: ch }) }
  }
  if (!spec) return `"${last}" is not a key. Use names like Enter, Tab, Escape, ArrowDown, F5, or a single character.`
  const command = mac && modifiers === 4 ? MAC_COMMANDS[lower] : mac && modifiers === 12 && lower === 'z' ? 'redo' : undefined
  return { spec, modifiers, ...(command ? { commands: [command] } : {}) }
}
