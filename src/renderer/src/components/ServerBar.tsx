import { useUi } from '../state/ui'

/** Above the server terminal: opens the dev server's first listening port in the session's Browser tab. */
export default function ServerBar({ ports, sessionId }: { ports: number[]; sessionId: string }): React.JSX.Element {
  const port = ports[0]
  const setActive = useUi((s) => s.setActiveTab)
  return (
    <div className="server-bar">
      <button className="btn" data-testid="server-open" disabled={port === undefined}
        title={port === undefined ? 'Not listening on a port yet' : 'Opens in this session\'s Browser tab'}
        onClick={() => {
          if (port === undefined) return
          void window.pitwall.browser(sessionId, { type: 'navigate', url: `http://localhost:${port}` })
          setActive(sessionId, 'browser')
        }}>
        {port === undefined ? 'Open localhost' : `Open localhost:${port}`}
      </button>
    </div>
  )
}
