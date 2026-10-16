import type { Db } from '../db';
import { ALL_PERMISSION_KEYS, PERMISSIONS } from './registry';

export * from './registry';

/** Upserts the code-defined permissions into the Permission table. Keys removed from code are left (roles keep history). */
export async function syncPermissions(db: Db): Promise<void> {
  for (const key of ALL_PERMISSION_KEYS) {
    const { label, group } = PERMISSIONS[key];
    await db.permission.upsert({
      where: { key },
      create: { key, label, group },
      update: { label, group },
    });
  }
}
