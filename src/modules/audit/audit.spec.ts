import { auditTarget, clean, diff } from './audit.module';

describe('auditTarget', () => {
  const id = 'cmvv0q2l5002ru72gg8rmocno';
  it('names the record and the change', () => {
    expect(auditTarget('GET', `/api/v1/entries/${id}`, id)).toBeNull();
    expect(auditTarget('DELETE', `/api/v1/entries/${id}/soft`, id)).toEqual({
      entity: 'entries',
      model: 'entry',
      id,
      action: 'delete',
    });
    expect(
      auditTarget('POST', `/api/v1/entries/${id}/restore`, id)?.action,
    ).toBe('restore');
    expect(auditTarget('PATCH', `/api/v1/entries/${id}`, id)?.action).toBe(
      'update',
    );
    expect(
      auditTarget('POST', `/api/v1/customers/${id}/pay-credit`, id),
    ).toMatchObject({ model: 'customer', action: 'pay-credit' });
    expect(
      auditTarget('POST', `/api/v1/customers/${id}/wallet/topup`, id)?.action,
    ).toBe('topup');
    expect(auditTarget('POST', '/api/v1/expenses', undefined)).toMatchObject({
      model: 'expense',
      action: 'create',
    });
    expect(
      auditTarget('PUT', `/api/v1/memberships/plans/${id}`, id),
    ).toMatchObject({ model: 'membershipPlan', action: 'update' });
    expect(auditTarget('POST', '/api/v1/auth/login', undefined)).toBeNull();
    expect(auditTarget('POST', '/api/v1/agent/poll', undefined)).toBeNull();
    expect(
      auditTarget('POST', '/api/v1/pc-agents/input', undefined),
    ).toBeNull();
    expect(
      auditTarget('POST', '/api/v1/pc-agents/swap', undefined),
    ).toMatchObject({ entity: 'pc-agents', action: 'swap' });
  });
});

describe('clean and diff', () => {
  it('hides secrets, drops nested objects and lists changed fields', () => {
    const when = new Date('2026-12-24T13:42:10Z');
    expect(
      clean({
        name: 'A',
        password: 'x',
        pinHash: 'y',
        pcNumber: '3',
        customer: { id: 1 },
        at: when,
      }),
    ).toEqual({
      name: 'A',
      password: '***',
      pinHash: '***',
      pcNumber: '3',
      at: when,
    });
    expect(
      diff(
        { creditAmount: 80, creditPaid: 0, updatedAt: 1 },
        { creditAmount: 0, creditPaid: 80, updatedAt: 2 },
      ),
    ).toEqual({
      creditAmount: [80, 0],
      creditPaid: [0, 80],
    });
  });
});
