import { useEffect, useId, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { type AiSettings, type AiSettingsInput, deleteAiSettings, FieldError, getAiSettings, saveAiSettings, testAiSettings, testAiVisionModel } from '../api'
import './SignInSecurity.css'
import './Webhooks.css'
import './AiSettings.css'

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

type Loadable = { kind: 'loading' } | { kind: 'ready'; settings: AiSettings | null } | { kind: 'error' }
type Note = { tone: 'ok' | 'bad'; text: string }
// How people's images reach the model: not at all, as they are, or described by another model
type Images = 'off' | 'model' | 'describe'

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
    visionModel: `${uid}-vision-model`,
    visionBaseUrl: `${uid}-vision-url`,
    visionApiKey: `${uid}-vision-key`,
    visionHint: `${uid}-vision-hint`,
  }
  const [baseUrl, setBaseUrl] = useState(settings?.baseUrl ?? '')
  const [model, setModel] = useState(settings?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [instructions, setInstructions] = useState(settings?.instructions ?? '')
  const [images, setImages] = useState<Images>(settings?.vision ? 'model' : settings?.visionModel ? 'describe' : 'off')
  const [visionModel, setVisionModel] = useState(settings?.visionModel ?? '')
  const [visionBaseUrl, setVisionBaseUrl] = useState(settings?.visionBaseUrl ?? '')
  const [visionApiKey, setVisionApiKey] = useState('')
  const [enabled, setEnabled] = useState(settings?.enabled ?? true)
  const [busy, setBusy] = useState<'save' | 'test' | 'test-vision' | 'delete' | null>(null)
  const [error, setError] = useState<{ text: string; field?: string } | null>(null)
  const [note, setNote] = useState<Note | null>(null)
  const [confirming, setConfirming] = useState(false)

  // The key goes only when typed or removed; otherwise the saved one stays
  const input = (): AiSettingsInput => ({
    baseUrl,
    model,
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : removeKey ? { apiKey: null } : {}),
    instructions,
    vision: images === 'model',
    enabled,
    ...(images === 'describe'
      ? {
          visionModel: visionModel.trim(),
          visionBaseUrl: visionBaseUrl.trim() || null,
          ...(visionApiKey.trim() ? { visionApiKey: visionApiKey.trim() } : !visionBaseUrl.trim() ? { visionApiKey: null } : {}),
        }
      : { visionModel: null }),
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

  async function testVision() {
    setBusy('test-vision')
    setError(null)
    setNote(null)
    try {
      const result = await testAiVisionModel(workspace, input())
      setNote(
        !result.ok
          ? { tone: 'bad', text: result.error }
          : result.sees
            ? { tone: 'ok', text: `It works. ${visionModel.trim()} read a test picture.` }
            : { tone: 'bad', text: `${visionModel.trim()} answered, but didn’t see the test picture. Choose a model that reads images.` },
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
      <fieldset className="webhook-events">
        <legend>Images people attach</legend>
        <label className="settings-check">
          <input type="radio" name={`${uid}-images`} checked={images === 'off'} onChange={() => setImages('off')} />
          <span>Off</span>
        </label>
        <label className="settings-check">
          <input type="radio" name={`${uid}-images`} checked={images === 'model'} onChange={() => setImages('model')} />
          <span>
            The model reads them <span className="webhook-hint">For a model with vision</span>
          </span>
        </label>
        <label className="settings-check">
          <input type="radio" name={`${uid}-images`} checked={images === 'describe'} onChange={() => setImages('describe')} />
          <span>
            Another model describes them <span className="webhook-hint">For a model without vision: an image model writes what it sees</span>
          </span>
        </label>
      </fieldset>
      {images === 'describe' && (
        <div className="ai-vision">
          <div className="field">
            <label htmlFor={ids.visionModel}>Image model</label>
            <input
              id={ids.visionModel}
              value={visionModel}
              onChange={(e) => setVisionModel(e.target.value)}
              placeholder="gpt-5-mini"
              required
              autoComplete="off"
              spellCheck={false}
              aria-describedby={describedBy('visionModel')}
              {...invalid('visionModel')}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.visionBaseUrl}>Image model server address</label>
            <input
              id={ids.visionBaseUrl}
              type="url"
              value={visionBaseUrl}
              onChange={(e) => setVisionBaseUrl(e.target.value)}
              placeholder="Same as above"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={describedBy('visionBaseUrl', ids.visionHint)}
              {...invalid('visionBaseUrl')}
            />
            <p id={ids.visionHint} className="field-hint">
              Leave empty to use the server and API key above.
            </p>
          </div>
          {visionBaseUrl.trim() && (
            <div className="field">
              <label htmlFor={ids.visionApiKey}>Image model API key</label>
              <input
                id={ids.visionApiKey}
                type="password"
                value={visionApiKey}
                onChange={(e) => setVisionApiKey(e.target.value)}
                placeholder={settings?.hasVisionKey ? 'Saved. Type a new key to replace it' : 'Leave empty if the server needs none'}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={describedBy('visionApiKey')}
                {...invalid('visionApiKey')}
              />
            </div>
          )}
          <div className="settings-buttons">
            <button
              type="button"
              className="button button-small button-quiet"
              disabled={busy !== null || !baseUrl.trim() || !model.trim() || !visionModel.trim()}
              onClick={testVision}
            >
              {busy === 'test-vision' ? 'Testing' : 'Test image model'}
            </button>
          </div>
        </div>
      )}
      <label className="settings-check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span>People can use AI in this workspace</span>
      </label>
      <p id={ids.status} className="field-hint" data-tone={error || note?.tone === 'bad' ? 'bad' : undefined} aria-live="polite">
        {error?.text ?? note?.text ?? ''}
      </p>
      <div className="settings-buttons">
        <button
          type="submit"
          className="button button-small"
          disabled={busy !== null || !baseUrl.trim() || !model.trim() || (images === 'describe' && !visionModel.trim())}
        >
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
