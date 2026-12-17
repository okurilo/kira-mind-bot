import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { scopedBotKey } from '../utils/botIdentity';

export type GroupCursor = { seen: number; reviewedAt: number };
type Checkpoint = { at: number; epoch?: number; selectionEpoch?: number; entries: [number, GroupCursor][] };
const checkpointKey = (owner: number) => scopedBotKey(`group-summary:checkpoint:${owner}`);

export async function restoreGroupCursors(owner: number, now: number, epoch?: number, selectionEpoch?: number) {
    const row = await AppDataSource.getRepository(BotSettingEntity).findOneBy({ key: checkpointKey(owner) });
    if (!row) return [];
    const saved: Checkpoint = JSON.parse(row.value);
    // Never replay an old backlog or bridge a change of access.
    if (saved.epoch !== epoch || saved.selectionEpoch !== selectionEpoch || now < saved.at || now - saved.at > 6 * 3600000) return [];
    return saved.entries.filter(([id, c]) => Number.isSafeInteger(id) && id < 0 && Number.isSafeInteger(c.seen) && c.seen > 0);
}

export async function saveGroupCursors(owner: number, state: Checkpoint) {
    await AppDataSource.getRepository(BotSettingEntity).upsert({
        key: checkpointKey(owner), value: JSON.stringify(state),
    }, ['key']);
}

// Reserve before inference, including failed attempts. Mode changes cannot reset the daily allowance.
export async function reserveGroupReview(owner: number, id: number, latest: number, now: number, urgent: boolean) {
    const key = scopedBotKey(`group-summary:budget:${owner}`);
    const day = Math.floor(now / 86_400_000);
    return AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const repo = manager.getRepository(BotSettingEntity);
        const row = await repo.findOneBy({ key });
        const saved = row && JSON.parse(row.value);
        const attempts: string[] = saved?.day === day ? saved.attempts : [];
        const token = `${id}:${latest}`;
        if (attempts.includes(token) || attempts.length >= (urgent ? 16 : 12)) return false;
        attempts.push(token);
        await repo.upsert({ key, value: JSON.stringify({ day, attempts }) }, ['key']);
        return true;
    });
}
