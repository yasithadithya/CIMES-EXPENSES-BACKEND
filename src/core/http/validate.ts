import type { RequestHandler } from 'express';
import { z, type ZodTypeAny } from 'zod';
import { ValidationError } from './errors';
import { mark } from './markers';

export interface ValidationSchemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

const emptyObject = z.object({}).strict();

function isEmpty(input: unknown): boolean {
  return input === undefined || (typeof input === 'object' && input !== null && Object.keys(input).length === 0);
}

/**
 * Parses body/query/params with Zod and replaces them with the parsed output.
 * A part without a schema must be empty, so no input reaches a controller unvalidated.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  const fn: RequestHandler = (req, _res, next) => {
    const issues: Record<string, unknown> = {};
    for (const part of ['params', 'query', 'body'] as const) {
      const schema = schemas[part];
      const input: unknown = req[part];
      if (!schema) {
        if (isEmpty(input)) continue;
        const r = emptyObject.safeParse(input);
        if (!r.success) issues[part] = r.error.flatten();
        continue;
      }
      const result = schema.safeParse(input ?? {});
      if (result.success) {
        (req as unknown as Record<string, unknown>)[part] = result.data;
      } else {
        issues[part] = result.error.flatten();
      }
    }
    if (Object.keys(issues).length > 0) {
      next(new ValidationError('Validation failed', issues));
      return;
    }
    next();
  };
  return mark(fn, 'validate');
}
