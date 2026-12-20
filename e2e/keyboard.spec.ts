import { expect, test, type Locator, type Page } from '@playwright/test'
import { createHostedOrganization, forgetSignInLinks, grantInstanceAdmin } from '../apps/api/test/e2e-db.ts'
import { fromApp, connectAgent, focusLost, latestMail, licensedSso, mockAuditLog, mockRetention, publishViaMcp, signUpPersonal, uniqueEmail } from './helpers'

// Every flow here is driven with the keyboard alone: no clicks, no fill()

async function tabTo(page: Page, target: Locator, { max = 60, back = false } = {}) {
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) return
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab')
  }
  await expect(target, 'reachable with Tab').toBeFocused()
}

// Moves through an open menu with the arrow keys until `target` has focus; the items vary with what the person may do
async function arrowTo(page: Page, target: Locator, { key = 'ArrowDown', max = 12 } = {}) {
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) return
    await page.keyboard.press(key)
  }
  await expect(target, `reachable with ${key}`).toBeFocused()
}

// Focus has to be visible: an outline, or the box shadow some fields use instead
async function expectFocusRing(target: Locator) {
  await expect(target).toBeFocused()
  const ring = await target.evaluate((el) => {
    const style = getComputedStyle(el)
    return (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none'
  })
  expect(ring, 'visible focus ring').toBe(true)
}

const focusInside = (page: Page, selector: string) => page.evaluate((s) => Boolean(document.querySelector(s)?.contains(document.activeElement)), selector)

test('sign in with a sign-in link', async ({ page }) => {
  const email = uniqueEmail('kb-sign-in')
  await signUpPersonal(page, email)
  await page.request.post('/api/auth/logout', { headers: fromApp(page) })
  await page.context().clearCookies()
  await forgetSignInLinks(email)

  await page.goto('/login')
  // The first stop on every page skips the header
  await page.keyboard.press('Tab')
  const skip = page.getByRole('link', { name: 'Skip to content' })
  await expectFocusRing(skip)
  await page.keyboard.press('Enter')
  await expect(page.locator('main')).toBeFocused()

  const field = page.getByLabel('Email')
  await tabTo(page, field)
  await expectFocusRing(field)
  await page.keyboard.type(email)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Check your inbox' })).toBeVisible()

  const text = await latestMail(page.request, email, /sign-in link/i)
  await page.goto(text.match(/https?:\/\/\S+\/auth\/confirm\?\S+/)![0])
  const go = page.getByRole('button', { name: `Continue as ${email}` })
  await tabTo(page, go)
  await expectFocusRing(go)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/app$/)
})

test('open a page from the gallery, share it, and use its history, comments and menu', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('kb-viewer'))
  const token = await connectAgent(page)
  const slug = await publishViaMcp(page.request, token, { title: 'Launch plan', html: '<h1>Plan</h1>', visibility: 'link' })
  await publishViaMcp(
    page.request,
    token,
    { title: 'Launch plan', html: '<h1>Plan, second draft</h1>', artifact_id: slug },
    { 'io.auxilia/conversation': { thread_id: 't-1', url: 'https://auxilia.example.org/agents/a/chat/t-1' } },
  )
  await page.goto('/app')

  // The gallery's tabs: one tab stop, arrow keys switch
  const workspaceTab = page.getByRole('tab', { name: 'Personal' })
  await tabTo(page, workspaceTab)
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Shared with you' })).toBeFocused()
  await expect(page.getByRole('tab', { name: 'Shared with you' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('Nothing has been shared with you yet.')).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(workspaceTab).toHaveAttribute('aria-selected', 'true')

  // Opening a page moves focus to its title
  const card = page.getByRole('link', { name: 'Launch plan' })
  await tabTo(page, card)
  await expect(page.locator('.page-card').filter({ has: card })).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/a/${slug}$`))
  await expect(page.getByRole('heading', { level: 1, name: 'Launch plan' })).toBeFocused()

  // The share dialog takes focus, keeps it while tabbing, and gives it back on Escape
  const shareButton = page.getByRole('button', { name: 'Share', exact: true })
  await tabTo(page, shareButton)
  await expectFocusRing(shareButton)
  await page.keyboard.press('Enter')
  const share = page.getByRole('dialog', { name: 'Share “Launch plan”' })
  await expect(share).toBeVisible()
  await expect(share.getByLabel('Add people by email')).toBeFocused()
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('Tab')
    // Past the last control the browser may step out to its own toolbar, never to the page behind
    expect((await focusInside(page, 'dialog[open]')) || (await focusLost(page))).toBe(true)
  }
  await tabTo(page, share.getByLabel('Who can open with the link'))
  await tabTo(page, share.getByRole('button', { name: 'Copy embed code' }))
  await page.keyboard.press('Escape')
  await expect(share).toBeHidden()
  await expect(shareButton).toBeFocused()

  // History: the panel takes focus, a version opens with Enter, Escape closes it
  const historyButton = page.getByRole('button', { name: 'History', exact: true })
  await tabTo(page, historyButton, { back: true })
  await page.keyboard.press('Enter')
  await expect(historyButton).toHaveAttribute('aria-expanded', 'true')
  const history = page.getByRole('complementary', { name: 'Version history' })
  await expect(history.getByRole('heading', { name: 'Version history' })).toBeFocused()
  // The link to the agent's conversation is a tab stop of its own, next to the version it belongs to
  const conversation = history.getByRole('link', { name: 'Open the conversation for version 2 (opens in a new tab)' })
  await expect(conversation).toHaveAttribute('href', 'https://auxilia.example.org/agents/a/chat/t-1')
  await expect(conversation).toHaveAttribute('target', '_blank')
  await tabTo(page, conversation)
  await expectFocusRing(conversation)
  const first = history.getByRole('button', { name: /Version 1/ })
  await tabTo(page, first)
  await expectFocusRing(first)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Older version' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(history).toBeHidden()
  await expect(historyButton).toBeFocused()
  await expect(historyButton).toHaveAttribute('aria-expanded', 'false')
  await tabTo(page, page.getByRole('button', { name: 'Back to latest' }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Older version' })).toBeHidden()
  expect(await focusLost(page)).toBe(false)

  // Comments: write one, then Escape back to the button
  const commentsButton = page.getByRole('button', { name: /^Comments/ })
  await tabTo(page, commentsButton, { back: true })
  await page.keyboard.press('Enter')
  const comments = page.getByRole('complementary', { name: 'Comments' })
  await expect(comments.getByRole('heading', { name: 'Comments' })).toBeFocused()
  await tabTo(page, comments.getByLabel('New comment'))
  await page.keyboard.type('Needs a legend')
  await tabTo(page, comments.getByRole('button', { name: 'Comment', exact: true }))
  await page.keyboard.press('Enter')
  await expect(comments.locator('.comment-body')).toHaveText('Needs a legend')
  // Edit, then cancel: focus stays in the comment instead of falling to the top of the page
  await tabTo(page, comments.getByRole('button', { name: 'Edit' }), { back: true })
  await page.keyboard.press('Enter')
  await expect(comments.getByLabel('Edit comment')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(comments.getByLabel('Edit comment')).toHaveCount(0)
  expect(await focusInside(page, '#comments-panel')).toBe(true)
  await page.keyboard.press('Escape')
  await expect(comments).toBeHidden()
  await expect(commentsButton).toBeFocused()

  // The menu button pattern: arrow keys open and move, Escape closes and returns focus
  const more = page.getByRole('button', { name: 'More actions' })
  await tabTo(page, more)
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: 'Download' })).toBeFocused()
  await expectFocusRing(page.getByRole('menuitem', { name: 'Download' }))
  await page.keyboard.press('End')
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: 'Download' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toBeHidden()
  await expect(more).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeFocused()
  await arrowTo(page, page.getByRole('menuitem', { name: 'Rename' }), { key: 'ArrowUp' })
  await page.keyboard.press('Enter')
  const rename = page.getByRole('dialog', { name: 'Rename page' })
  await expect(rename.getByLabel('Name')).toBeFocused()
  await page.keyboard.type('Launch plan v2')
  await page.keyboard.press('Enter')
  await expect(rename).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Launch plan v2' })).toBeVisible()
  await expect(more).toBeFocused()
})

test('move a page to a folder from its card menu', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('kb-folders'))
  const token = await connectAgent(page)
  await publishViaMcp(page.request, token, { title: 'Roadmap Q3', html: '<h1>Q3</h1>', folder: 'Plans' })
  await publishViaMcp(page.request, token, { title: 'Roadmap draft', html: '<h1>Draft</h1>' })
  await page.goto('/app')

  const more = page.getByRole('button', { name: 'More actions for Roadmap draft' })
  await tabTo(page, more)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Open' })).toBeFocused()
  await arrowTo(page, page.getByRole('menuitem', { name: 'Move to folder' }))
  await page.keyboard.press('Enter')

  const move = page.getByRole('dialog', { name: 'Move “Roadmap draft”' })
  await expect(move.getByLabel('No folder')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(move.getByLabel('Plans')).toBeChecked()
  await page.keyboard.press('Enter')
  await expect(move).toBeHidden()
  await expect(more).toBeFocused()
  await expect(page.locator('.page-card', { has: page.getByRole('link', { name: 'Roadmap draft' }) })).toContainText('Plans')

  // Escape closes the dialog without moving anything, and focus goes back to the menu button
  await page.keyboard.press('Enter')
  await arrowTo(page, page.getByRole('menuitem', { name: 'Move to folder' }))
  await page.keyboard.press('Enter')
  await expect(move).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(move).toBeHidden()
  await expect(more).toBeFocused()
})

test('filter, page through and export the audit log', async ({ page }) => {
  const email = uniqueEmail('kb-audit')
  await signUpPersonal(page, email)
  const org = await createHostedOrganization(email, 'Audit Keys', `kb-audit-${Date.now().toString(36)}`)
  const asked = await mockAuditLog(page)
  await page.goto(`/organizations/${org.slug}/settings`)

  const audit = page.locator('section#audit')
  const rail = page.getByRole('navigation', { name: 'Organization settings sections' }).getByRole('link', { name: 'Audit log' })
  await tabTo(page, rail)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#audit$/)

  const action = audit.getByLabel('Action')
  await tabTo(page, action)
  await expectFocusRing(action)
  // Type-ahead, which picks an option of a closed select the same way on every platform
  await page.keyboard.type('Signed')
  await expect(action).toHaveValue('sign_in.succeeded')
  const person = audit.getByLabel('Person')
  await tabTo(page, person)
  await page.keyboard.type('owner@')
  await page.keyboard.press('Enter')
  await expect.poll(() => asked.at(-1)?.searchParams.get('action')).toBe('sign_in.succeeded')
  expect(asked.at(-1)?.searchParams.get('actor')).toBe('owner@')
  await expect(audit.getByRole('listitem')).toHaveCount(15)

  const clear = audit.getByRole('button', { name: 'Clear' })
  await tabTo(page, clear)
  await page.keyboard.press('Enter')
  await expect(audit.getByRole('listitem')).toHaveCount(50)
  await expect(action).toBeFocused()

  const csv = audit.getByRole('link', { name: 'CSV' })
  await tabTo(page, csv)
  await expectFocusRing(csv)
  await expect(csv).toHaveAttribute('href', /\/audit-log\/export\?format=csv$/)

  // Showing more moves focus to the first event that was added
  const more = audit.getByRole('button', { name: 'Show more' })
  await tabTo(page, more)
  await page.keyboard.press('Enter')
  await expect(audit.getByRole('listitem')).toHaveCount(60)
  await expect(audit.getByRole('listitem').nth(50)).toBeFocused()
  await expect(more).toHaveCount(0)
})

test('account menu and settings forms', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('kb-settings'))
  await page.goto('/app')

  const account = page.getByRole('button', { name: /^Account:/ })
  await tabTo(page, account)
  await expectFocusRing(account)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('link', { name: 'Account settings' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('button', { name: 'Log out' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: 'Account settings' })).toBeHidden()
  await expect(account).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Account settings' })).toBeFocused()

  const name = page.getByLabel('Display name')
  await tabTo(page, name)
  await expectFocusRing(name)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Key Board')
  await page.keyboard.press('Enter')
  await expect(page.locator('#profile-status')).toHaveText('Saved.')

  const tokens = page.locator('section#tokens')
  await tabTo(page, tokens.getByLabel('Name'))
  await page.keyboard.type('Nightly report')
  await page.keyboard.press('Enter')
  await expect(tokens.locator('.settings-token-new')).toBeVisible()
  await tabTo(page, tokens.getByRole('button', { name: 'Done' }))
  await page.keyboard.press('Enter')
  await expect(tokens.locator('.settings-token-new')).toHaveCount(0)
  expect(await focusLost(page)).toBe(false)

  // Revoke asks first; cancelling puts focus back on Revoke
  const row = tokens.getByRole('listitem').filter({ hasText: 'Nightly report' })
  const revoke = row.getByRole('button', { name: 'Revoke Nightly report' })
  await tabTo(page, revoke)
  await page.keyboard.press('Enter')
  await expect(row.getByRole('button', { name: 'Revoke', exact: true })).toBeFocused()
  await tabTo(page, row.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(revoke).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(row).toHaveCount(0)
  expect(await focusLost(page)).toBe(false)
})

test('put a password on a link, reset the link, and open a page with its password', async ({ page, browser }) => {
  await signUpPersonal(page, uniqueEmail('kb-link'))
  const token = await connectAgent(page)
  const slug = await publishViaMcp(page.request, token, { title: 'Board deck', html: '<h1>Numbers</h1>', visibility: 'link' })
  await page.goto(`/a/${slug}`)

  const shareButton = page.getByRole('button', { name: 'Share', exact: true })
  await tabTo(page, shareButton)
  await page.keyboard.press('Enter')
  const share = page.getByRole('dialog', { name: 'Share “Board deck”' })
  const password = share.getByLabel('Link password', { exact: true })
  await tabTo(page, password)
  await page.keyboard.type('open sesame')
  await page.keyboard.press('Enter')
  await expect(share.getByRole('status').filter({ hasText: 'Link settings saved.' })).toBeVisible()
  await expect(share.getByText('The link never expires. People who open it enter a password.')).toBeVisible()

  // Never is the default; On a date puts the date field next in the tab order
  const never = share.getByRole('radio', { name: 'Never' })
  const onDate = share.getByRole('radio', { name: 'On a date' })
  await expect(never).toBeChecked()
  await tabTo(page, never, { back: true })
  await page.keyboard.press('ArrowRight')
  await expect(onDate).toBeChecked()
  await page.keyboard.press('Tab')
  const date = share.getByLabel('Last day the link works')
  await expect(date).toBeFocused()
  await date.fill('2099-12-31')
  await page.keyboard.press('Enter')
  await expect(share.getByText(/^The link works until .*2099\./)).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await expect(onDate).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(never).toBeChecked()
  await expect(date).toHaveCount(0)
  await page.keyboard.press('Tab')
  await expect(share.getByLabel('New link password')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(share.getByText(/^The link never expires\./)).toBeVisible()

  // Reset link asks first; Cancel hands focus back to it
  const reset = share.getByRole('button', { name: 'Reset link' })
  await tabTo(page, reset)
  await page.keyboard.press('Enter')
  await expect(reset).toHaveAttribute('aria-expanded', 'true')
  await tabTo(page, share.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(reset).toBeFocused()
  await page.keyboard.press('Enter')
  await tabTo(page, share.getByRole('button', { name: 'Make a new link' }))
  await page.keyboard.press('Enter')
  await expect(share.getByRole('status').filter({ hasText: 'The link was reset. Copy link to share the new one.' })).toBeVisible()
  // The page keeps its address; the public link gets a key
  await expect(page).toHaveURL(new RegExp(`/a/${slug}$`))
  const sharing = await (await page.request.get(`/api/artifacts/${slug}/sharing`)).json()
  const publicUrl = new URL(sharing.link.url)
  expect(publicUrl.searchParams.get('k')).toBeTruthy()
  const fresh = `${publicUrl.pathname}${publicUrl.search}`
  await page.keyboard.press('Escape')

  const visitor = await browser.newContext()
  const visitorPage = await visitor.newPage()
  await visitorPage.goto(`/a/${slug}`)
  await expect(visitorPage.getByRole('heading', { name: "This page isn't available" })).toBeVisible()

  // The password field has focus; Enter opens the page
  await visitorPage.goto(fresh)
  await expect(visitorPage.getByRole('heading', { name: 'This page needs a password' })).toBeVisible()
  await expect(visitorPage.getByLabel('Password', { exact: true })).toBeFocused()
  await visitorPage.keyboard.type('wrong password')
  await visitorPage.keyboard.press('Enter')
  await expect(visitorPage.getByRole('alert')).toHaveText('That password is wrong.')
  await expect(visitorPage.getByLabel('Password', { exact: true })).toHaveAttribute('aria-describedby', 'page-password-error')
  await visitorPage.keyboard.press('ControlOrMeta+a')
  await visitorPage.keyboard.type('open sesame')
  await visitorPage.keyboard.press('Enter')
  await expect(visitorPage.getByRole('heading', { level: 1, name: 'Board deck' })).toBeVisible()
  await expect(visitorPage.frameLocator('iframe.viewer-frame').getByRole('heading', { name: 'Numbers' })).toBeVisible()
  await visitor.close()
})

test('set a version retention policy, confirming what it removes', async ({ page }) => {
  const email = uniqueEmail('kb-retention')
  await signUpPersonal(page, email)
  // The hosted service doesn't create organizations yet, so it goes straight into the database
  const org = await createHostedOrganization(email, 'Keep Co', `kb-${Date.now().toString(36)}`)
  const saves = await mockRetention(page, { keepDays: null, keepVersions: null, license: 'active' })
  await page.goto(`/organizations/${org.slug}/settings`)
  const section = page.locator('section#retention')

  const days = section.getByLabel('Keep older versions for')
  await tabTo(page, days)
  await expectFocusRing(days)
  // Type-ahead picks "2 years"; arrow keys open the native menu on some platforms instead of changing it
  await page.keyboard.type('2')
  await expect(days).toHaveValue('730')

  const limit = section.getByLabel('Also keep at most a number of versions per page')
  await tabTo(page, limit)
  await page.keyboard.press('Space')
  await expect(limit).toBeChecked()
  const count = section.getByLabel('Versions per page, the current one included')
  await tabTo(page, count)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('5')
  await expect(section.getByText('About 12 versions on 3 pages would be removed.')).toBeVisible()

  // Saving asks first; Cancel puts focus back on Save
  await page.keyboard.press('Enter')
  const confirm = section.getByRole('button', { name: 'Save and remove 12 versions' })
  await expect(confirm).toBeFocused()
  await tabTo(page, section.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  const save = section.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(confirm).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(section.getByText('Saved.')).toBeVisible()
  await expect(section.getByText('Now: Older versions are kept for 2 years, and at most 5 versions per page.')).toBeFocused()
  expect(saves).toEqual([{ keepDays: 730, keepVersions: 5 }])
})

test('single sign-on: the sign-in button and adding a provider in Server admin', async ({ page, browser }) => {
  const signedOutContext = await browser.newContext()
  const signedOut = await signedOutContext.newPage()
  await licensedSso(signedOut)
  await signedOut.goto('/login')
  const button = signedOut.getByRole('link', { name: 'Continue with Okta' })
  await tabTo(signedOut, button)
  await expectFocusRing(button)
  await signedOutContext.close()

  const email = uniqueEmail('kb-sso')
  await signUpPersonal(page, email)
  await grantInstanceAdmin(email)
  await licensedSso(page)
  await page.goto('/admin')
  const sso = page.locator('section#sso')
  await expect(sso.getByRole('button', { name: 'Add a provider' })).toBeVisible()

  // The section rail jumps there, so the lists above (which grow with every account on the server)
  // don't decide how many Tabs it takes
  const railLink = page.getByRole('navigation', { name: 'Admin sections' }).getByRole('link', { name: 'Single sign-on' })
  await tabTo(page, railLink)
  await expectFocusRing(railLink)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#sso$/)

  // Adding a provider: the form takes focus, and saving puts it back on the button that opened it
  const add = sso.getByRole('button', { name: 'Add a provider' })
  await tabTo(page, add, { max: 20 })
  await expectFocusRing(add)
  await page.keyboard.press('Enter')
  await expect(sso.getByLabel('Name on the button')).toBeFocused()
  await page.keyboard.type('Keycloak')
  await page.keyboard.press('Tab')
  await page.keyboard.type('https://sso.acme.example/realms/acme')
  await page.keyboard.press('Tab')
  await page.keyboard.type('the-artifact')
  await page.keyboard.press('Tab')
  await page.keyboard.type('a-client-secret')
  await page.keyboard.press('Enter')
  await expect(sso.getByText('Keycloak', { exact: true })).toBeVisible()
  await expect(add).toBeFocused()

  // Remove asks first; cancelling puts focus back on Remove
  const remove = sso.getByRole('button', { name: 'Remove Okta' })
  await tabTo(page, remove, { back: true })
  await page.keyboard.press('Enter')
  await expect(sso.getByRole('button', { name: 'Remove', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(remove).toBeFocused()

  // Edit opens the form on the first field; Cancel closes it and returns to Edit
  const edit = sso.getByRole('button', { name: 'Edit Okta' })
  await tabTo(page, edit, { back: true })
  await page.keyboard.press('Enter')
  await expect(sso.getByLabel('Name on the button')).toBeFocused()
  await tabTo(page, sso.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Enter')
  await expect(edit).toBeFocused()
})
