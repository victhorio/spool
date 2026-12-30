-- Include inside the offline import transaction, before loading the approved
-- UTF-8 manifest as a single body. A successful migration removes this schema.
CREATE SCHEMA spool_artifact_cutover;
CREATE TABLE spool_artifact_cutover.manifest (body text NOT NULL);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_namespace n
        CROSS JOIN LATERAL aclexplode(n.nspacl) acl
        WHERE n.nspname='spool_artifact_cutover' AND acl.grantee<>n.nspowner
    ) OR EXISTS (
        SELECT 1 FROM pg_class c
        CROSS JOIN LATERAL aclexplode(c.relacl) acl
        WHERE c.oid='spool_artifact_cutover.manifest'::regclass AND acl.grantee<>c.relowner
    ) OR EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolcanlogin AND NOT rolsuper AND oid<>current_user::regrole
            AND (pg_has_role(oid,'pg_read_all_data','MEMBER') OR pg_has_role(oid,'pg_write_all_data','MEMBER'))
    ) THEN
        RAISE EXCEPTION 'manifest staging requires owner-only grants' USING ERRCODE = 'P2502';
    END IF;
END;
$$;
