-- SRS v3 catalog amendment (2026-12-05): `grade.approve` for academic_manager
-- and course_coordinator (M03-03) and `security.events.read` for
-- platform_administrator (M10-02).
--
-- Grants are minted from the reviewed catalog when a privilege is approved, so
-- assignments approved before this amendment lack the new actions. This
-- backfill gives each *live* assignment of those roles exactly the new action,
-- with the same validity window and the same explicit organization scope rows
-- as a grant it already holds, so nothing is widened or extended beyond what
-- was approved. Revoked or expired assignments are left alone. Each inserted
-- grant is recorded in the audit trail.

CREATE TEMP TABLE catalog_backfill AS
WITH wanted(role_code, action, resource_kind) AS (
  VALUES ('academic_manager', 'grade.approve', 'grade'),
         ('course_coordinator', 'grade.approve', 'grade'),
         ('platform_administrator', 'security.events.read', 'governance')
), live AS (
  SELECT assignment.id AS assignment_id, wanted.action, wanted.resource_kind,
    (SELECT sibling.id FROM permission_grant sibling
      WHERE sibling.assignment_id = assignment.id AND sibling.revoked_at IS NULL
      ORDER BY sibling.valid_until NULLS LAST, sibling.id LIMIT 1) AS template_id
  FROM role_assignment assignment
  JOIN role ON role.id = assignment.role_id
  JOIN wanted ON wanted.role_code = role.code
  WHERE assignment.revoked_at IS NULL
  AND (assignment.valid_until IS NULL OR assignment.valid_until > clock_timestamp())
  AND NOT EXISTS (
    SELECT 1 FROM permission_grant existing
    WHERE existing.assignment_id = assignment.id
    AND existing.action = wanted.action
    AND existing.resource_kind = wanted.resource_kind
    AND existing.revoked_at IS NULL)
)
SELECT gen_random_uuid() AS id, live.assignment_id, live.action,
  live.resource_kind, live.template_id, template.valid_from, template.valid_until
FROM live JOIN permission_grant template ON template.id = live.template_id
WHERE template.valid_until IS NULL OR template.valid_until > clock_timestamp();

INSERT INTO permission_grant (id, assignment_id, action, resource_kind, valid_from, valid_until)
SELECT id, assignment_id, action, resource_kind, valid_from, valid_until
FROM catalog_backfill;

INSERT INTO permission_organization_scope (grant_id, org_unit_id)
SELECT backfill.id, scope.org_unit_id
FROM catalog_backfill backfill
JOIN permission_organization_scope scope ON scope.grant_id = backfill.template_id;

INSERT INTO audit_event (id, action, target_id, correlation_id, outcome)
SELECT gen_random_uuid(), 'catalog.amendment.backfilled', id, gen_random_uuid(), 'success'
FROM catalog_backfill;

DROP TABLE catalog_backfill;
