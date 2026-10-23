DROP INDEX user_account_person_id_key;
CREATE INDEX user_account_person_id_idx ON user_account(person_id);

CREATE TABLE permission_organization (
  id uuid PRIMARY KEY,
  label varchar(120) NOT NULL
);
CREATE TABLE permission_offering (
  id uuid PRIMARY KEY,
  org_unit_id uuid NOT NULL REFERENCES permission_organization(id) ON DELETE RESTRICT,
  UNIQUE (id, org_unit_id)
);
ALTER TABLE role_assignment ADD FOREIGN KEY (org_unit_id) REFERENCES permission_organization(id) ON DELETE RESTRICT;
ALTER TABLE role_assignment ADD FOREIGN KEY (offering_id) REFERENCES permission_offering(id) ON DELETE RESTRICT;

CREATE TABLE permission_grant (
  id uuid PRIMARY KEY,
  assignment_id uuid NOT NULL REFERENCES role_assignment(id) ON DELETE RESTRICT,
  action varchar(80) NOT NULL CHECK (action ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$'),
  resource_kind varchar(40) NOT NULL CHECK (resource_kind ~ '^[a-z][a-z_]*$'),
  valid_from timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  valid_until timestamptz,
  revoked_at timestamptz,
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE INDEX permission_grant_assignment ON permission_grant(assignment_id, action, resource_kind);
CREATE UNIQUE INDEX permission_grant_active ON permission_grant(assignment_id, action, resource_kind) WHERE revoked_at IS NULL;

CREATE TABLE permission_organization_scope (
  grant_id uuid NOT NULL REFERENCES permission_grant(id) ON DELETE RESTRICT,
  org_unit_id uuid NOT NULL REFERENCES permission_organization(id) ON DELETE RESTRICT,
  PRIMARY KEY (grant_id, org_unit_id)
);
CREATE TABLE permission_relationship (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES person(id) ON DELETE RESTRICT,
  offering_id uuid NOT NULL REFERENCES permission_offering(id) ON DELETE RESTRICT,
  kind varchar(20) NOT NULL CHECK (kind IN ('ENROLLMENT', 'TEACHING', 'CONTENT')),
  valid_from timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  valid_until timestamptz,
  revoked_at timestamptz,
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE INDEX permission_relationship_lookup ON permission_relationship(person_id, offering_id, kind);
CREATE TABLE permission_resource (
  id uuid PRIMARY KEY,
  offering_id uuid NOT NULL REFERENCES permission_offering(id) ON DELETE RESTRICT,
  owner_person_id uuid REFERENCES person(id) ON DELETE RESTRICT,
  kind varchar(20) NOT NULL CHECK (kind IN ('learning', 'grade', 'attempt')),
  label varchar(120) NOT NULL,
  published boolean NOT NULL DEFAULT false,
  clean boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  CHECK (kind = 'learning' OR owner_person_id IS NOT NULL)
);
CREATE INDEX permission_resource_offering ON permission_resource(offering_id, kind, id);
GRANT SELECT ON permission_organization, permission_offering, permission_grant,
  permission_organization_scope, permission_relationship, permission_resource TO aegis_api;
GRANT UPDATE (label, version) ON permission_resource TO aegis_api;
GRANT UPDATE (revoked_at) ON permission_grant TO aegis_api;

CREATE FUNCTION permission_offering_no_move() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_unit_id <> OLD.org_unit_id THEN
    RAISE EXCEPTION 'Offering organization moves require explicit scope reconciliation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER permission_offering_no_move BEFORE UPDATE ON permission_offering
FOR EACH ROW EXECUTE FUNCTION permission_offering_no_move();

CREATE FUNCTION permission_relationship_lock_person() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE person_key uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.person_id::text, 0));
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(OLD.person_id::text, 0));
  ELSE
    FOR person_key IN SELECT DISTINCT identity FROM unnest(ARRAY[OLD.person_id, NEW.person_id]) AS identity ORDER BY identity LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(person_key::text, 0));
    END LOOP;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER permission_relationship_lock_person BEFORE INSERT OR UPDATE OR DELETE ON permission_relationship
FOR EACH ROW EXECUTE FUNCTION permission_relationship_lock_person();

CREATE FUNCTION permission_scope_lock_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.grant_id, NEW.org_unit_id) IS DISTINCT FROM (OLD.grant_id, OLD.org_unit_id) THEN
    RAISE EXCEPTION 'Replace explicit organization scope rows rather than reassigning them';
  END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM id FROM permission_grant WHERE id = OLD.grant_id FOR UPDATE;
    RETURN OLD;
  END IF;
  PERFORM id FROM permission_grant WHERE id = NEW.grant_id FOR UPDATE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER permission_scope_lock_grant BEFORE INSERT OR UPDATE OR DELETE ON permission_organization_scope
FOR EACH ROW EXECUTE FUNCTION permission_scope_lock_grant();
