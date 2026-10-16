import { registerExpenseModule, registerExpenseNotifications } from './modules/expense';

/** Wires module registrations and cross-module event handlers. Called once on startup (and by tests). */
export function registerModules(): void {
  registerExpenseModule();
}

/** Wires cross-module event handlers (notifications etc.). */
export function registerEventHandlers(): void {
  registerExpenseNotifications();
}
