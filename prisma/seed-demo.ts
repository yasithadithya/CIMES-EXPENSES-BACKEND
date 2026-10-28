/**
 * OPTIONAL demo data for local testing (never run in production):
 * demo users for each role + one project. Password comes from SEED_DEMO_PASSWORD.
 *   npm run db:seed:demo
 */
import { PrismaClient } from '@prisma/client';
import { hash } from '@node-rs/argon2';

const prisma = new PrismaClient();

const DEMO = [
  { username: 'demo.staff', fullName: 'Kasun Perera', roles: ['Staff'] },
  { username: 'demo.director', fullName: 'Nimal Fernando', roles: ['Director'] },
  { username: 'demo.director2', fullName: 'Anura Silva', roles: ['Director'] },
  { username: 'demo.finance', fullName: 'Dilani Jayasuriya', roles: ['Finance'] },
];

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed demo data in production');
  const password = process.env.SEED_DEMO_PASSWORD;
  if (!password) throw new Error('Set SEED_DEMO_PASSWORD in .env first');
  const passwordHash = await hash(password);
  for (const d of DEMO) {
    const roles = await prisma.role.findMany({ where: { name: { in: d.roles } } });
    const user = await prisma.user.upsert({
      where: { username: d.username },
      create: { username: d.username, email: `${d.username}@example.com`, fullName: d.fullName, passwordHash },
      update: { passwordHash, isActive: true, lockedUntil: null, failedLoginCount: 0 },
    });
    for (const r of roles) {
      await prisma.userRole.upsert({ where: { userId_roleId: { userId: user.id, roleId: r.id } }, create: { userId: user.id, roleId: r.id }, update: {} });
    }
    console.log(`✓ ${d.username} (${d.roles.join(', ')})`);
  }
  await prisma.project.upsert({
    where: { code: 'MV-CB-2026' },
    create: { code: 'MV-CB-2026', name: 'MV Ceylon Breeze dry-docking', client: 'Ceylon Shipping Lines' },
    update: {},
  });
  console.log('✓ Project MV-CB-2026');

  // Demo bank accounts (opening balances are placeholders; real ones are set at go-live).
  await prisma.bankAccount.upsert({
    where: { accountNumber: 'DEMO-MAIN-0001' },
    create: { type: 'COMPANY', name: 'CIMES main account', bankName: 'Commercial Bank', branch: 'Colombo', accountNumber: 'DEMO-MAIN-0001', accountName: 'CIMES (PVT) LTD' },
    update: {},
  });
  const staff = await prisma.user.findUniqueOrThrow({ where: { username: 'demo.staff' } });
  const office = await prisma.bankAccount.upsert({
    where: { accountNumber: 'DEMO-OFFICE-0001' },
    create: {
      type: 'USER',
      name: 'Kasun office account',
      bankName: 'Bank of Ceylon',
      branch: 'Colombo',
      accountNumber: 'DEMO-OFFICE-0001',
      accountName: 'Kasun Perera',
      openingBalance: '50000',
    },
    update: {},
  });
  const open = await prisma.bankAccountAssignment.findFirst({ where: { userId: staff.id, unassignedAt: null } });
  if (!open) await prisma.bankAccountAssignment.create({ data: { accountId: office.id, userId: staff.id } });
  console.log('✓ Demo bank accounts (main + office account for demo.staff, opening balance LKR 50,000)');
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
