-- A sponsor lead grant may target its canonical consortium sponsorship.
-- Keep the existing event sponsorship and other context checks intact.

DROP TRIGGER validate_permission_grant_context_insert;
CREATE TRIGGER validate_permission_grant_context_insert
BEFORE INSERT ON permission_grants
FOR EACH ROW
WHEN (NEW.context_type IS NULL AND NEW.context_id IS NOT NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_id IS NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_type NOT IN ('event', 'group', 'organization', 'event_sponsor'))
  OR (NEW.context_type = 'event' AND NOT EXISTS (SELECT 1 FROM events WHERE id = NEW.context_id))
  OR (NEW.context_type = 'group' AND NOT EXISTS (SELECT 1 FROM groups WHERE id = NEW.context_id))
  OR (NEW.context_type = 'organization' AND NOT EXISTS (SELECT 1 FROM members WHERE id = NEW.context_id))
  OR (NEW.context_type = 'event_sponsor' AND NOT EXISTS (SELECT 1 FROM sponsorships WHERE id = NEW.context_id AND ((sponsor_type = 'event' AND event_id IS NOT NULL) OR (sponsor_type = 'consortium' AND event_id IS NULL))))
BEGIN
  SELECT RAISE(ABORT, 'PERMISSION_GRANT_CONTEXT_INVALID');
END;

DROP TRIGGER validate_permission_grant_context_update;
CREATE TRIGGER validate_permission_grant_context_update
BEFORE UPDATE OF context_type, context_id ON permission_grants
FOR EACH ROW
WHEN (NEW.context_type IS NULL AND NEW.context_id IS NOT NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_id IS NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_type NOT IN ('event', 'group', 'organization', 'event_sponsor'))
  OR (NEW.context_type = 'event' AND NOT EXISTS (SELECT 1 FROM events WHERE id = NEW.context_id))
  OR (NEW.context_type = 'group' AND NOT EXISTS (SELECT 1 FROM groups WHERE id = NEW.context_id))
  OR (NEW.context_type = 'organization' AND NOT EXISTS (SELECT 1 FROM members WHERE id = NEW.context_id))
  OR (NEW.context_type = 'event_sponsor' AND NOT EXISTS (SELECT 1 FROM sponsorships WHERE id = NEW.context_id AND ((sponsor_type = 'event' AND event_id IS NOT NULL) OR (sponsor_type = 'consortium' AND event_id IS NULL))))
BEGIN
  SELECT RAISE(ABORT, 'PERMISSION_GRANT_CONTEXT_INVALID');
END;

DROP TRIGGER validate_user_role_context_insert;
CREATE TRIGGER validate_user_role_context_insert
BEFORE INSERT ON user_roles
FOR EACH ROW
WHEN (NEW.context_type IS NULL AND NEW.context_id IS NOT NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_id IS NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_type NOT IN ('event', 'group', 'organization', 'event_sponsor'))
  OR (NEW.context_type = 'event' AND NOT EXISTS (SELECT 1 FROM events WHERE id = NEW.context_id))
  OR (NEW.context_type = 'group' AND NOT EXISTS (SELECT 1 FROM groups WHERE id = NEW.context_id))
  OR (NEW.context_type = 'organization' AND NOT EXISTS (SELECT 1 FROM members WHERE id = NEW.context_id))
  OR (NEW.context_type = 'event_sponsor' AND NOT EXISTS (SELECT 1 FROM sponsorships WHERE id = NEW.context_id AND ((sponsor_type = 'event' AND event_id IS NOT NULL) OR (sponsor_type = 'consortium' AND event_id IS NULL))))
  OR (
    NEW.revoked_at IS NULL
    AND NEW.role_id IN ('role-group_lead', 'role-group_deputy_lead')
    AND (
      NEW.context_type <> 'group'
      OR NEW.identity_id IS NULL
      OR NEW.member_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM group_memberships membership
         WHERE membership.group_id = NEW.context_id
           AND membership.user_id = NEW.user_id
           AND membership.identity_id = NEW.identity_id
           AND membership.member_id = NEW.member_id
           AND membership.left_at IS NULL
      )
    )
  )
  OR (
    (NEW.identity_id IS NOT NULL OR NEW.member_id IS NOT NULL)
    AND NOT (NEW.context_type = 'group' AND NEW.role_id IN ('role-group_lead', 'role-group_deputy_lead'))
    AND NOT (NEW.context_type = 'organization' AND NEW.role_id IN ('role-primary_contact', 'role-secondary_contact'))
  )
BEGIN
  SELECT RAISE(ABORT, 'USER_ROLE_CONTEXT_INVALID');
END;

DROP TRIGGER validate_user_role_context_update;
CREATE TRIGGER validate_user_role_context_update
BEFORE UPDATE OF user_id, role_id, context_type, context_id, identity_id, member_id, revoked_at ON user_roles
FOR EACH ROW
WHEN (NEW.context_type IS NULL AND NEW.context_id IS NOT NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_id IS NULL)
  OR (NEW.context_type IS NOT NULL AND NEW.context_type NOT IN ('event', 'group', 'organization', 'event_sponsor'))
  OR (NEW.context_type = 'event' AND NOT EXISTS (SELECT 1 FROM events WHERE id = NEW.context_id))
  OR (NEW.context_type = 'group' AND NOT EXISTS (SELECT 1 FROM groups WHERE id = NEW.context_id))
  OR (NEW.context_type = 'organization' AND NOT EXISTS (SELECT 1 FROM members WHERE id = NEW.context_id))
  OR (NEW.context_type = 'event_sponsor' AND NOT EXISTS (SELECT 1 FROM sponsorships WHERE id = NEW.context_id AND ((sponsor_type = 'event' AND event_id IS NOT NULL) OR (sponsor_type = 'consortium' AND event_id IS NULL))))
  OR (
    NEW.revoked_at IS NULL
    AND NEW.role_id IN ('role-group_lead', 'role-group_deputy_lead')
    AND (
      NEW.context_type <> 'group'
      OR NEW.identity_id IS NULL
      OR NEW.member_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM group_memberships membership
         WHERE membership.group_id = NEW.context_id
           AND membership.user_id = NEW.user_id
           AND membership.identity_id = NEW.identity_id
           AND membership.member_id = NEW.member_id
           AND membership.left_at IS NULL
      )
    )
  )
  OR (
    (NEW.identity_id IS NOT NULL OR NEW.member_id IS NOT NULL)
    AND NOT (NEW.context_type = 'group' AND NEW.role_id IN ('role-group_lead', 'role-group_deputy_lead'))
    AND NOT (NEW.context_type = 'organization' AND NEW.role_id IN ('role-primary_contact', 'role-secondary_contact'))
  )
BEGIN
  SELECT RAISE(ABORT, 'USER_ROLE_CONTEXT_INVALID');
END;
