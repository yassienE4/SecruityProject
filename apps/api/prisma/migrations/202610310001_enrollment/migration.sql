-- A person holds at most one live relationship of a given kind per offering. Revoked rows
-- stay behind as history, so withdrawing and re-enrolling creates a new row instead of
-- resurrecting an expired one. This mirrors role_assignment_active_dedup and is the rule the
-- permissions predicate already assumed when it filtered on revoked_at IS NULL.
CREATE UNIQUE INDEX permission_relationship_active
  ON permission_relationship(person_id, offering_id, kind)
  WHERE revoked_at IS NULL;

-- Membership rows carry the stable person identity as well as the account, so a composite
-- foreign key can refuse to pair an account with somebody else's person.
CREATE UNIQUE INDEX user_account_id_person_key ON user_account(id, person_id);

-- Membership rows must point at a relationship that belongs to the very same person and
-- offering, so a row can never bind one person's relationship to another offering. The
-- unique column set is also the target of the composite foreign keys below.
ALTER TABLE permission_relationship
  ADD CONSTRAINT permission_relationship_identity UNIQUE (id, person_id, offering_id);

-- Student membership of one term-specific offering. The authorization projection
-- (permission_relationship kind ENROLLMENT) is created and revoked by the guard below in the
-- same statement, so domain state and membership authority cannot drift apart, and a caller
-- cannot widen access by writing one side without the other.
CREATE TABLE enrollment (
  id uuid PRIMARY KEY,
  relationship_id uuid NOT NULL UNIQUE,
  offering_id uuid NOT NULL REFERENCES offering(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL,
  person_id uuid NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ENROLLED' CHECK (status IN ('ENROLLED', 'WITHDRAWN')),
  enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  changed_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  FOREIGN KEY (relationship_id, person_id, offering_id)
    REFERENCES permission_relationship(id, person_id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id, person_id) REFERENCES user_account(id, person_id) ON DELETE RESTRICT,
  CHECK ((status = 'WITHDRAWN') = (withdrawn_at IS NOT NULL))
);
-- Only live rows are unique: a repeat enrolment after withdrawal is a separate historical row.
CREATE UNIQUE INDEX enrollment_active_membership ON enrollment(offering_id, user_id) WHERE status = 'ENROLLED';
CREATE INDEX enrollment_offering_status ON enrollment(offering_id, status);
CREATE INDEX enrollment_person ON enrollment(person_id);

-- Teaching duty on one term-specific offering. The duty names the staff role the person must
-- already hold; it never grants that role or its scope itself.
CREATE TABLE teaching_assignment (
  id uuid PRIMARY KEY,
  relationship_id uuid NOT NULL UNIQUE,
  offering_id uuid NOT NULL REFERENCES offering(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL,
  person_id uuid NOT NULL,
  duty varchar(32) NOT NULL CHECK (duty IN ('INSTRUCTOR', 'TEACHING_ASSISTANT', 'COORDINATOR')),
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  changed_by uuid NOT NULL REFERENCES user_account(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  FOREIGN KEY (relationship_id, person_id, offering_id)
    REFERENCES permission_relationship(id, person_id, offering_id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id, person_id) REFERENCES user_account(id, person_id) ON DELETE RESTRICT
);
-- One live duty per person and offering; a duty change is a revocation plus a new assignment,
-- which is why history is preserved rather than overwritten.
CREATE UNIQUE INDEX teaching_assignment_active ON teaching_assignment(offering_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX teaching_assignment_offering ON teaching_assignment(offering_id, revoked_at);
CREATE INDEX teaching_assignment_person ON teaching_assignment(person_id);

-- Membership identity in the authorization projection is immutable, and the relationship kind
-- cannot be moved out from under a membership row that already depends on it. Without this, a
-- single UPDATE could turn a student relationship into a teaching one without touching the
-- academic record at all.
CREATE FUNCTION permission_relationship_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.person_id, NEW.offering_id) IS DISTINCT FROM (OLD.person_id, OLD.offering_id) THEN
      RAISE EXCEPTION 'Membership relationship identity is immutable';
    END IF;
    IF NEW.kind IS DISTINCT FROM OLD.kind AND (
      EXISTS (SELECT 1 FROM enrollment WHERE relationship_id = OLD.id)
      OR EXISTS (SELECT 1 FROM teaching_assignment WHERE relationship_id = OLD.id)
    ) THEN
      RAISE EXCEPTION 'Membership relationship kind is bound to an academic record';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER permission_relationship_identity_guard BEFORE UPDATE ON permission_relationship
  FOR EACH ROW EXECUTE FUNCTION permission_relationship_identity_guard();

-- The guards run as their owner so the application role never needs INSERT/UPDATE on
-- permission_relationship: membership authority is only ever written by this trigger pair,
-- in the same statement as the academic record it belongs to.
CREATE FUNCTION enrollment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Enrollment history cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ENROLLED' OR NEW.withdrawn_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new enrollment starts enrolled and is not withdrawn';
    END IF;
    IF EXISTS (SELECT 1 FROM permission_relationship WHERE id = NEW.relationship_id) THEN
      RAISE EXCEPTION 'Membership relationship is already bound to another record';
    END IF;
    -- offering_guard keeps offering.id equal to permission_offering.id, so this row can never
    -- join a membership from another offering.
    INSERT INTO permission_relationship(id, person_id, offering_id, kind, valid_from)
      VALUES (NEW.relationship_id, NEW.person_id, NEW.offering_id, 'ENROLLMENT', NEW.enrolled_at);
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.relationship_id, NEW.offering_id, NEW.user_id, NEW.person_id, NEW.enrolled_at)
    IS DISTINCT FROM (OLD.id, OLD.relationship_id, OLD.offering_id, OLD.user_id, OLD.person_id, OLD.enrolled_at) THEN
    RAISE EXCEPTION 'Enrollment identity is immutable';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (OLD.status = 'ENROLLED' AND NEW.status = 'WITHDRAWN') THEN
      RAISE EXCEPTION 'Invalid enrollment transition % -> %', OLD.status, NEW.status;
    END IF;
    NEW.withdrawn_at := clock_timestamp();
    -- Withdrawal revokes the matching membership authority in the same statement, so the very
    -- next protected request already fails without waiting for a session to expire.
    UPDATE permission_relationship SET revoked_at = NEW.withdrawn_at
      WHERE id = NEW.relationship_id AND revoked_at IS NULL;
  ELSIF NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at THEN
    RAISE EXCEPTION 'Only withdrawal sets the withdrawal instant';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER enrollment_guard BEFORE INSERT OR UPDATE OR DELETE ON enrollment
  FOR EACH ROW EXECUTE FUNCTION enrollment_guard();

CREATE FUNCTION teaching_assignment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Teaching assignment history cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new teaching assignment starts live';
    END IF;
    IF EXISTS (SELECT 1 FROM permission_relationship WHERE id = NEW.relationship_id) THEN
      RAISE EXCEPTION 'Membership relationship is already bound to another record';
    END IF;
    INSERT INTO permission_relationship(id, person_id, offering_id, kind, valid_from)
      VALUES (NEW.relationship_id, NEW.person_id, NEW.offering_id, 'TEACHING', NEW.assigned_at);
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.relationship_id, NEW.offering_id, NEW.user_id, NEW.person_id, NEW.duty, NEW.assigned_at)
    IS DISTINCT FROM (OLD.id, OLD.relationship_id, OLD.offering_id, OLD.user_id, OLD.person_id, OLD.duty, OLD.assigned_at) THEN
    RAISE EXCEPTION 'Teaching assignment identity and duty are immutable';
  END IF;
  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    IF OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Teaching assignment is already revoked';
    END IF;
    NEW.revoked_at := clock_timestamp();
    UPDATE permission_relationship SET revoked_at = NEW.revoked_at
      WHERE id = NEW.relationship_id AND revoked_at IS NULL;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER teaching_assignment_guard BEFORE INSERT OR UPDATE OR DELETE ON teaching_assignment
  FOR EACH ROW EXECUTE FUNCTION teaching_assignment_guard();

GRANT SELECT, INSERT ON enrollment, teaching_assignment TO aegis_api;
GRANT UPDATE (status, withdrawn_at, changed_by, version) ON enrollment TO aegis_api;
GRANT UPDATE (revoked_at, changed_by, version) ON teaching_assignment TO aegis_api;
