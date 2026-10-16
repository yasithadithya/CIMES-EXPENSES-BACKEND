import { Prisma, PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient();

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Tx;

/** Runs `fn` in an interactive transaction. */
export function withTx<T>(fn: (tx: Tx) => Promise<T>, opts?: { timeoutMs?: number }): Promise<T> {
  return prisma.$transaction(fn, { timeout: opts?.timeoutMs ?? 15_000, maxWait: 10_000 });
}

export { Prisma };
