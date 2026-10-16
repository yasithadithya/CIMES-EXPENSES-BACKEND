import { z } from 'zod';
import { isPermissionKey } from '../../core/permissions';
import { paginationQuery, queryBoolean } from '../../core/http';

const permissionKeys = z
  .array(z.string())
  .max(200)
  .superRefine((keys, ctx) => {
    for (const k of keys) {
      if (!isPermissionKey(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown permission: ${k}` });
    }
  })
  .transform((keys) => [...new Set(keys)]);

export const listRolesQuery = z.object({
  ...paginationQuery,
  pageSize: z.coerce.number().int().min(1).max(100).default(100),
  search: z.string().trim().max(100).optional(),
  isActive: queryBoolean.optional(),
});

export const createRoleBody = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).optional(),
  permissionKeys: permissionKeys.default([]),
});

export const updateRoleBody = z
  .object({
    name: z.string().trim().min(2).max(60).optional(),
    description: z.string().trim().max(300).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const setPermissionsBody = z.object({ permissionKeys });

export const setActiveBody = z.object({ isActive: z.boolean() });

export const roleSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  isSystem: z.boolean(),
  isActive: z.boolean(),
  userCount: z.number().int(),
  permissionKeys: z.array(z.string()),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const permissionGroupSchema = z.object({
  group: z.string(),
  permissions: z.array(z.object({ key: z.string(), label: z.string() })),
});
