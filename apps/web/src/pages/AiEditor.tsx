import { type ClipboardEvent, type DragEvent, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import {
  type AiChatItem,
  type AiQuotedComment,
  type AiSession,
  aiAttachmentUrl,
  deleteAiSession,
  discardAiDraft,
  FRAME_SANDBOX,
  getAiComment,
  getAiSession,
  publishAiDraft,
  sendAiMessage,
} from '../api'
import { scaleImage } from '../imageScale'
import { useMe } from '../useMe'
import { LoadError, Loading } from './Status'
import { NotFound } from './NotFound'
import '../pages/Viewer.css'
import './AiEditor.css'

const TOOL_LABEL: Record<string, string> = {
  read_page: 'Read the page',
  edit_page: 'Changed the page',
  write_page: 'Wrote the page',
  set_title: 'Named the page',
  describe_images: 'Read the images',
}

type Step = { name: string; status: 'started' | 'done' | 'failed'; detail?: string }
// The answer arriving while the model works
type Live = { text: string; steps: Step[]; error: string | null }

type State = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error' } | { kind: 'ready'; session: AiSession; messages: AiChatItem[] }

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

// As many as the server takes with one message
const MAX_IMAGES = 3
const imageFiles = (list: FileList | null | undefined) => [...(list ?? [])].filter((f) => f.type.startsWith('image/'))

// The AI editor at /ai/:id: the conversation on one side, the draft on the other, and Publish
export function AiEditor() {
  const me = useMe()
  const { id = '' } = useParams()
  const [state, setState] = useState<State>({ kind: 'loading' })

  useEffect(() => {
    if (me.kind !== 'ready') return
    let active = true
    getAiSession(id)
      .then((data) => active && setState(data ? { kind: 'ready', ...data } : { kind: 'missing' }))
      .catch(() => active && setState({ kind: 'error' }))
    return () => {
      active = false
    }
  }, [id, me.kind])

  if (me.kind === 'error' || state.kind === 'error') return <LoadError />
  if (state.kind === 'missing') return <NotFound />
  if (me.kind !== 'ready' || state.kind !== 'ready') return <Loading />
  return <Editor me={me.me.id} initial={state.session} initialMessages={state.messages} />
}

function Editor({ me, initial, initialMessages }: { me: string; initial: AiSession; initialMessages: AiChatItem[] }) {
  const navigate = useNavigate()
  const [session, setSession] = useState(initial)
  const [messages, setMessages] = useState(initialMessages)
  const [text, setText] = useState('')
  // Images to send with the next message, as data: URLs
  const [images, setImages] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  // A comment thread of the page to pass on with the next message (?comment=<id>, from the comments panel)
  const [params, setParams] = useSearchParams()
  const commentId = params.get('comment')
  const [comment, setComment] = useState<AiQuotedComment | null>(null)
  const [live, setLive] = useState<Live | null>(null)
  const [revision, setRevision] = useState(initial.draft.revision)
  const [problem, setProblem] = useState<string | null>(null)
  const [announce, setAnnounce] = useState('')
  const [busy, setBusy] = useState<'publish' | 'discard' | null>(null)
  const [confirming, setConfirming] = useState(false)
  const list = useRef<HTMLOListElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const abort = useRef<AbortController | null>(null)
  const working = live !== null

  const title = session.draft.title ?? session.page?.title ?? 'New page'
  const back = session.page ? `/a/${session.page.slug}` : '/app'

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll as the conversation grows
  useEffect(() => {
    list.current?.lastElementChild?.scrollIntoView({ block: 'end' })
  }, [messages.length, live?.text, live?.steps.length])

  useEffect(() => () => abort.current?.abort(), [])

  useEffect(() => {
    if (!commentId) return
    let active = true
    getAiComment(session.id, commentId)
      .then((found) => {
        if (!active) return
        if (!found) {
          setProblem('That comment isn’t on this page any more.')
          setParams({}, { replace: true })
          return
        }
        setComment(found)
        setText((t) => t || 'Make the change this comment asks for.')
        input.current?.focus()
      })
      .catch(() => active && setProblem('The comment could not be loaded. Try again.'))
    return () => {
      active = false
    }
  }, [commentId, session.id, setParams])

  function dropComment() {
    setComment(null)
    setParams({}, { replace: true })
    setAnnounce('The comment won’t be sent.')
    input.current?.focus()
  }

  async function refresh() {
    const data = await getAiSession(session.id).catch(() => null)
    if (!data) return
    setSession(data.session)
    setMessages(data.messages)
    setRevision(data.session.draft.revision)
  }

  async function attach(files: File[]) {
    if (!files.length) return
    setProblem(null)
    const room = MAX_IMAGES - images.length
    if (files.length > room) setProblem(`Attach at most ${MAX_IMAGES} images to one message.`)
    const added: string[] = []
    for (const file of files.slice(0, Math.max(0, room))) {
      try {
        added.push(await scaleImage(file))
      } catch {
        setProblem(`${file.name || 'An image'} couldn’t be read. Attach a PNG, JPEG or WebP image.`)
      }
    }
    if (added.length) {
      setImages((current) => [...current, ...added].slice(0, MAX_IMAGES))
      setAnnounce(added.length === 1 ? 'Image attached.' : `${added.length} images attached.`)
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!session.vision) return
    const files = imageFiles(e.clipboardData.files)
    if (!files.length) return
    e.preventDefault()
    void attach(files)
  }

  function onDrop(e: DragEvent<HTMLFormElement>) {
    setDragging(false)
    if (!session.vision) return
    const files = imageFiles(e.dataTransfer.files)
    if (!files.length) return
    e.preventDefault()
    void attach(files)
  }

  function removeImage(index: number) {
    setImages((current) => current.filter((_, i) => i !== index))
    setAnnounce('Image removed.')
    input.current?.focus()
  }

  async function onSend(e?: FormEvent) {
    e?.preventDefault()
    const message = text.trim()
    if (!message || working) return
    const sending = images
    const quoting = comment
    setProblem(null)
    setText('')
    setImages([])
    setComment(null)
    if (quoting) setParams({}, { replace: true })
    setMessages((m) => [
      ...m,
      {
        id: `pending-${Date.now()}`,
        role: 'user',
        text: message,
        author: null,
        authorId: me,
        images: sending,
        comment: quoting && { id: quoting.id, author: quoting.author, body: quoting.body },
        tools: [],
        at: new Date().toISOString(),
      },
    ])
    setLive({ text: '', steps: [], error: null })
    setAnnounce('The AI is working.')
    const controller = new AbortController()
    abort.current = controller
    try {
      await sendAiMessage(
        session.id,
        { text: message, images: sending, comment: quoting?.id ?? null },
        (ev) => {
          if (ev.event === 'text') setLive((l) => l && { ...l, text: l.text + ev.data.delta })
          else if (ev.event === 'tool')
            setLive((l) => {
              if (!l) return l
              if (ev.data.status === 'started') return { ...l, steps: [...l.steps, ev.data] }
              const steps = [...l.steps]
              const i = steps.map((s) => s.name).lastIndexOf(ev.data.name)
              if (i !== -1) steps[i] = { ...steps[i], status: ev.data.status }
              return { ...l, steps }
            })
          else if (ev.event === 'draft') setRevision(ev.data.revision)
          else if (ev.event === 'title') setSession((s) => ({ ...s, draft: { ...s.draft, title: ev.data.title } }))
          else if (ev.event === 'error') setLive((l) => l && { ...l, error: ev.data.error })
        },
        controller.signal,
      )
      setAnnounce('The AI is done. The preview shows the draft.')
    } catch (err) {
      if (controller.signal.aborted) return
      setProblem(errorText(err, 'The message could not be sent. Try again.'))
      setText(message)
      setImages(sending)
      setComment(quoting)
    }
    abort.current = null
    setLive(null)
    await refresh()
    input.current?.focus()
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift+Enter makes a new line, as in chat apps
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void onSend()
    }
  }

  async function publish() {
    setBusy('publish')
    setProblem(null)
    try {
      const page = await publishAiDraft(session.id)
      navigate(`/a/${page.slug}`)
    } catch (err) {
      setProblem(errorText(err, 'The draft could not be published. Try again.'))
      setBusy(null)
      await refresh()
    }
  }

  async function discard() {
    setBusy('discard')
    setProblem(null)
    setConfirming(false)
    try {
      if (session.page) {
        const data = await discardAiDraft(session.id)
        setSession(data.session)
        setMessages(data.messages)
        setRevision(data.session.draft.revision)
        setAnnounce(`The draft is back to version ${data.session.page?.currentVersion}.`)
      } else {
        await deleteAiSession(session.id)
        navigate('/app')
        return
      }
    } catch (err) {
      setProblem(errorText(err, 'The draft could not be discarded. Try again.'))
    }
    setBusy(null)
  }

  const canPublish = !working && busy === null && !session.draft.empty && (session.draft.changed || !session.page) && !session.stale
  const discardLabel = session.page ? 'Discard draft' : 'Delete draft'

  return (
    <div className="artifact-view ai-editor">
      <header className="viewer-bar">
        <Link className="viewer-mark" to="/app" aria-label="The Artifact">
          <span className="wordmark-mark" aria-hidden="true" />
        </Link>
        <div className="viewer-title">
          <h1>{title}</h1>
          <p>
            {session.page
              ? session.draft.changed
                ? `Draft based on version ${session.baseVersion}. Not published yet.`
                : `Version ${session.page.currentVersion}. No changes yet.`
              : 'New page. Not published yet.'}
          </p>
        </div>
        <div className="viewer-actions">
          <Link className="viewer-history ai-link" to={back}>
            {session.page ? 'Back to page' : 'Back to pages'}
          </Link>
          {confirming ? (
            <>
              <button type="button" className="viewer-history ai-danger" disabled={busy !== null || working} onClick={discard}>
                {discardLabel}
              </button>
              <button type="button" className="viewer-history" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            (session.draft.changed || !session.page) && (
              <button type="button" className="viewer-history" disabled={busy !== null || working} onClick={() => setConfirming(true)}>
                {discardLabel}
              </button>
            )
          )}
          <button type="button" className="viewer-copy" disabled={!canPublish} onClick={publish}>
            {busy === 'publish' ? 'Publishing' : session.page ? 'Publish new version' : 'Publish'}
          </button>
        </div>
        <span className="visually-hidden" role="status">
          {announce}
        </span>
      </header>
      {session.stale && session.page && (
        <p className="viewer-error" role="alert">
          Someone published version {session.page.currentVersion} after this draft started, so it can’t be published. Discard the draft to start again from the
          newest version.
        </p>
      )}
      {problem && (
        <p className="viewer-error" role="alert">
          {problem}
        </p>
      )}
      <main id="main" className="viewer-body ai-body">
        <section className="ai-chat" aria-labelledby="ai-chat-title">
          <h2 id="ai-chat-title" className="visually-hidden">
            Conversation
          </h2>
          {!session.available && (
            <p className="ai-note">AI is turned off for this workspace. An admin can turn it on in its settings. You can still publish or discard the draft.</p>
          )}
          <ol ref={list} className="ai-messages" aria-label="Messages">
            {messages.length === 0 && !live && (
              <li className="ai-empty">
                {session.page
                  ? 'Say what to change, such as “make the header blue” or “add a chart of the totals”.'
                  : 'Describe the page you want, such as “a launch checklist with owners and due dates”.'}
              </li>
            )}
            {messages.map((m) => (
              <li key={m.id} className="ai-message" data-role={m.role}>
                <span className="ai-who">{m.role === 'user' ? (m.authorId === me ? 'You' : (m.author ?? 'Someone')) : 'AI'}</span>
                {m.tools.length > 0 && (
                  <ul className="ai-steps" aria-label="What the AI did">
                    {m.tools.map((t, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: steps never move
                      <li key={i}>{t.detail ? `${TOOL_LABEL[t.name] ?? t.name}: ${t.detail}` : (TOOL_LABEL[t.name] ?? t.name)}</li>
                    ))}
                  </ul>
                )}
                {m.comment && (
                  <blockquote className="ai-comment">
                    <span className="ai-comment-label">Comment by {m.comment.author ?? 'someone'}</span>
                    <span className="ai-comment-body">{m.comment.body}</span>
                  </blockquote>
                )}
                {m.text && <p className="ai-text">{m.text}</p>}
                {m.images.length > 0 && (
                  <ul className="ai-images" aria-label="Attached images">
                    {m.images.map((image, i) => (
                      <li key={image}>
                        <img src={aiAttachmentUrl(session.id, image)} alt={`Attachment ${i + 1}`} />
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
            {live && (
              <li className="ai-message" data-role="assistant" aria-busy="true">
                <span className="ai-who">AI</span>
                {live.steps.length > 0 && (
                  <ul className="ai-steps" aria-label="What the AI did">
                    {live.steps.map((s, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: steps never move
                      <li key={i} data-status={s.status}>
                        {s.detail ? `${TOOL_LABEL[s.name] ?? s.name}: ${s.detail}` : (TOOL_LABEL[s.name] ?? s.name)}
                        {s.status === 'failed' ? ' (failed, trying again)' : ''}
                      </li>
                    ))}
                  </ul>
                )}
                {live.text ? <p className="ai-text">{live.text}</p> : !live.error && <p className="ai-thinking">Working</p>}
                {live.error && (
                  <p className="ai-text" data-tone="bad">
                    {live.error}
                  </p>
                )}
              </li>
            )}
          </ol>
          <form
            className="ai-composer"
            data-dragging={dragging || undefined}
            onSubmit={onSend}
            onDragOver={(e) => {
              if (!session.vision || !e.dataTransfer.types.includes('Files')) return
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {comment && (
              <div className="ai-comment ai-comment-pending">
                <span className="ai-comment-label">
                  Sending a comment by {comment.author ?? 'someone'}
                  {comment.replies.length > 0 && ` with ${comment.replies.length} ${comment.replies.length === 1 ? 'reply' : 'replies'}`}
                  {comment.anchor?.snippet ? `, about “${comment.anchor.snippet}”` : ''}
                </span>
                <span className="ai-comment-body">{comment.body}</span>
                <button type="button" className="ai-comment-drop" onClick={dropComment}>
                  Don’t send the comment
                </button>
              </div>
            )}
            {images.length > 0 && (
              <ul className="ai-images ai-attached" aria-label="Images to send">
                {images.map((image, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the same picture may be attached twice
                  <li key={i}>
                    <img src={image} alt={`Attachment ${i + 1}, not sent yet`} />
                    <button type="button" className="ai-remove" aria-label={`Remove image ${i + 1}`} onClick={() => removeImage(i)}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label htmlFor="ai-input" className="visually-hidden">
              Message to the AI
            </label>
            <textarea
              id="ai-input"
              ref={input}
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={session.page ? 'What should change?' : 'Describe the page'}
              disabled={!session.available}
              aria-describedby="ai-input-hint"
            />
            <div className="ai-composer-row">
              <p id="ai-input-hint" className="ai-hint">
                Enter sends, Shift+Enter adds a line.{session.vision ? ' Paste or drop images to show the AI.' : ''}
              </p>
              {session.vision && (
                <>
                  <input
                    ref={picker}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    hidden
                    onChange={(e) => {
                      void attach(imageFiles(e.target.files))
                      e.target.value = ''
                    }}
                  />
                  <button
                    type="button"
                    className="button button-small button-quiet"
                    disabled={working || images.length >= MAX_IMAGES || !session.available}
                    onClick={() => picker.current?.click()}
                  >
                    Attach image
                  </button>
                </>
              )}
              <button type="submit" className="button button-small" disabled={working || !text.trim() || !session.available}>
                {working ? 'Working' : 'Send'}
              </button>
            </div>
          </form>
        </section>
        <div className="ai-preview">
          {session.draft.empty ? (
            <p className="ai-preview-empty">The preview shows here once the AI writes the page.</p>
          ) : (
            <iframe key={revision} className="viewer-frame" title={`Preview of ${title}`} sandbox={FRAME_SANDBOX} src={`${session.previewUrl}?r=${revision}`} />
          )}
        </div>
      </main>
    </div>
  )
}
