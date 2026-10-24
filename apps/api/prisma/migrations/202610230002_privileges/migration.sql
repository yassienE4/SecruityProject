CREATE TABLE governance_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL CHECK (version > 0)
);
INSERT INTO governance_policy VALUES (true, 1);

CREATE TABLE governance_bootstrap (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ceremony_id uuid NOT NULL UNIQUE,
  operator_name varchar(120) NOT NULL,
  manifest text NOT NULL CHECK (octet_length(manifest) <= 32768),
  signature text NOT NULL,
  signer_public_key text NOT NULL,
  manifest_sha256 char(64) NOT NULL,
  synthetic_only boolean NOT NULL CHECK (synthetic_only),
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE governance_delegation (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  authority_assignment_id uuid NOT NULL REFERENCES role_assignment(id) ON DELETE RESTRICT,
  family varchar(20) NOT NULL CHECK (family IN ('ACADEMIC','SECURITY','PLATFORM')),
  scope_type "ScopeType" NOT NULL,
  org_unit_id uuid REFERENCES permission_organization(id) ON DELETE RESTRICT,
  offering_id uuid REFERENCES permission_offering(id) ON DELETE RESTRICT,
  can_request boolean NOT NULL DEFAULT true,
  can_approve boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz,
  revoked_at timestamptz,
  CHECK (can_request OR can_approve),
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK ((scope_type = 'UNIVERSITY' AND org_unit_id IS NULL AND offering_id IS NULL)
    OR (scope_type = 'ORG_UNIT' AND org_unit_id IS NOT NULL AND offering_id IS NULL)
    OR (scope_type = 'OFFERING' AND offering_id IS NOT NULL AND org_unit_id IS NULL))
);
CREATE INDEX governance_delegation_user ON governance_delegation(user_id);
CREATE FUNCTION governance_delegation_shape() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM role_assignment assignment JOIN role ON role.id=assignment.role_id
    WHERE assignment.id=NEW.authority_assignment_id AND assignment.user_id=NEW.user_id
    AND role.code=CASE NEW.family WHEN 'ACADEMIC' THEN 'academic_manager' WHEN 'SECURITY' THEN 'security_officer' ELSE 'platform_administrator' END
    AND (assignment.scope_type='UNIVERSITY'
      OR (assignment.scope_type=NEW.scope_type AND assignment.org_unit_id IS NOT DISTINCT FROM NEW.org_unit_id
        AND assignment.offering_id IS NOT DISTINCT FROM NEW.offering_id)
      OR (assignment.scope_type='ORG_UNIT' AND NEW.scope_type='OFFERING' AND EXISTS
        (SELECT 1 FROM permission_offering WHERE id=NEW.offering_id AND org_unit_id=assignment.org_unit_id)))) THEN
    RAISE EXCEPTION 'Delegation exceeds designated authority';
  END IF;
  IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at') THEN
    RAISE EXCEPTION 'Delegation is immutable; revoke and replace';
  END IF;
  IF TG_OP='UPDATE' AND OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'Revocation is irreversible';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER governance_delegation_shape BEFORE INSERT OR UPDATE ON governance_delegation
  FOR EACH ROW EXECUTE FUNCTION governance_delegation_shape();

CREATE TABLE privilege_request (
  id uuid PRIMARY KEY,
  requester_user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  target_user_id uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  role_code varchar(80) NOT NULL REFERENCES role(code) ON DELETE RESTRICT ON UPDATE RESTRICT CHECK (role_code IN ('instructor','teaching_assistant','course_coordinator','academic_manager','content_officer','registrar','student_support','security_officer','auditor','designated_authority','platform_administrator')),
  scope_type "ScopeType" NOT NULL,
  org_unit_id uuid REFERENCES permission_organization(id) ON DELETE RESTRICT,
  offering_id uuid REFERENCES permission_offering(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  policy_version integer NOT NULL CHECK (policy_version > 0),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','DENIED')),
  decided_by uuid REFERENCES user_account(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  assignment_id uuid UNIQUE REFERENCES role_assignment(id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK ((scope_type='UNIVERSITY' AND org_unit_id IS NULL AND offering_id IS NULL)
    OR (scope_type='ORG_UNIT' AND org_unit_id IS NOT NULL AND offering_id IS NULL)
    OR (scope_type='OFFERING' AND offering_id IS NOT NULL AND org_unit_id IS NULL)),
  CHECK ((status='PENDING' AND version=0 AND decided_by IS NULL AND decided_at IS NULL AND assignment_id IS NULL)
    OR (status='DENIED' AND version=1 AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND assignment_id IS NULL)
    OR (status='APPROVED' AND version=1 AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND assignment_id IS NOT NULL))
);
CREATE INDEX privilege_request_requester ON privilege_request(requester_user_id,created_at);
CREATE FUNCTION privilege_request_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Privilege request history cannot be deleted'; END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['status','version','decided_by','decided_at','assignment_id'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','version','decided_by','decided_at','assignment_id']) OR OLD.status<>'PENDING') THEN
    RAISE EXCEPTION 'Privilege request payload and final decisions are immutable';
  END IF;
  IF EXISTS (SELECT 1 FROM user_account requester JOIN user_account target ON target.id=NEW.target_user_id
    WHERE requester.id=NEW.requester_user_id AND requester.person_id=target.person_id) THEN
    RAISE EXCEPTION 'Self grant is forbidden';
  END IF;
  IF NEW.decided_by IS NOT NULL AND EXISTS (SELECT 1 FROM user_account approver JOIN user_account other
    ON other.id IN (NEW.requester_user_id,NEW.target_user_id)
    WHERE approver.id=NEW.decided_by AND approver.person_id=other.person_id) THEN
    RAISE EXCEPTION 'Independent person required';
  END IF;
  IF NEW.assignment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM role_assignment assignment JOIN role ON role.id=assignment.role_id
    WHERE assignment.id=NEW.assignment_id AND assignment.user_id=NEW.target_user_id AND role.code=NEW.role_code
    AND assignment.scope_type=NEW.scope_type AND assignment.org_unit_id IS NOT DISTINCT FROM NEW.org_unit_id
    AND assignment.offering_id IS NOT DISTINCT FROM NEW.offering_id) THEN
    RAISE EXCEPTION 'Grant must match immutable payload';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER privilege_request_immutable BEFORE INSERT OR UPDATE OR DELETE ON privilege_request
  FOR EACH ROW EXECUTE FUNCTION privilege_request_immutable();

CREATE FUNCTION governance_bootstrap_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Bootstrap provenance is immutable and cannot be re-enabled'; END $$;
CREATE TRIGGER governance_bootstrap_immutable BEFORE UPDATE OR DELETE ON governance_bootstrap
  FOR EACH ROW EXECUTE FUNCTION governance_bootstrap_immutable();

GRANT SELECT ON governance_policy, governance_delegation, governance_bootstrap, privilege_request TO aegis_api;
GRANT INSERT ON privilege_request, permission_grant TO aegis_api;
GRANT UPDATE (status,version,decided_by,decided_at,assignment_id) ON privilege_request TO aegis_api;

CREATE FUNCTION governance_lock() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  LOCK TABLE public.user_account, public.mfa_challenge, public.totp_factor, public.role,
    public.role_assignment, public.permission_grant, public.permission_offering, public.permission_relationship,
    public.governance_policy, public.governance_delegation, public.privilege_request
    IN SHARE ROW EXCLUSIVE MODE;
END $$;
REVOKE ALL ON FUNCTION governance_lock() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION governance_lock() TO aegis_api;
