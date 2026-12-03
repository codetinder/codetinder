import { describe, expect, it } from 'vitest';
import { clientKey } from './api-limit';

describe('clientKey', () => {
  it('is an IPv4 address as it is', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
  });

  it('is the /64 of an IPv6 address, however it is written', () => {
    const key = '2001:0db8:0000:0042::/64';
    expect(clientKey('2001:db8:0:42:1:2:3:4')).toBe(key);
    expect(clientKey('2001:DB8:0:42::1')).toBe(key);
    expect(clientKey('2001:db8:0:42:ffff:ffff:ffff:ffff')).toBe(key);
    expect(clientKey('2001:db8:0:43::1')).not.toBe(key);
  });

  it('reads :: wherever it sits', () => {
    expect(clientKey('::1')).toBe('0000:0000:0000:0000::/64');
    expect(clientKey('fe80::')).toBe('fe80:0000:0000:0000::/64');
    expect(clientKey('2001:db8::1:2:3')).toBe('2001:0db8:0000:0000::/64');
  });

  it('is one shared key when Cloudflare did not say who it is, or said nothing', () => {
    expect(clientKey(undefined)).toBe('no-client-ip');
    expect(clientKey('')).toBe('no-client-ip');
  });

  it('reads the unspecified address and the loopback', () => {
    expect(clientKey('::')).toBe('0000:0000:0000:0000::/64');
    expect(clientKey('::1')).toBe('0000:0000:0000:0000::/64');
  });

  it('keys an uppercase address as its lower-case one', () => {
    expect(clientKey('2001:DB8:ABCD:EF01::1')).toBe(clientKey('2001:db8:abcd:ef01::1'));
  });

  it.each([':'.repeat(5000), '::'.repeat(2000), `${'a:'.repeat(3000)}::`, 'x'.repeat(5000)])(
    'does not throw on a malformed value of %#',
    value => {
      expect(() => clientKey(value)).not.toThrow();
    },
  );
});
