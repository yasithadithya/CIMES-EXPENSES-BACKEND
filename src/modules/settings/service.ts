import { z } from 'zod';
import { prisma, type Db } from '../../core/db';
import { recordAudit, type AuditActor } from '../audit';

export const companySettingsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  address: z.string().trim().max(500).optional().default(''),
  phone: z.string().trim().max(50).optional().default(''),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().default(''),
  logoUrl: z.union([z.string().trim().url(), z.literal('')]).optional().default(''),
  defaultCurrency: z.literal('LKR').default('LKR'),
});

export type CompanySettings = z.infer<typeof companySettingsSchema>;

const COMPANY_KEY = 'company';

export const DEFAULT_COMPANY: CompanySettings = {
  name: 'CIMES (PVT) LTD',
  address: '',
  phone: '',
  email: '',
  logoUrl: '',
  defaultCurrency: 'LKR',
};

export async function getCompany(db: Db = prisma): Promise<CompanySettings> {
  const row = await db.setting.findUnique({ where: { key: COMPANY_KEY } });
  if (!row) return DEFAULT_COMPANY;
  const parsed = companySettingsSchema.safeParse(row.value);
  return parsed.success ? parsed.data : DEFAULT_COMPANY;
}

export async function updateCompany(input: CompanySettings, actor: AuditActor): Promise<CompanySettings> {
  return prisma.$transaction(async (tx) => {
    const before = await getCompany(tx);
    await tx.setting.upsert({
      where: { key: COMPANY_KEY },
      create: { key: COMPANY_KEY, value: input },
      update: { value: input },
    });
    await recordAudit(tx, {
      ...actor,
      action: 'settings.company.updated',
      entityType: 'Setting',
      entityId: COMPANY_KEY,
      before,
      after: input,
    });
    return input;
  });
}

export async function ensureDefaults(db: Db): Promise<void> {
  const existing = await db.setting.findUnique({ where: { key: COMPANY_KEY } });
  if (!existing) await db.setting.create({ data: { key: COMPANY_KEY, value: DEFAULT_COMPANY } });
}
