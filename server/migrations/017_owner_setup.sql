-- A completed setup stays closed even if the owner is deactivated or removed.
CREATE TABLE owner_setup (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  completed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO owner_setup(singleton)
SELECT true WHERE EXISTS (SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE r.is_owner);
