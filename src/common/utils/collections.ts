import type { PrismaClient } from '@prisma/client';
import { membershipSplit } from './membership-money';

type Range = { gte: Date; lte: Date };

export interface OtherCollections {
  creditCash: number;
  creditOnline: number;
  membershipCash: number;
  membershipOnline: number;
  walletCash: number;
  walletOnline: number;
  /** All non-session money received in the range, by mode */
  cash: number;
  online: number;
  total: number;
}

/**
 * Money received in a period that doesn't come from that period's sessions:
 * credit settled by customers (counted on the day it's paid, so it matches the
 * cash drawer) and membership sales (counted on the purchase date). Session
 * revenue (entry cash + online) is added separately by the callers. Wallet
 * top-ups (minus refunds) count on the day the money changed hands.
 */
export async function getOtherCollections(prisma: PrismaClient, range: Range): Promise<OtherCollections> {
  const [credit, memberships, wallet] = await Promise.all([
    prisma.creditPayment.aggregate({
      // Older payments were added onto the original entries, so they're already
      // inside those days' session totals
      where: { createdAt: range, addedToEntryTotals: false },
      _sum: { cashAmount: true, onlineAmount: true },
    }),
    prisma.customerMembership.findMany({
      // Cancelled memberships are treated as refunded
      where: { purchaseDate: range, status: { not: 'cancelled' } },
      select: { paymentAmount: true, paymentMode: true, cashAmount: true, onlineAmount: true },
    }),
    prisma.walletTransaction.aggregate({
      where: { createdAt: range, type: { in: ['topup', 'refund'] } },
      _sum: { cashAmount: true, onlineAmount: true },
    }),
  ]);

  const creditCash = credit._sum.cashAmount || 0;
  const creditOnline = credit._sum.onlineAmount || 0;
  let membershipCash = 0;
  let membershipOnline = 0;
  for (const m of memberships) {
    const { cash, online } = membershipSplit(m);
    membershipCash += cash;
    membershipOnline += online;
  }

  const walletCash = wallet._sum.cashAmount || 0;
  const walletOnline = wallet._sum.onlineAmount || 0;
  const cash = creditCash + membershipCash + walletCash;
  const online = creditOnline + membershipOnline + walletOnline;
  return { creditCash, creditOnline, membershipCash, membershipOnline, walletCash, walletOnline, cash, online, total: cash + online };
}
