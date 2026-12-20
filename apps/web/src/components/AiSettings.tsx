import { useEffect, useId, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { type AiSettings, type AiSettingsInput, deleteAiSettings, FieldError, getAiSettings, saveAiSettings, testAiSettings } from '../api'
import './SignInSecurity.css'
import './Webhooks.css'
import './AiSettings.css'

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

type Loadable = { kind: 'loading' } | { kind: 'ready'; settings: AiSettings | null } | { kind: 'error' }
type Note = { tone: 'ok' | 'bad'; text: string }

// The model the AI editor uses in one workspace: 'personal' in account settings, an organization id
// in its settings (owners and admins). Any server with an OpenAI-compatible chat completions API.
export function AiSettingsSection({ workspace, name }: { workspace: string; name: string }) {
  const [state, setState] = useState<Loadable>({ kind: 'loading' })

  useEffect(() => {
    let active = true
    getAiSettings(workspace)
      .then((settings) => active && setState({ kind: 'ready', settings }))
      .catch(() => active && setState({ kind: 'error' }))
    return () => {
      active = false
    }
  }, [workspace])

  return (
    <section id="ai" className="settings-card" aria-labelledby="ai-title">
      <header className="settings-card-head">
        <h2 id="ai-title">AI</h2>
        <p>
          Choose the model people in {name} use to make and change pages with AI. Requests go from this server to the model server you enter, with your API key.{' '}
          <Link className="text-link" to="/docs/ai">
            How AI works
          </Link>
        </p>
      </header>
      {state.kind === 'loading' && (
        <p className="settings-muted" role="status">
          Loading AI settings
        </p>
      )}
      {state.kind === 'error' && (
        <p className="auth-notice" role="alert">
          The AI settings could not be loaded. Reload to try again.
        </p>
      )}
      {state.kind === 'ready' && (
        <AiForm
          key={state.settings?.updatedAt ?? 'new'}
          workspace={workspace}
          settings={state.settings}
          onChange={(settings) => setState({ kind: 'ready', settings })}
        />
      )}
    </section>
  )
}

function AiForm({ workspace, settings, onChange }: { workspace: string; settings: AiSettings | null; onChange: (s: AiSettings | null) => void }) {
  const uid = useId()
  const ids = {
    baseUrl: `${uid}-url`,
    model: `${uid}-model`,
    apiKey: `${uid}-key`,
    keyHint: `${uid}-key-hint`,
    instructions: `${uid}-instructions`,
    instructionsHint: `${uid}-instructions-hint`,
    status: `${uid}-status`,
  }
  const [baseUrl, setBaseUrl] = useState(settings?.baseUrl ?? '')
  const [model, setModel] = useState(settings?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [instructions, setInstructions] = useState(settings?.instructions ?? '')
  const [vision, setVision] = useState(settings?.vision ?? false)
  const [enabled, setEnabled] = useState(settings?.enabled ?? true)
  const [busy, setBusy] = useState<'save' | 'test' | 'delete' | null>(null)
  const [error, setError] = useState<{ text: string; field?: string } | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [confirming, setConfirming] = useState(false)

  // The key goes only when typed or removed; otherwise the saved one stays
  const input = (): AiSettingsInput => ({
    baseUrl,
    model,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : removeKey ? { apiKey: null } : {}),
    instructions,
    vision,
    enabled,
  })

  function failed(err: unknown, fallback: string) {
    const field = err instanceof FieldError ? err.field : undefined
    setError({ text: errorText(err, fallback), field })
    const target = field && ids[field as keyof typeof ids]
    if (target) document.getElementById(target)?.focus()
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setBusy('save')
    setError(null)
    setNote(null)
    try {
      onChange(await saveAiSettings(workspace, input()))
    } catch (err) {
      failed(err, 'The AI settings could not be saved. Try again.')
      setBusy(null)
    }
  }

  async function test() {
    setBusy('test')
    setError(null)
    setNote(null)
    try {
      const result = await testAiSettings(workspace, input())
      setNote(
        !result.ok
          ? { tone: 'bad', text: result.error }
          : result.tools
            ? { tone: 'ok', text: `It works. ${model} answered and can change pages.` }
            : { tone: 'bad', text: `${model} answered, but it doesn’t call tools, so it can’t change pages. Choose a model that supports tool calling.` },
      )
    } catch (err) {
      failed(err, 'The test could not be run. Try again.')
    }
    setBusy(null)
  }

  async function remove() {
    setBusy('delete')
    setError(null)
    try {
      await deleteAiSettings(workspace)
      onChange(null)
    } catch (err) {
      failed(err, 'The AI settings could not be removed. Try again.')
      setBusy(null)
    }
  }

  const invalid = (field: string) => (error?.field === field ? { 'aria-invalid': true as const } : {})
  const describedBy = (field: string, hint?: string) => [hint, error?.field === field ? ids.status : null].filter(Boolean).join(' ') || undefined

  return (
    <form className="webhook-form ai-form" onSubmit={onSubmit}>
      <div className="field">
        <label htmlFor={ids.baseUrl}>Server address</label>
        <input
          id={ids.baseUrl}
          type="url"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="https://api.openai.com/v1"
          required
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy('baseUrl')}
          {...invalid('baseUrl')}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.model}>Model</label>
        <input
          id={ids.model}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="gpt-5"
          required
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy('model')}
          {...invalid('model')}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.apiKey}>API key</label>
        <input
          id={ids.apiKey}
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={settings?.hasKey ? 'Saved. Type a new key to replace it' : 'Leave empty if the server needs none'}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy('apiKey', ids.keyHint)}
          {...invalid('apiKey')}
        />
        <p id={ids.keyHint} className="field-hint">
          Kept encrypted on this server and never shown again. When you change the address, enter the key again.
        </p>
        {settings?.hasKey && (
          <label className="settings-check">
            <input type="checkbox" checked={removeKey} disabled={Boolean(apiKey.trim())} onChange={(e) => setRemoveKey(e.target.checked)} />
            <span>Remove the saved key</span>
          </label>
        )}
      </div>
      <div className="field">
        <label htmlFor={ids.instructions}>Instructions</label>
        <textarea
          id={ids.instructions}
          className="ai-textarea"
          rows={4}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="Our brand colors are #0b3d91 and #f2c14e. Use Inter for text. Keep the tone friendly and short."
          aria-describedby={describedBy('instructions', ids.instructionsHint)}
          {...invalid('instructions')}
        />
        <p id={ids.instructionsHint} className="field-hint">
          Sent with every request: colors, fonts, tone and rules every page should follow.
        </p>
      </div>
      <label className="settings-check">
        <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
        <span>The model reads images, so people can attach screenshots and pictures</span>
      </label>
      <label className="settings-check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span>People can use AI in this workspace</span>
      </label>
      <p id={ids.status} className="field-hint" data-tone={error || note?.tone === 'bad' ? 'bad' : undefined} aria-live="polite">
        {error?.text ?? note?.text ?? ''}
      </p>
      <div className="settings-buttons">
        <button type="submit" className="button button-small" disabled={busy !== null || !baseUrl.trim() || !model.trim()}>
          {busy === 'save' ? 'Saving' : 'Save'}
        </button>
        <button type="button" className="button button-small button-quiet" disabled={busy !== null || !baseUrl.trim() || !model.trim()} onClick={test}>
          {busy === 'test' ? 'Testing' : 'Test'}
        </button>
        {settings &&
          (confirming ? (
            <>
              <button type="button" className="button button-small button-danger" disabled={busy !== null} onClick={remove}>
                Remove AI settings
              </button>
              <button type="button" className="auth-reset" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="auth-reset" onClick={() => setConfirming(true)}>
              Remove AI settings
            </button>
          ))}
      </div>
    </form>
  )
}
