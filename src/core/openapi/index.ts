import { OpenAPIRegistry, OpenApiGeneratorV3, extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);

export const openApiRegistry = new OpenAPIRegistry();

openApiRegistry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

export const errorEnvelope = z.object({
  error: z.object({
    code: z.enum([
      'VALIDATION_ERROR',
      'UNAUTHENTICATED',
      'FORBIDDEN',
      'NOT_FOUND',
      'CONFLICT',
      'BUSINESS_RULE',
      'TOO_MANY_REQUESTS',
      'SERVICE_UNAVAILABLE',
      'INTERNAL',
    ]),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

export const pageMeta = z.object({ page: z.number().int(), pageSize: z.number().int(), total: z.number().int() });

let cached: object | null = null;

export function generateOpenApiDocument(): object {
  if (cached) return cached;
  const generator = new OpenApiGeneratorV3(openApiRegistry.definitions);
  cached = generator.generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'UQMS API',
      version: '1.0.0',
      description: 'UQMS backend — Expense Management.',
    },
    servers: [{ url: '/' }],
  });
  return cached;
}
