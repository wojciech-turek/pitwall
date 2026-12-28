import { isLoginTerm, type AccountsService } from './accounts-service'
import { isCodexAccountId, type CodexAccounts } from './codex-accounts'
import type { Store } from './store'
import type { AccountView, AgentKind } from '@shared/types'

type Claude = Pick<AccountsService, 'list' | 'onChange' | 'beginAdd' | 'finishAdd' | 'cancelAdd' | 'remove' | 'copyFromDefault' | 'endLogin' | 'setActive' | 'ensureLogin'>
type Codex = Pick<CodexAccounts, 'list' | 'onChange' | 'beginAdd' | 'finishAdd' | 'cancelAdd' | 'remove' | 'copyFromDefault' | 'endLogin' | 'setActive' | 'ensureLogin'>

/**
 * Both agents' accounts behind one interface: Claude's rows, then Codex's (each row says whose it is). Calls about
 * one account go to its agent by its id (Codex's start with `cdx_`); 'default' needs the agent named.
 */
export class AllAccounts {
  constructor(private deps: { claude: Claude; codex: Codex | null; store: Pick<Store, 'onChange'> }) {}

  async list(): Promise<AccountView[]> {
    const claude = (await this.deps.claude.list()).map((a): AccountView => ({ ...a, agent: 'claude' }))
    return [...claude, ...(this.deps.codex?.list() ?? [])]
  }

  /** Calls back with the whole list whenever either agent's accounts, their usage or the saved state change. */
  onChange(cb: (a: AccountView[]) => void): () => void {
    let gen = 0
    const push = (): void => {
      const mine = ++gen
      void this.list().then((l) => { if (mine === gen) cb(l) }, () => undefined)
    }
    const offs = [this.deps.claude.onChange(push), this.deps.store.onChange(push), this.deps.codex?.onChange(push) ?? (() => {})]
    return () => { gen = -1; for (const off of offs) off() }
  }

  private codex(): Codex {
    if (!this.deps.codex) throw new Error("Codex accounts aren't available here.")
    return this.deps.codex
  }

  private by(id: string): Claude | Codex {
    return isCodexAccountId(id) ? this.codex() : this.deps.claude
  }

  async beginAdd(agent: AgentKind = 'claude'): Promise<{ addId: string; dir: string }> {
    return agent === 'codex' ? this.codex().beginAdd() : this.deps.claude.beginAdd()
  }

  async finishAdd(addId: string): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
    return this.by(addId).finishAdd(addId)
  }

  async cancelAdd(addId: string): Promise<void> {
    return this.by(addId).cancelAdd(addId)
  }

  async remove(id: string): Promise<void> {
    return this.by(id).remove(id)
  }

  async copyFromDefault(id: string): Promise<void> {
    return this.by(id).copyFromDefault(id)
  }

  async endLogin(id: string): Promise<void> {
    return this.by(id).endLogin(id)
  }

  /** The sign-in terminal `login-<account id>`. */
  async ensureLogin(termId: string): Promise<void> {
    const id = isLoginTerm(termId) ? termId.slice('login-'.length) : ''
    return this.by(id).ensureLogin(termId)
  }

  async setActive(id: string, agent: AgentKind = 'claude'): Promise<void> {
    return agent === 'codex' || isCodexAccountId(id) ? this.codex().setActive(id) : this.deps.claude.setActive(id)
  }
}
