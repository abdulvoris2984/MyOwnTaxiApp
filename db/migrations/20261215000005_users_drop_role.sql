-- Фаза 4, шаг CONTRACT (ADR 0023): код уже читает и пишет роли только через identity.user_roles,
-- поэтому старая колонка users.role больше не нужна. В production этот шаг выкатывают ОТДЕЛЬНЫМ релизом,
-- когда не осталось ни одного запущенного экземпляра старого кода, читающего users.role.

-- migrate:up
DROP INDEX IF EXISTS identity.users_role_idx;
ALTER TABLE identity.users DROP COLUMN role;

-- migrate:down
ALTER TABLE identity.users ADD COLUMN role text CHECK (role IN ('passenger', 'driver', 'admin'));
UPDATE identity.users u SET role = r.role
FROM (
    SELECT DISTINCT ON (user_id) user_id, role
    FROM identity.user_roles
    ORDER BY user_id, CASE role WHEN 'admin' THEN 1 WHEN 'driver' THEN 2 ELSE 3 END
) r
WHERE r.user_id = u.id;
CREATE INDEX users_role_idx ON identity.users (role);
