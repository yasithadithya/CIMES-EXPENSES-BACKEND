import { z } from 'zod';
import { passwordSchema } from './password';

export const loginBody = z.object({
  identifier: z.string().trim().min(1, 'Username or email is required').max(254),
  password: z.string().min(1, 'Password is required').max(128),
});

export const changePasswordBody = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});

export const forgotPasswordBody = z.object({
  identifier: z.string().trim().min(1).max(254),
});

export const resetPasswordBody = z.object({
  token: z.string().min(20).max(200),
  newPassword: passwordSchema,
});

export const sessionUserSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  email: z.string(),
  fullName: z.string(),
  phone: z.string().nullable(),
  mustChangePassword: z.boolean(),
  roles: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
});

export const sessionSchema = z.object({
  accessToken: z.string(),
  user: sessionUserSchema,
  permissions: z.array(z.string()),
});

export const meSchema = z.object({
  user: sessionUserSchema,
  permissions: z.array(z.string()),
});
