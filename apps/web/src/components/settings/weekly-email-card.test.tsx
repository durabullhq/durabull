import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WeeklyEmailCard } from '@/components/settings/weekly-email-card'

const fetchApi = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', () => ({ fetchApi }))

const preference = { enabled: true, subscribed: true, emailVerified: true }

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <WeeklyEmailCard />
    </QueryClientProvider>
  )
}

describe('WeeklyEmailCard', () => {
  beforeEach(() => fetchApi.mockReset())

  it('turns the summary off and shows the choice while it is saved', async () => {
    let save: (value: unknown) => void = () => {}
    fetchApi.mockResolvedValueOnce(preference)
    renderCard()
    expect(screen.getByRole('status', { name: /loading/i })).toBeInTheDocument()

    const checkbox = await screen.findByRole('checkbox', { name: 'Weekly summary' })
    expect(checkbox).toBeChecked()
    expect(checkbox).toHaveAccessibleDescription(/covers all of them/)
    fetchApi.mockReturnValueOnce(
      new Promise((resolve) => {
        save = resolve
      })
    )
    await userEvent.click(checkbox)
    await waitFor(() => expect(checkbox).toBeDisabled())
    expect(checkbox).not.toBeChecked()
    save({ subscribed: false })
    await waitFor(() => expect(checkbox).toBeEnabled())
    expect(checkbox).not.toBeChecked()
    expect(fetchApi).toHaveBeenLastCalledWith(
      '/api/user-settings/weekly-email',
      expect.objectContaining({ method: 'PUT', body: '{"subscribed":false}' })
    )
  })

  it('goes back to the stored choice when saving fails', async () => {
    fetchApi.mockResolvedValueOnce(preference).mockRejectedValueOnce(new Error('down'))
    renderCard()
    const checkbox = await screen.findByRole('checkbox', { name: 'Weekly summary' })
    await userEvent.click(checkbox)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save')
    expect(checkbox).toBeChecked()
  })

  it('offers another try when loading fails', async () => {
    fetchApi.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(preference)
    renderCard()
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('checkbox')).toBeChecked()
  })

  it('says when no summary can arrive', async () => {
    fetchApi.mockResolvedValueOnce({ ...preference, emailVerified: false })
    renderCard()
    expect(await screen.findByText(/address is not verified/)).toBeInTheDocument()
  })

  it('offers nothing where the server sends no summary', async () => {
    fetchApi.mockResolvedValueOnce({ ...preference, enabled: false })
    renderCard()
    expect(await screen.findByText(/sends no weekly summary/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })
})
