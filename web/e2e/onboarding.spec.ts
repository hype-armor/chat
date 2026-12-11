import { expect, test } from './fixtures'

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [390, 1280]) {
    test(`onboarding card at ${width}px in ${colorScheme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme })
      await page.goto('/')
      const card = page.getByRole('main')
      await expect(card.getByRole('heading', { name: 'Chat', exact: true })).toBeVisible()
      await expect(card.locator('img')).toHaveAttribute('src', '/icon.svg')
      await expect(card).toContainText('End-to-end encrypted. The server never sees your messages.')
      await expect(page.getByLabel('Your name', { exact: true })).toHaveAttribute('required', '')
      await expect(page.getByLabel('Username', { exact: true })).toHaveAttribute('required', '')
      await expect(page.getByLabel('Invite code')).not.toHaveAttribute('required')
      await expect(card).toContainText('Optional on open servers')
      await expect(page.getByLabel('Username')).toHaveAccessibleDescription(/People add you by your username/)
      await expect(page.getByRole('region', { name: 'Other ways to get started' })).toBeVisible()
      const bounds = (await card.boundingBox())!
      expect(bounds.width).toBeLessThanOrEqual(384)
      expect(bounds.x + bounds.width / 2).toBeCloseTo(width / 2, 0)
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBe(width)

      await page.getByLabel('Your name').fill('Dana Lee')
      await page.keyboard.press('Tab')
      await expect(page.getByLabel('Username')).toBeFocused()
      await expect(page.getByLabel('Username')).toHaveValue(/^danalee\.\d{2}$/)
      await page.getByLabel('Username').fill('chosen.42')
      await page.getByLabel('Your name').fill('New name')
      await page.getByLabel('Your name').blur()
      await expect(page.getByLabel('Username')).toHaveValue('chosen.42')
      await page.getByRole('button', { name: /Restore from backup/ }).click()
      await expect(page.getByLabel('Recovery key')).toBeVisible()
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(page.getByLabel('Username')).toHaveValue('chosen.42')
      await page.getByRole('button', { name: 'Diagnostics', exact: true }).click()
      await expect(page.getByTestId('self-test')).toHaveText('passed')
    })
  }
}

for (const { message, field, status } of [
  { message: 'that username is taken', field: 'Username', status: 409 },
  { message: 'username must look like name.42: 3-20 letters, digits or _, a dot and 2-4 digits', field: 'Username', status: 400 },
  { message: 'this invite is not valid: it was used, expired or mistyped', field: 'Invite code', status: 403 },
  { message: 'sign-up needs an invite', field: 'Invite code', status: 403 },
]) {
  test(`associates "${message}" with its field and clears it on editing`, async ({ page }) => {
    await page.context().route('**/v1/register', (route) =>
      route.fulfill({ status, json: { error: message } }),
    )
    await page.goto('/#invite=prefilled-code')
    await expect(page.getByLabel('Invite code')).toHaveValue('prefilled-code')
    await page.getByLabel('Username').fill('dana.42')
    await page.getByLabel('Your name').fill('Dana')
    await page.getByRole('button', { name: 'Sign up' }).click()
    await expect(page.getByRole('alert')).toHaveText(message)
    const input = page.getByLabel(field, { exact: true })
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    await expect(input).toHaveAccessibleDescription(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    if (message === 'sign-up needs an invite') {
      await expect(input).toHaveAttribute('required', '')
    }
    await input.fill(field === 'Username' ? 'other.42' : 'another-code')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(input).not.toHaveAttribute('aria-invalid')
    await expect(page.getByRole('button', { name: 'Sign up' })).toBeEnabled()
  })
}

for (const outcome of ['completed', 'unknown'] as const) {
  test(`leaves a device link with a lost reply and a ${outcome} relay outcome`, async ({ page }) => {
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const context = page.context()
    await context.route('**/v1/link/start', (route) =>
      route.fulfill({ json: { code: 'AAAAAAAAAAAAAAAAAAAAAA' } }),
    )
    await context.route('**/v1/link/complete', async (route) => {
      received.resolve()
      await release.promise
      await route.abort('failed')
    })
    await context.route('**/v1/link/cancel', (route) => route.fulfill({ json: outcome }))
    try {
      await page.goto('/')
      const signup = page.getByRole('form', { name: 'Sign up' })
      await page.getByRole('button', { name: /Link this one/ }).click()
      await expect(page.getByTestId('link-code')).toBeVisible()
      await received.promise
      await page.getByRole('button', { name: 'Sign up with a new account instead' }).click()
      await expect(page.getByText('Leaving will not cancel the link.', { exact: false })).toBeVisible()
      await page.getByRole('button', { name: 'Leave linking and return to sign-up' }).click()
      await expect(page.getByRole('button', { name: 'Waiting for this browser…' })).toBeDisabled()
      await expect(signup).toHaveCount(0)
      release.resolve()
      await expect(signup).toBeVisible()
      await expect(page.getByText('Leaving did not cancel the link.', { exact: false })).toBeVisible()
      await expect(page.getByText('Device link cancelled.', { exact: true })).toHaveCount(0)
    } finally {
      release.resolve()
    }
  })
}

test('shows an unknown link outcome before the user requests cancellation', async ({ page }) => {
  const context = page.context()
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let completions = 0
  let cancels = 0
  await context.route('**/v1/link/start', (route) =>
    route.fulfill({ json: { code: 'AAAAAAAAAAAAAAAAAAAAAA' } }),
  )
  await context.route('**/v1/link/complete', async (route) => {
    if (++completions === 1) {
      received.resolve()
      await release.promise
      await route.abort('failed')
    } else {
      await route.fulfill({ status: 404, json: { error: 'link code not found' } })
    }
  })
  await context.route('**/v1/link/cancel', (route) => {
    cancels++
    return route.fulfill({ json: 'completed' })
  })
  try {
    await page.goto('/')
    await page.getByRole('button', { name: /Link this one/ }).click()
    await expect(page.getByTestId('link-code')).toBeVisible()
    await received.promise
    release.resolve()
    const link = page.getByRole('region', { name: 'Link this device' })
    await expect(link.getByRole('status')).toContainText('The link outcome is unknown.')
    await expect(link.getByTestId('link-code')).toHaveCount(0)
    await expect(link.getByRole('button', { name: 'Check and show a new code only if cancelled' })).toBeVisible()
    expect(cancels).toBe(0)
    await link.getByRole('button', { name: 'Leave linking and return to sign-up' }).click()
    await expect(page.getByRole('form', { name: 'Sign up' })).toBeVisible()
    await expect(page.getByText('The link outcome is unknown. Leaving did not cancel the link.', { exact: false })).toBeVisible()
    expect(cancels).toBe(0)
  } finally {
    release.resolve()
  }
})

test('keeps unknown failures at form level and clears them when changing flows', async ({ page }) => {
  await page.context().route('**/v1/register', (route) =>
    route.fulfill({ status: 503, json: { error: 'service temporarily unavailable' } }),
  )
  await page.goto('/')
  await page.getByLabel('Username').fill('dana.42')
  await page.getByLabel('Your name').fill('Dana')
  await page.getByRole('button', { name: 'Sign up' }).click()
  await expect(page.getByRole('alert')).toHaveText('service temporarily unavailable')
  await expect(page.locator('input[aria-invalid="true"]')).toHaveCount(0)
  await page.getByRole('button', { name: /Restore from backup/ }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByLabel('Recovery key')).toBeVisible()
})

test('asks for no scan until the first link code is ready', async ({ page }) => {
  const first = Promise.withResolvers<void>()
  const context = page.context()
  let requests = 0
  // Hold only the first code request, so the screen has no code yet.
  await context.route('**/v1/link/start', async (route) => {
    if (++requests > 1) return route.fulfill({ json: { code: 'BBBBBBBBBBBBBBBBBBBBBB' } })
    await first.promise
    await route.fulfill({ json: { code: 'AAAAAAAAAAAAAAAAAAAAAA' } })
  })
  await context.route('**/v1/link/status', (route) => route.fulfill({ json: { device_id: null } }))
  await page.goto('/')
  await page.getByRole('button', { name: /Link this one/ }).click()
  const link = page.getByRole('region', { name: 'Link this device' })

  // Nothing tells the person to scan a code that does not exist yet.
  await expect(link.getByRole('status')).toHaveText('Preparing link code…')
  await expect(link).not.toContainText('scan this code')
  await expect(link.getByTestId('link-code')).toHaveCount(0)

  // Once the code arrives, the status goes and both forms of the code are available.
  first.resolve()
  await expect(link.getByTestId('link-code')).toHaveText('AAAAAAAAAAAAAAAAAAAAAA')
  await expect(link.getByText('Preparing link code…', { exact: true })).toHaveCount(0)
  await expect(link).toContainText('scan this code')
  // The typing instruction appears with the code, not before it.
  await expect(link).toContainText('No camera? Type this code instead:')
  await expect(link.getByRole('status')).toContainText('Waiting for approval…')
})

test('a failed code request shows its message instead of waiting', async ({ page }) => {
  await page.context().route('**/v1/link/start', (route) => route.fulfill({ status: 503, json: { error: 'service temporarily unavailable' } }))
  await page.goto('/')
  await page.getByRole('button', { name: /Link this one/ }).click()
  const link = page.getByRole('region', { name: 'Link this device' })
  await expect(link.getByRole('alert')).toHaveText('service temporarily unavailable')
  // Nothing claims a code is still coming, and no scan is requested.
  await expect(link.getByText('Preparing link code…', { exact: true })).toHaveCount(0)
  await expect(link).not.toContainText('scan this code')
})

test('an empty failure message still explains the wait', async ({ page }) => {
  // An empty error field is what reaches the screen as an empty message.
  await page.context().route('**/v1/link/start', (route) => route.fulfill({ status: 500, json: { error: '' } }))
  await page.goto('/')
  await page.getByRole('button', { name: /Link this one/ }).click()
  const link = page.getByRole('region', { name: 'Link this device' })
  // Never a blank alert, and never an endless "Preparing" message.
  await expect(link.getByRole('alert')).not.toHaveText('')
  await expect(link.getByText('Preparing link code…', { exact: true })).toHaveCount(0)
})
