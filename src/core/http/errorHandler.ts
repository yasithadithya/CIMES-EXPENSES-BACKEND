import type { ErrorRequestHandler, RequestHandler } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { isProd } from '../../config/env';
import { logger } from '../logger';
import { AppError, type ErrorCode } from './errors';

interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

function body(code: ErrorCode, message: string, details?: unknown): ErrorBody {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json(body('NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json(body(err.code, err.message, err.details));
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json(body('VALIDATION_ERROR', 'Validation failed', err.flatten()));
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const target = err.meta?.target as string[] | string | undefined;
      res.status(409).json(body('CONFLICT', 'A record with the same unique value already exists', { target }));
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json(body('NOT_FOUND', 'Resource not found'));
      return;
    }
    if (err.code === 'P2003') {
      res.status(400).json(body('VALIDATION_ERROR', 'Referenced record does not exist'));
      return;
    }
  }
  // body-parser errors (malformed JSON, too large)
  if (typeof err === 'object' && err !== null && 'type' in err) {
    const type = (err as { type: unknown }).type;
    if (type === 'entity.parse.failed') {
      res.status(400).json(body('VALIDATION_ERROR', 'Malformed JSON body'));
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json(body('VALIDATION_ERROR', 'Request body too large'));
      return;
    }
  }

  (req.log ?? logger).error({ err }, 'Unhandled error');
  const message = isProd ? 'Internal server error' : err instanceof Error ? err.message : 'Internal server error';
  const details = isProd ? undefined : err instanceof Error ? { stack: err.stack } : undefined;
  res.status(500).json(body('INTERNAL', message, details));
};
