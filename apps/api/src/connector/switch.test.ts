import { expect, test } from 'bun:test'

/** The environment is read once per process. */
async function read(value: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      "const { env } = await import('@durabull/env'); console.log(JSON.stringify(env.DURABULL_CONNECTOR_ENABLED ?? null))",
    ],
    { env: { ...process.env, DURABULL_CONNECTOR_ENABLED: value }, stdout: 'pipe', stderr: 'pipe' }
  )
  const output = await new Response(child.stdout).text()
  return (await child.exited) === 0 ? JSON.parse(output.trim().split('\n').at(-1) ?? '') : 'refused'
}

test('the switch is a boolean or a list of organizations', async () => {
  const values = ['true', 'off', '', 'org_1', ' Abc1, d-2 ,', 'a b', ',']
  expect(await Promise.all(values.map(read))).toEqual([
    true,
    false,
    null,
    ['org_1'],
    ['Abc1', 'd-2'],
    'refused',
    'refused',
  ])
})
