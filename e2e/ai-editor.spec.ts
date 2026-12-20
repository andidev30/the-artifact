import { expect, test } from '@playwright/test'
import { FAKE_LLM_PORT } from './ports.ts'
import { expectAccessible } from './axe.ts'
import { fromApp, signUpPersonal, uniqueEmail } from './helpers.ts'

// The AI editor against the stand-in model server (e2e/fake-llm-server.ts), which writes a page
// whose heading is the last message
test('a page is made with AI, published, then changed in a draft', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('ai-editor'))
  await expect(page.getByRole('button', { name: 'Create a page with AI' })).toHaveCount(0)

  await page.goto('/settings#ai')
  const settings = page.locator('section#ai')
  await settings.getByLabel('Server address').fill(`http://127.0.0.1:${FAKE_LLM_PORT}/v1`)
  await settings.getByLabel('Model', { exact: true }).fill('test-model')
  await settings.getByRole('button', { name: 'Save' }).click()
  await expect(settings.getByRole('button', { name: 'Remove AI settings' })).toBeVisible()

  await page.goto('/app')
  await page.getByRole('button', { name: 'Create a page with AI' }).click()
  await expect(page).toHaveURL(/\/ai\/[0-9a-f-]{36}$/)
  await expect(page.getByRole('heading', { name: 'New page', level: 1 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled()
  await expectAccessible(page, 'AI editor, new page')

  // With the keyboard: Enter sends
  await page.getByLabel('Message to the AI').fill('Launch checklist')
  await page.getByLabel('Message to the AI').press('Enter')
  await expect(page.getByText('I wrote the page.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Launch checklist', level: 1 })).toBeVisible()
  await expect(page.getByText('Wrote the page', { exact: true })).toBeVisible()
  const preview = page.frameLocator('iframe[title="Preview of Launch checklist"]')
  await expect(preview.getByRole('heading', { name: 'Launch checklist' })).toBeVisible()
  await expectAccessible(page, 'AI editor, draft written')

  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page).toHaveURL(/\/a\/[^/]+$/)
  await expect(page.getByRole('heading', { name: 'Launch checklist', level: 1 })).toBeVisible()
  await expect(page.getByText(/Version 1,/)).toBeVisible()

  // Back in the editor from the page: the same conversation, a draft that waits for Publish
  await page.getByRole('button', { name: 'Edit with AI' }).click()
  await expect(page.getByText('I wrote the page.')).toBeVisible()
  await expect(page.getByText('Version 1. No changes yet.')).toBeVisible()
  await page.getByLabel('Message to the AI').fill('Launch checklist v2')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.getByText('Draft based on version 1. Not published yet.')).toBeVisible()

  // Discarding asks first, then goes back to the published version
  await page.getByRole('button', { name: 'Discard draft' }).click()
  await page.getByRole('button', { name: 'Discard draft' }).click()
  await expect(page.getByText('Version 1. No changes yet.')).toBeVisible()
  await expect(page.frameLocator('iframe[title^="Preview of"]').getByRole('heading', { name: 'Launch checklist', exact: true })).toBeVisible()
})

// A 1×1 PNG, real enough for the browser to read and scale
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('images are attached for a model that reads them', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('ai-images'))
  await page.goto('/settings#ai')
  const settings = page.locator('section#ai')
  await settings.getByLabel('Server address').fill(`http://127.0.0.1:${FAKE_LLM_PORT}/v1`)
  await settings.getByLabel('Model', { exact: true }).fill('test-model')
  await settings.getByLabel(/The model reads them/).check()
  await settings.getByRole('button', { name: 'Save' }).click()
  await expect(settings.getByRole('button', { name: 'Remove AI settings' })).toBeVisible()

  await page.goto('/app')
  await page.getByRole('button', { name: 'Create a page with AI' }).click()
  await expect(page).toHaveURL(/\/ai\/[0-9a-f-]{36}$/)
  const attach = page.getByRole('button', { name: 'Attach image' })
  await expect(attach).toBeVisible()

  const picker = page.locator('.ai-composer input[type="file"]')
  await picker.setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: PNG }])
  await expect(page.getByRole('img', { name: 'Attachment 1, not sent yet' })).toBeVisible()
  await picker.setInputFiles([{ name: 'b.png', mimeType: 'image/png', buffer: PNG }])
  await expect(page.getByRole('img', { name: 'Attachment 2, not sent yet' })).toBeVisible()
  await expectAccessible(page, 'AI editor, images attached')

  // Removing one leaves the other
  await page.getByRole('button', { name: 'Remove image 2' }).click()
  await expect(page.getByRole('img', { name: 'Attachment 2, not sent yet' })).toHaveCount(0)

  await page.getByLabel('Message to the AI').fill('Copy this design')
  await page.getByLabel('Message to the AI').press('Enter')
  await expect(page.getByText('I wrote the page. I saw 1 image.')).toBeVisible()
  await expect(page.getByRole('img', { name: 'Attachment 1, not sent yet' })).toHaveCount(0)
  // Shown from the server after the turn, not from the browser's copy
  const shown = page.getByRole('img', { name: 'Attachment 1', exact: true })
  await expect(shown).toHaveAttribute('src', /\/api\/ai\/sessions\/[0-9a-f-]+\/attachments\/[0-9a-f]{64}$/)
  await expect.poll(() => shown.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
})

test('images are described by another model for one that doesn’t read them', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('ai-describe'))
  await page.goto('/settings#ai')
  const settings = page.locator('section#ai')
  await settings.getByLabel('Server address', { exact: true }).fill(`http://127.0.0.1:${FAKE_LLM_PORT}/v1`)
  await settings.getByLabel('Model', { exact: true }).fill('test-model')
  await settings.getByLabel(/Another model describes them/).check()
  await settings.getByLabel('Image model', { exact: true }).fill('seer')
  await expectAccessible(page, 'AI settings, image model')
  await settings.getByRole('button', { name: 'Test image model' }).click()
  await expect(settings.getByText('It works. seer read a test picture.')).toBeVisible()
  await settings.getByRole('button', { name: 'Save' }).click()
  await expect(settings.getByRole('button', { name: 'Remove AI settings' })).toBeVisible()

  await page.goto('/app')
  await page.getByRole('button', { name: 'Create a page with AI' }).click()
  await expect(page).toHaveURL(/\/ai\/[0-9a-f-]{36}$/)
  await page.locator('.ai-composer input[type="file"]').setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: PNG }])
  await expect(page.getByRole('img', { name: 'Attachment 1, not sent yet' })).toBeVisible()
  await page.getByLabel('Message to the AI').fill('Copy this design')
  await page.getByLabel('Message to the AI').press('Enter')
  await expect(page.getByText('I wrote the page. I saw 1 image.')).toBeVisible()
})

test('a comment is passed on to the AI from the comments panel', async ({ page }) => {
  await signUpPersonal(page, uniqueEmail('ai-comments'))
  await page.goto('/settings#ai')
  const settings = page.locator('section#ai')
  await settings.getByLabel('Server address').fill(`http://127.0.0.1:${FAKE_LLM_PORT}/v1`)
  await settings.getByLabel('Model', { exact: true }).fill('test-model')
  await settings.getByRole('button', { name: 'Save' }).click()
  await expect(settings.getByRole('button', { name: 'Remove AI settings' })).toBeVisible()

  await page.goto('/app')
  await page.getByRole('button', { name: 'Create a page with AI' }).click()
  await page.getByLabel('Message to the AI').fill('Team page')
  await page.getByLabel('Message to the AI').press('Enter')
  await expect(page.getByText('I wrote the page.')).toBeVisible()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page).toHaveURL(/\/a\/[^/]+$/)
  const slug = new URL(page.url()).pathname.split('/').at(-1)
  const added = await page.request.post(`/api/artifacts/${slug}/comments`, { headers: fromApp(page), data: { body: 'Add a contact section' } })
  expect(added.status()).toBe(201)

  await page.reload()
  await page.getByRole('button', { name: /^Comments/ }).click()
  await page.getByRole('button', { name: 'Fix with AI' }).click()
  await expect(page).toHaveURL(/\/ai\/[0-9a-f-]{36}\?comment=/)
  await expect(page.getByText(/^Sending a comment by/)).toBeVisible()
  await expect(page.getByLabel('Message to the AI')).toHaveValue('Make the change this comment asks for.')
  await expectAccessible(page, 'AI editor, a comment to send')

  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText('I wrote the page. I read the comment.')).toBeVisible()
  await expect(page.getByText(/^Comment by/)).toBeVisible()
  await expect(page.getByText('Add a contact section')).toBeVisible()
  await expect(page).not.toHaveURL(/comment=/)
})
