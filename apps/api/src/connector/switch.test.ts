import { expect, test } from 'bun:test'

/** The environment is read once per process. */
async function read(value: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      "const { env } = await import('@durabull/env'); console.log(JSON.stringify(env.DURABULL_CONNECTOR_ENABLED ?? null))",
    ],
    {
      // The package is resolved from here, wherever the tests are started.
      cwd: import.meta.dir,
      env: { ...process.env, DURABULL_CONNECTOR_ENABLED: value },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  )
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code === 0) return JSON.parse(output.trim().split('\n').at(-1) ?? '')
  expect(errors).toContain(
    'DURABULL_CONNECTOR_ENABLED: must be true, false or a comma-separated list of organization ids'
  )
  return 'refused'
}

const ID = 'Zk3vQ9xT1bLm7PfRw2YcN8dHs5JgA4eU'

test('the switch is a boolean or a list of organizations', async () => {
  const values = ['true', 'off', '', ID, ` ${ID}, authless-org ,`]
  expect(await Promise.all(values.map(read))).toEqual([
    true,
    false,
    null,
    [ID],
    [ID, 'authless-org'],
  ])
})

// Taken for an organization, such a word would turn the connector on for nobody without a word.
test.each([
  'ture',
  'none',
  'null',
  'disabled',
  `${ID},true`,
  `true,${ID}`,
  `a b${ID}`,
  ',',
])('the switch refuses %p at the start', async (value) => {
  expect(await read(value)).toBe('refused')
})
