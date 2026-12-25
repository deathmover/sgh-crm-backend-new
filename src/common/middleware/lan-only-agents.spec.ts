import { isAllowedFromNetwork } from './lan-only-agents';

describe('isAllowedFromNetwork', () => {
  it('lets this PC use every route', () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(isAllowedFromNetwork(ip, '/api/v1/customers')).toBe(true);
    }
  });

  it('lets other PCs reach only the agent routes', () => {
    expect(isAllowedFromNetwork('192.168.1.23', '/api/v1/agent/poll')).toBe(true);
    expect(isAllowedFromNetwork('::ffff:192.168.1.23', '/api/v1/agent/setup')).toBe(true);
    expect(isAllowedFromNetwork('192.168.1.23', '/api/v1/customers')).toBe(false);
    expect(isAllowedFromNetwork('192.168.1.23', '/api/docs')).toBe(false);
    expect(isAllowedFromNetwork('192.168.1.23', '/api/v1/agent/../customers')).toBe(false);
    expect(isAllowedFromNetwork(undefined, '/api/v1/customers')).toBe(false);
  });
});
