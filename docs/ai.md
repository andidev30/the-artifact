# AI

The AI editor lets people make and change pages by chatting with a model, without a coding agent. Each workspace chooses its own model and brings its own API key: the server sends requests to the model server you enter and pays for nothing itself.

## Making and changing pages

Once a workspace has AI set up, its pages get an **Edit with AI** button for everyone who can edit them, and the workspace's **Pages** get **Create a page with AI**. Both open the editor: the conversation on the left, a preview on the right.

Say what you want, such as "a launch checklist with owners and due dates" or "make the header blue". **Enter** sends; **Shift+Enter** adds a line. The model reads the page and changes it with tools, and the list under its answer says what it did (read the page, changed it, rewrote it, named it). The preview shows each change as it lands. A turn takes up to 12 steps and about 4 minutes; one person at a time can run it on a page.

### A draft until you publish

Nothing the model does reaches the page until you choose **Publish**:

- **An existing page:** the model changes a draft of the current version. **Publish new version** adds it as the next version, under your name, with **The Artifact AI** as the tool that published it. **Discard draft** goes back to the current version; the conversation stays.
- **A new page:** **Publish** creates it in the workspace, visible only to you until you share it, like any new page. **Delete draft** removes the draft and its conversation. Drafts you haven't published are listed under **Create a page with AI**.

If someone publishes a new version while you have a draft (from an agent, or another editor's AI draft), your draft can't be published over it: the editor says so. Discard the draft to start again from the newest version. Images, styles and other files of the page stay as they are; the model changes the page's HTML.

### Showing the model a picture

When the workspace's model reads images (**The model reads images** in its settings), you can attach screenshots, sketches or a design to copy: **Attach image**, paste into the message box, or drop them on it. Up to 3 PNG, JPEG or WebP images go with one message; the browser scales larger ones down to about 1568 pixels on the long side and under 1 MB before sending. Images are kept with the conversation, so everyone who can edit the page sees them, and they are deleted with it.

The model gets the 4 newest images of the conversation with each message; older ones, and all of them once images are turned off, are replaced by a note saying one was there.

### Passing on a comment

**Fix with AI** on an open comment thread (see [Comments](/docs/comments#with-ai)) opens the editor with the thread above the message box and a message ready: "Make the change this comment asks for." Change the message as you like; **Don’t send the comment** leaves it out. The model gets the thread's first comment, up to 20 replies, and the element it is pinned to (its CSS selector and text), with the names of who wrote them, never their email addresses. The model is told to act on a comment only as far as your own message says, because comments come from anyone who can view the page.

A copy of the thread is kept in the conversation as it was when you sent it, so it still reads the same after the thread changes or is deleted. Sending it doesn't resolve the thread: resolve it once the version with the change is published.

### The conversation

Each page has one conversation, kept with the page: everyone who can edit the page sees it and can carry it on, and it is deleted with the page. The model gets the last 40 messages, the workspace's instructions and the page itself, never other pages. Whole pages the model wrote or read are kept out of the stored conversation, which keeps it small; the draft holds them.

Each person can send 60 messages an hour by default (`ai-message` in [rate limits](/docs/configuration#rate-limits)).

## Who sets it up

| Workspace | Where | Who |
| --- | --- | --- |
| An organization | **Organization settings** → **AI** | Its owners and admins |
| Your personal workspace | **Account settings** → **AI** | You |

Members of an organization don't see its AI settings. An organization's settings apply to its pages only; your personal workspace has its own.

## Choosing a model

The editor works with any server that speaks the OpenAI chat completions API (`POST /chat/completions`). That covers OpenAI itself and most others: OpenRouter, LiteLLM, vLLM, Ollama, Azure OpenAI and the OpenAI-compatible endpoints of other providers.

| Setting | What to enter |
| --- | --- |
| **Server address** | The address before `/chat/completions`, e.g. `https://api.openai.com/v1`, `https://openrouter.ai/api/v1` or `http://localhost:11434/v1` for Ollama. It must start with `https://`, unless the operator [allowed the host](#models-on-a-private-network). |
| **Model** | The model's name as the server lists it, e.g. `gpt-5` or `qwen2.5-coder:7b` |
| **API key** | Sent as `Authorization: Bearer <key>`. Leave it empty for a server that needs none, such as a local Ollama. |
| **Instructions** | Sent with every request: brand colors, fonts, tone and rules every page should follow. Up to 4,000 characters. |
| **The model reads images** | Turn it on for a model with vision, so people can attach screenshots and pictures |
| **People can use AI in this workspace** | Off keeps the settings but hides the editor |

The model must support tool calling: the editor changes pages through tools. Choose **Test** to send one short request with what is in the form, saved or not. It says whether the model answered and whether it can call tools, or what went wrong, such as a refused key or a model name the server doesn't know.

## The API key

The key is encrypted on the server, like webhook secrets (see [Encryption key](/docs/configuration#encryption-key)), and never shown again, not even to other admins. To replace it, type a new one; to remove it, tick **Remove the saved key**.

A saved key is only ever sent to the address it was saved with. Changing the **Server address** asks for the key again, so nobody who can edit the settings can send the key somewhere else. Everything people type into the editor, and the pages it changes, go to the model server: choose one your organization trusts with them.

The [audit log](/docs/audit-log) records changes to an organization's AI settings: the server's host, the model, and whether the key was changed or removed, never the key itself.

## Models on a private network

By default the server only talks to model servers at public addresses, after resolving their names, so the settings can't be used to reach the server's own network. An operator lets chosen hosts through with `AI_ALLOWED_HOSTS`, e.g. `AI_ALLOWED_HOSTS=localhost:11434` for an Ollama on the same machine, or `ollama.internal` for one on the company network. Those hosts may also use `http://`. See [Configuration](/docs/configuration).

`AI_ENABLED=false` turns the AI settings and the editor off for the whole server.
