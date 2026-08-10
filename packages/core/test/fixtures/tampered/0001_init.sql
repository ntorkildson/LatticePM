-- Fixture for the migration-checksum guard test.
--
-- Same filename as the real 0001, different contents. The runner must notice that a migration
-- it has already applied no longer matches what is on disk, and refuse rather than silently
-- leaving environments diverged.
SELECT 1;
