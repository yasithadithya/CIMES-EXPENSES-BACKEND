-- Defaults for transfers (separate migration: new enum values can only be used once committed).

-- Category used automatically for transfers.
INSERT INTO "ExpenseCategory" ("id", "code", "name", "appliesTo", "kind", "isActive", "sortOrder", "createdAt", "updatedAt")
VALUES (gen_random_uuid(), 'TRF', 'Account transfer', 'GENERAL', 'TRANSFER', true, 145, NOW(), NOW())
ON CONFLICT ("code") DO NOTHING;

-- Director approval for transfers, unless a transfer rule already exists.
WITH director AS (SELECT "id" FROM "Role" WHERE "name" = 'Director' LIMIT 1),
rule AS (
  INSERT INTO "ApprovalRule" ("id", "name", "requestType", "scope", "minAmount", "maxAmount", "priority", "isActive", "createdAt", "updatedAt")
  SELECT gen_random_uuid(), 'Account transfers', 'TRANSFER', 'ANY', 0, NULL, 0, true, NOW(), NOW()
  WHERE EXISTS (SELECT 1 FROM director)
    AND NOT EXISTS (SELECT 1 FROM "ApprovalRule" WHERE "requestType" = 'TRANSFER')
  RETURNING "id"
)
INSERT INTO "ApprovalRuleLevel" ("id", "ruleId", "levelNo", "approverType", "roleId", "label")
SELECT gen_random_uuid(), rule."id", 1, 'ROLE', director."id", 'Director' FROM rule, director;
