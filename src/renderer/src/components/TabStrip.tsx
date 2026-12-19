import { useUi, type MainTab } from '../state/ui'
import { requestFocus } from '../terminal/termCache'
import { baseName } from '@shared/base-name'
import { useSnapStore } from '../state/snapshot'

export default function TabStrip({ sessionId, tabs, active, serverRunning = false }: {
  sessionId: string; tabs: MainTab[]; active: string; serverRunning?: boolean
}): React.JSX.Element {
  const setActive = useUi((s) => s.setActiveTab)
  const closeTab = useUi((s) => s.closeTab)
  const dirty = useUi((s) => s.dirty)
  const openDialog = useUi((s) => s.openDialog)
  // The agent's terminal is named for the agent the session runs.
  const agentTab = useSnapStore((s) => (s.snap?.sessions.find((x) => x.id === sessionId)?.agent === 'codex' ? 'Codex' : 'Claude'))
  return (
    <div className="tabstrip" role="tablist">
      {tabs.map((t) => {
        const isTerm = t.id === 'claude' || t.id === 'shell' || t.id === 'server'
        const label = t.id === 'claude' ? agentTab : t.id === 'shell' ? 'Shell' : t.id === 'server' ? 'Server' : `${'kind' in t && t.kind === 'diff' ? 'Diff · ' : ''}${baseName((t as { path: string }).path)}`
        return (
          <div key={t.id} role="tab" aria-selected={t.id === active} data-testid={`tab-${isTerm ? t.id : t.id}`}
            className={`tab${t.id === active ? ' active' : ''}`}
            onClick={() => { if (isTerm) requestFocus(sessionId, t.id as 'claude' | 'shell' | 'server'); setActive(sessionId, t.id) }}>
            <span className="tab-label">{label}</span>
            {t.id === 'server' && serverRunning && <span className="server-dot" data-testid="server-dot" aria-label="Running" />}
            {dirty[`${sessionId}:${t.id}`] && <span className="tab-dirty" aria-label="Unsaved changes" />}
            {!isTerm && (
              <button className="tab-close" aria-label={`Close ${label}`}
                onClick={(e) => {
                  e.stopPropagation()
                  if (dirty[`${sessionId}:${t.id}`]) openDialog({ type: 'discard-file', sessionId, tabId: t.id, name: label })
                  else closeTab(sessionId, t.id)
                }}>✕</button>
            )}
          </div>
        )
      })}
    </div>
  )
}
