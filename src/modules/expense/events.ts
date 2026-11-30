/** Expense domain events (consumed by the notifications dispatcher). Emitted only after commit. */
export interface ExpenseEventBase {
  expenseId: string;
  actorId: string;
}

declare module '../../core/events' {
  interface EventMap {
    'expense.submitted': ExpenseEventBase;
    'expense.stepApproved': ExpenseEventBase & { levelNo: number };
    'expense.approved': ExpenseEventBase & { referenceNo: string };
    'expense.rejected': ExpenseEventBase & { comment: string };
    'expense.returned': ExpenseEventBase & { comment: string };
    /** Part of the expense was paid (`part`, request currency); the rest is still to pay. */
    'expense.partiallyPaid': ExpenseEventBase & { part: string };
    'expense.paid': ExpenseEventBase;
    'expense.cancelled': ExpenseEventBase & { reason: string };
  }
}

export {};
