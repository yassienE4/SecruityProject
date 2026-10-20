CREATE SCHEMA IF NOT EXISTS "public";

CREATE TYPE "AccountStatus" AS ENUM ('INVITED', 'ACTIVE', 'SUSPENDED', 'RECOVERY_HOLD', 'CLOSED');

CREATE TYPE "ScopeType" AS ENUM ('UNIVERSITY', 'ORG_UNIT', 'OFFERING', 'SELF');

CREATE TYPE "RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');

CREATE TABLE "person" (
    "id" UUID NOT NULL,
    "display_name" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "user_account" (
    "id" UUID NOT NULL,
    "person_id" UUID NOT NULL,
    "email_canonical" VARCHAR(254) NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'INVITED',
    "password_hash" TEXT,
    "auth_version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ,

    CONSTRAINT "user_account_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "action_token" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "purpose" VARCHAR(40) NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "consumed_at" TIMESTAMPTZ,

    CONSTRAINT "action_token_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "role" (
    "id" UUID NOT NULL,
    "code" VARCHAR(80) NOT NULL,

    CONSTRAINT "role_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "role_assignment" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "scope_type" "ScopeType" NOT NULL,
    "org_unit_id" UUID,
    "offering_id" UUID,
    "valid_from" TIMESTAMPTZ NOT NULL,
    "valid_until" TIMESTAMPTZ,
    "revoked_at" TIMESTAMPTZ,

    CONSTRAINT "role_assignment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "audit_event" (
    "id" UUID NOT NULL,
    "action" VARCHAR(100) NOT NULL,
    "actor_id" UUID,
    "target_id" UUID,
    "correlation_id" UUID NOT NULL,
    "outcome" VARCHAR(30) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_event_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "outbox_event" (
    "id" UUID NOT NULL,
    "topic" VARCHAR(80) NOT NULL,
    "dedupe_key" VARCHAR(160) NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dispatched_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_event_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_account_person_id_key" ON "user_account"("person_id");

CREATE UNIQUE INDEX "user_account_email_canonical_key" ON "user_account"("email_canonical");

CREATE UNIQUE INDEX "action_token_token_hash_key" ON "action_token"("token_hash");

CREATE INDEX "action_token_user_id_purpose_idx" ON "action_token"("user_id", "purpose");

CREATE UNIQUE INDEX "role_code_key" ON "role"("code");

CREATE INDEX "role_assignment_user_id_revoked_at_idx" ON "role_assignment"("user_id", "revoked_at");

CREATE INDEX "audit_event_created_at_idx" ON "audit_event"("created_at");

CREATE UNIQUE INDEX "outbox_event_dedupe_key_key" ON "outbox_event"("dedupe_key");

CREATE INDEX "outbox_event_dispatched_at_created_at_idx" ON "outbox_event"("dispatched_at", "created_at");

ALTER TABLE "user_account" ADD CONSTRAINT "user_account_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "action_token" ADD CONSTRAINT "action_token_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user_account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "role_assignment" ADD CONSTRAINT "role_assignment_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user_account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "role_assignment" ADD CONSTRAINT "role_assignment_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "role"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE user_account ADD CONSTRAINT account_auth_version_nonnegative CHECK (auth_version >= 0);
ALTER TABLE user_account ADD CONSTRAINT account_email_canonical CHECK (email_canonical = lower(email_canonical));
ALTER TABLE action_token ADD CONSTRAINT action_token_expiry CHECK (expires_at > created_at);
ALTER TABLE action_token ADD CONSTRAINT action_token_purpose CHECK (purpose IN ('INVITATION', 'PASSWORD_RESET', 'ASSISTED_RECOVERY'));
ALTER TABLE role_assignment ADD CONSTRAINT role_assignment_scope_shape CHECK (
  (scope_type IN ('UNIVERSITY', 'SELF') AND org_unit_id IS NULL AND offering_id IS NULL)
  OR (scope_type = 'ORG_UNIT' AND org_unit_id IS NOT NULL AND offering_id IS NULL)
  OR (scope_type = 'OFFERING' AND offering_id IS NOT NULL AND org_unit_id IS NULL)
);
ALTER TABLE role_assignment ADD CONSTRAINT role_assignment_validity CHECK (valid_until IS NULL OR valid_until > valid_from);
CREATE UNIQUE INDEX role_assignment_active_dedup ON role_assignment (user_id, role_id, scope_type, org_unit_id, offering_id) NULLS NOT DISTINCT WHERE revoked_at IS NULL;
CREATE TABLE session (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamptz(6) NOT NULL);
CREATE INDEX session_expire_idx ON session (expire);
CREATE TABLE worker_receipt (
  dedupe_key varchar(160) PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES person(id) ON DELETE RESTRICT,
  completed_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON person, user_account, action_token, role, role_assignment, session TO aegis_api;
GRANT SELECT, INSERT ON audit_event, outbox_event TO aegis_api;
GRANT SELECT ON outbox_event TO aegis_worker;
GRANT UPDATE (dispatched_at) ON outbox_event TO aegis_worker;
GRANT SELECT, INSERT ON worker_receipt TO aegis_worker;
