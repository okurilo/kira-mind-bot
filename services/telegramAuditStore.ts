import type { DataSource } from 'typeorm';
import { getActiveBotProfile } from '../utils/botIdentity';

export interface TelegramDelivery {
    sender: 'bot' | 'user';
    recipientId: number | string;
    recipientName?: string;
    kind: string;
    body?: string;
    messageId?: number | string;
}

export async function ensureTelegramAuditSchema(db: DataSource, role?: string) {
    await db.query(`CREATE TABLE IF NOT EXISTS telegram_outbound_audit (
        id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
        profile text NOT NULL, sender text NOT NULL CHECK (sender IN ('bot','user')),
        recipient_id text NOT NULL, recipient_name text NOT NULL, kind text NOT NULL,
        body text NOT NULL, message_id text NOT NULL)`);
    await db.query('CREATE INDEX IF NOT EXISTS telegram_audit_history ON telegram_outbound_audit (profile, id DESC)');
    if (role) {
        if (!/^[a-zA-Z0-9_]{1,63}$/.test(role)) throw new Error('Invalid audit role');
        await db.query(`GRANT SELECT, INSERT, DELETE ON telegram_outbound_audit TO "${role}"`);
        await db.query(`GRANT USAGE ON SEQUENCE telegram_outbound_audit_id_seq TO "${role}"`);
    }
}

export async function saveTelegramDelivery(db: DataSource, event: TelegramDelivery) {
    await db.query(`INSERT INTO telegram_outbound_audit
        (profile,sender,recipient_id,recipient_name,kind,body,message_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        getActiveBotProfile(), event.sender, String(event.recipientId), event.recipientName || '',
        event.kind, event.body || '', String(event.messageId ?? ''),
    ]);
}

export async function pruneTelegramAudit(db: DataSource) {
    await db.query("DELETE FROM telegram_outbound_audit WHERE profile=$1 AND created_at < now() - interval '30 days'", [getActiveBotProfile()]);
}
