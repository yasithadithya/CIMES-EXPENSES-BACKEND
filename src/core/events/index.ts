import { logger } from '../logger';

/**
 * Typed in-process event bus. Modules declare their events by augmenting `EventMap`:
 *
 *   declare module '../../core/events' {
 *     interface EventMap { 'expense.submitted': { expenseId: string } }
 *   }
 *
 * Emit only AFTER the DB transaction has committed. Handlers run asynchronously;
 * their failures are logged and never affect the emitter.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface EventMap {}

export type EventName = keyof EventMap;
type Handler<K extends EventName> = (payload: EventMap[K]) => Promise<void> | void;

const handlers = new Map<EventName, Handler<EventName>[]>();

export const events = {
  on<K extends EventName>(name: K, handler: Handler<K>): void {
    const list = handlers.get(name) ?? [];
    list.push(handler as unknown as Handler<EventName>);
    handlers.set(name, list);
  },

  emit<K extends EventName>(name: K, payload: EventMap[K]): void {
    const list = handlers.get(name) ?? [];
    for (const handler of list) {
      setImmediate(() => {
        Promise.resolve()
          .then(() => handler(payload))
          .catch((err: unknown) => logger.error({ err, event: name }, 'Event handler failed'));
      });
    }
  },

  /** Test helper. */
  clear(): void {
    handlers.clear();
  },
};
