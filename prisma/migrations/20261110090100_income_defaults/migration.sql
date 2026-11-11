-- Defaults for project income and automatic bank charges (separate migration: new enum values can only
-- be used once committed).

-- Income categories (offered when recording project income).
INSERT INTO "ExpenseCategory" ("id", "code", "name", "appliesTo", "kind", "isActive", "sortOrder", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid(), 'INC-INV', 'Invoice payment', 'PROJECT', 'INCOME', true, 150, NOW(), NOW()),
  (gen_random_uuid(), 'INC-ADV', 'Advance', 'PROJECT', 'INCOME', true, 160, NOW(), NOW()),
  (gen_random_uuid(), 'INC-OTH', 'Other income', 'PROJECT', 'INCOME', true, 170, NOW(), NOW())
ON CONFLICT ("code") DO NOTHING;

-- Category used for automatic bank charges on payments and transfers.
INSERT INTO "ExpenseCategory" ("id", "code", "name", "appliesTo", "kind", "isActive", "sortOrder", "createdAt", "updatedAt")
VALUES (gen_random_uuid(), 'ADJ-CHG', 'Bank charges', 'GENERAL', 'ADJUSTMENT', true, 110, NOW(), NOW())
ON CONFLICT ("code") DO NOTHING;

-- Director approval for project income, unless an income rule already exists.
WITH director AS (SELECT "id" FROM "Role" WHERE "name" = 'Director' LIMIT 1),
rule AS (
  INSERT INTO "ApprovalRule" ("id", "name", "requestType", "scope", "minAmount", "maxAmount", "priority", "isActive", "createdAt", "updatedAt")
  SELECT gen_random_uuid(), 'Project income', 'INCOME', 'ANY', 0, NULL, 0, true, NOW(), NOW()
  WHERE EXISTS (SELECT 1 FROM director)
    AND NOT EXISTS (SELECT 1 FROM "ApprovalRule" WHERE "requestType" = 'INCOME')
  RETURNING "id"
)
INSERT INTO "ApprovalRuleLevel" ("id", "ruleId", "levelNo", "approverType", "roleId", "label")
SELECT gen_random_uuid(), rule."id", 1, 'ROLE', director."id", 'Director' FROM rule, director;
