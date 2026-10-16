import { z } from 'zod';
import { paginationQuery, queryBoolean, sortQuery } from '../../core/http';
import { passwordSchema } from '../auth';

const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(40)
  .regex(/^[a-z0-9._-]+$/, 'Username may contain letters, numbers, dot, underscore and dash');

const email = z.string().trim().toLowerCase().email().max(254);
const phone = z.string().trim().max(30).regex(/^[0-9+()\s-]*$/, 'Invalid phone number');

export const listUsersQuery = z.object({
  ...paginationQuery,
  search: z.string().trim().max(100).optional(),
  roleId: z.string().uuid().optional(),
  isActive: queryBoolean.optional(),
  sort: sortQuery(['fullName', 'username', 'createdAt', 'lastLoginAt'] as const, 'fullName:asc'),
});

export const createUserBody = z
  .object({
    username,
    email,
    fullName: z.string().trim().min(2).max(120),
    phone: phone.optional(),
    roleIds: z.array(z.string().uuid()).max(20).default([]),
    /** TEMP_PASSWORD: admin sets a temporary password; EMAIL_LINK: user receives a set-password link. */
    passwordMode: z.enum(['TEMP_PASSWORD', 'EMAIL_LINK']),
    temporaryPassword: passwordSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.passwordMode === 'TEMP_PASSWORD' && !v.temporaryPassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['temporaryPassword'], message: 'Temporary password is required' });
    }
  });

export const updateUserBody = z
  .object({
    email: email.optional(),
    fullName: z.string().trim().min(2).max(120).optional(),
    phone: phone.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const setRolesBody = z.object({ roleIds: z.array(z.string().uuid()).max(20) });

export const setActiveBody = z.object({ isActive: z.boolean() });

export const resetPasswordBody = z
  .object({
    mode: z.enum(['TEMP_PASSWORD', 'EMAIL_LINK']),
    temporaryPassword: passwordSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'TEMP_PASSWORD' && !v.temporaryPassword) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['temporaryPassword'], message: 'Temporary password is required' });
    }
  });

export const userSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  email: z.string(),
  fullName: z.string(),
  phone: z.string().nullable(),
  isActive: z.boolean(),
  mustChangePassword: z.boolean(),
  lockedUntil: z.string().datetime().nullable(),
  lastLoginAt: z.string().datetime().nullable(),
  roles: z.array(z.object({ id: z.string().uuid(), name: z.string(), isActive: z.boolean() })),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** Minimal user list for pickers (e.g. approval matrix USER levels). */
export const userOptionSchema = z.object({ id: z.string().uuid(), fullName: z.string(), username: z.string() });
