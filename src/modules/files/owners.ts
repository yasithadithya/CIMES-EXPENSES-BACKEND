import type { AuthContext } from '../../core/auth';
import type { FileKind } from '@prisma/client';

/**
 * Modules that own files (e.g. EXPENSE, PAYMENT) register an access policy here,
 * so the core files module never imports domain code.
 */
export interface FileOwnerPolicy {
  /** File kinds this owner accepts. */
  kinds: FileKind[];
  /** May the caller upload a file that will be attached to this owner type (ownerId may not exist yet)? */
  canUpload(auth: AuthContext): boolean;
  /** May the caller view files of this owner entity? */
  canView(auth: AuthContext, ownerId: string): Promise<boolean>;
}

const policies = new Map<string, FileOwnerPolicy>();

export function registerFileOwner(ownerType: string, policy: FileOwnerPolicy): void {
  policies.set(ownerType, policy);
}

export function ownerPolicy(ownerType: string): FileOwnerPolicy | undefined {
  return policies.get(ownerType);
}

export function registeredOwnerTypes(): string[] {
  return [...policies.keys()];
}
