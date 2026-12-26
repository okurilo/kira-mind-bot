-- Standalone KIRA_DATABASE_SYNC=false. Run as database owner.
-- If the runtime role is different, grant SELECT, INSERT, DELETE on the table
-- and USAGE on telegram_outbound_audit_id_seq to that role.
BEGIN;
CREATE TABLE IF NOT EXISTS telegram_outbound_audit (
    id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
    profile text NOT NULL, sender text NOT NULL CHECK (sender IN ('bot','user')),
    recipient_id text NOT NULL, recipient_name text NOT NULL, kind text NOT NULL,
    body text NOT NULL, message_id text NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_audit_history ON telegram_outbound_audit (profile, id DESC);
COMMIT;
