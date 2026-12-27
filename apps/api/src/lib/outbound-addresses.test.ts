import { describe, expect, it } from 'bun:test'
import { parseOutboundAddresses } from './outbound-addresses'

describe('parseOutboundAddresses', () => {
  it('has nothing to show when the variable is unset or blank', () => {
    expect(parseOutboundAddresses(undefined).addresses).toEqual([])
    expect(parseOutboundAddresses(' , ,\n').addresses).toEqual([])
  })

  it('accepts addresses and ranges, separated by commas, spaces or new lines', () => {
    expect(
      parseOutboundAddresses('203.0.113.7, 198.51.100.0/24\n2001:db8::1 2001:db8::/32').addresses
    ).toEqual(['203.0.113.7', '198.51.100.0/24', '2001:db8::1', '2001:db8::/32'])
  })

  it('lists a repeated address once', () => {
    expect(parseOutboundAddresses('203.0.113.7,203.0.113.7').addresses).toEqual(['203.0.113.7'])
  })

  it.each([
    'redis.example.com',
    '203.0.113',
    '203.0.113.256',
    '203.0.113.0/33',
    '2001:db8::/129',
    '203.0.113.0/',
    '203.0.113.0/24/8',
    '203.0.113.0/-1',
    '203.0.113.7:6379',
    'fe80::1%eth0',
    '0.0.0.0/0',
    '::/0',
    '0.0.0.0',
    '0.0.0.0/1',
    '128.0.0.0/1',
    '1.2.3.4/7',
    '2000::/3',
    '::ffff:0:0/96',
    '::ffff:203.0.113.8',
    '::',
    '0:0:0:0:0:0:0:0',
    '203.0.113.8;203.0.113.9',
    '"203.0.113.8"',
  ])('leaves out %s and keeps the rest', (entry) => {
    expect(parseOutboundAddresses(`203.0.113.7,${entry}`)).toEqual({
      addresses: ['203.0.113.7'],
      ignored: [entry],
    })
  })
})
