import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectorDialog } from '@/components/connections/connector-dialog'
import { ConnectorSetup } from '@/components/connections/connector-setup'
import { RedisNetworkChoice } from '@/components/connections/redis-network-choice'
import { connectorCommand } from '@/lib/connector-command'

const { status, check, rotate, revoke } = vi.hoisted(() => ({
  status: { value: undefined as Record<string, unknown> | undefined },
  check: {
    result: { ok: true, latencyMs: 12 } as Record<string, unknown>,
    calls: 0,
    hold: false,
    answer: () => {},
  },
  rotate: vi.fn(),
  revoke: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/hooks/use-connector', async () => {
  const { useCallback, useState } = await import('react')
  return {
    useConnectorStatus: () => ({ data: status.value, error: null }),
    useCheckConnector: () => {
      const [data, setData] = useState<unknown>()
      const mutate = useCallback(
        (_: unknown, options?: { onSuccess?: (result: unknown) => void }) => {
          check.calls += 1
          check.answer = () => {
            setData(check.result)
            options?.onSuccess?.(check.result)
          }
          if (!check.hold) check.answer()
        },
        []
      )
      return {
        data,
        error: null,
        isPending: false,
        mutate,
        reset: useCallback(() => setData(undefined), []),
      }
    },
    useRotateConnectorToken: () => {
      const [data, setData] = useState<{ token: string }>()
      return {
        data,
        error: null,
        isPending: false,
        mutate: (_: unknown, options?: { onSettled?: () => void }) => {
          rotate()
          setData({ token: 'dbrc_new' })
          options?.onSettled?.()
        },
      }
    },
    useRevokeConnectorToken: () => ({
      error: null,
      isPending: false,
      mutate: (_: unknown, options?: { onSettled?: () => void }) => {
        revoke()
        options?.onSettled?.()
      },
    }),
  }
})

const connector = (state: string, lastSeenAt: string | null = null) => ({
  state,
  lastSeenAt,
  version: lastSeenAt ? '1.0.0' : null,
})

beforeEach(() => {
  status.value = connector('waiting')
  check.result = { ok: true, latencyMs: 12 }
  check.calls = 0
  check.hold = false
  rotate.mockClear()
  revoke.mockClear()
})

describe('connectorCommand', () => {
  it('names the Durabull address only when it is not the default', () => {
    const hosted = connectorCommand('docker', 'dbrc_x', 'https://app.durabull.io')
    expect(hosted).toContain('-e DURABULL_CONNECTOR_TOKEN=dbrc_x')
    expect(hosted).not.toContain('DURABULL_URL')
    expect(connectorCommand('bunx', 'dbrc_x', 'https://jobs.example.com')).toBe(
      'DURABULL_CONNECTOR_TOKEN=dbrc_x \\\nREDIS_URL=redis://your-redis:6379 \\\nDURABULL_URL=https://jobs.example.com \\\nbunx @durabull/redis-connector@1'
    )
  })
})

describe('RedisNetworkChoice', () => {
  it('offers the private network', () => {
    const onChange = vi.fn()
    render(<RedisNetworkChoice value="public" onChange={onChange} />)
    fireEvent.click(screen.getByRole('radio', { name: /Redis is in a private network/ }))
    expect(onChange).toHaveBeenCalledWith('private')
  })
})

describe('ConnectorSetup', () => {
  it('waits for the connector, then asks Redis once and reports back', async () => {
    const onReady = vi.fn()
    const view = render(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={onReady} />)
    expect(screen.getByText('Waiting for the connector')).toBeInTheDocument()
    expect(screen.getByTestId('connector-command')).toHaveTextContent('docker run')
    expect(check.calls).toBe(0)

    status.value = connector('online', new Date().toISOString())
    view.rerender(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={() => onReady()} />)
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Redis answered in 12 ms.')).toBeInTheDocument()
    view.rerender(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={() => onReady()} />)
    expect(check.calls).toBe(1)
  })

  it('reports back to the newest callback when it changed while Redis was asked', async () => {
    status.value = connector('online', new Date().toISOString())
    check.hold = true
    const [first, second] = [vi.fn(), vi.fn()]
    const view = render(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={first} />)
    view.rerender(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={second} />)
    act(() => check.answer())
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    expect(check.calls).toBe(1)
  })

  it('says what is wrong with Redis and lets the user check again', async () => {
    status.value = connector('online', new Date().toISOString())
    check.result = { ok: false, code: 'connector_redis_auth', message: 'Authentication failed.' }
    const onReady = vi.fn()
    render(<ConnectorSetup connectionId="c1" token="dbrc_x" onReady={onReady} />)
    expect(await screen.findByText('Authentication failed.')).toBeInTheDocument()
    expect(onReady).not.toHaveBeenCalled()
    check.result = { ok: true, latencyMs: 3 }
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Check again' })))
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
  })
})

describe('ConnectorDialog', () => {
  const props = { connection: { id: 'c1', name: 'Production' }, onClose: vi.fn() }

  it('asks before replacing the token and then shows the new one', () => {
    status.value = connector('offline', new Date(Date.now() - 60 * 60_000).toISOString())
    render(<ConnectorDialog {...props} canManage />)
    expect(screen.getByText(/last seen 1h ago/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Replace token' }))
    expect(rotate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    expect(rotate).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('connector-command')).toHaveTextContent('dbrc_new')
  })

  it('asks before revoking', () => {
    status.value = connector('online', new Date().toISOString())
    render(<ConnectorDialog {...props} canManage />)
    fireEvent.click(screen.getByRole('button', { name: 'Revoke token' }))
    expect(revoke).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    expect(revoke).toHaveBeenCalledTimes(1)
  })

  it('shows members the state without the token actions', () => {
    status.value = connector('revoked')
    render(<ConnectorDialog {...props} canManage={false} />)
    expect(screen.getByText('No valid token')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /token/ })).not.toBeInTheDocument()
  })
})
