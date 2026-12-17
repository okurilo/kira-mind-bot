import { interestsKey, deliveryKey } from './groupPreferences';
import { createHash } from 'node:crypto';
import { In } from 'typeorm';
import { backgroundFeatureSettingKey, defaultBackgroundFeatureEnabled } from '../ai/backgroundFeatures';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { scopedBotKey } from '../utils/botIdentity';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { cacheBackgroundFeaturePreferences } from './backgroundFeatureService';
import { initTelegramClient, isCurrentTelegramClient } from './telegram';

export type GroupSummaryMode = 'off' | 'selected' | 'all' | 'smart';
export interface GroupSummarySettings {
    mode: GroupSummaryMode;
    ids: number[];
    epoch?: number;
    selectionEpoch?: number;
    excluded?: number[];
    interests?: Record<string, number>;
    feedback?: Record<string, number>;
}
const excludedKey = (owner: number) => scopedBotKey(`group-summary:excluded:${owner}`);
const feedbackKey = (owner: number) => scopedBotKey(`group-summary:feedback:${owner}`);
const modeKey = (owner: number) => scopedBotKey(`group-summary:mode:${owner}`);
const idsKey = (owner: number) => scopedBotKey(`group-summary:ids:${owner}`);
const validId = (id: unknown): id is number => Number.isSafeInteger(id) && Number(id) < 0;

function parseIds(row: BotSettingEntity | null): number[] {
    const ids = row ? JSON.parse(row.value) : [];
    if (!Array.isArray(ids) || !ids.every(validId)) throw Error('Invalid group selection');
    return [...new Set<number>(ids)];
}

export async function getGroupSummarySettings(owner: number): Promise<GroupSummarySettings> {
    const flag = backgroundFeatureSettingKey('chatGroupTracking');
    const reading = backgroundFeatureSettingKey('telegramReading');
    const rows = await AppDataSource.getRepository(BotSettingEntity).findBy({
        key: In([flag, reading, 'BUDGET_MODE', modeKey(owner), idsKey(owner), excludedKey(owner), feedbackKey(owner), interestsKey(owner)]),
    });
    const data = new Map(rows.map(row => [row.key, row]));
    const toggle = data.get(flag);
    const enabled = toggle ? toggle.value === 'true' : defaultBackgroundFeatureEnabled('chatGroupTracking', process.env);
    const scope = data.get(modeKey(owner));
    // Both rows are written in one PostgreSQL statement with the same transaction timestamp.
    // Generic API/admin/preset writes cannot grant or revive permission to follow every group.
    const mode = (scope?.value === 'all' || scope?.value === 'smart') && toggle &&
        scope.updatedAt.getTime() === toggle.updatedAt.getTime() ? scope.value : 'selected';
    const epoch = Math.max(...[flag, reading, 'BUDGET_MODE'].map(key => data.get(key)?.updatedAt.getTime() ?? 0));
    return {
        mode: enabled ? mode : 'off', ids: parseIds(data.get(idsKey(owner)) ?? null), epoch,
        selectionEpoch: Math.max(...[idsKey(owner), excludedKey(owner)].map(key => data.get(key)?.updatedAt.getTime() ?? 0)),
        excluded: parseIds(data.get(excludedKey(owner)) ?? null),
        interests: JSON.parse(data.get(interestsKey(owner))?.value ?? '{}'),
        feedback: JSON.parse(data.get(feedbackKey(owner))?.value ?? '{}'),
    };
}

export async function setGroupSummaryMode(owner: number, mode: GroupSummaryMode): Promise<void> {
    const enabled = mode !== 'off';
    // Off keeps the selected IDs, but a subsequent generic enable defaults to selected.
    await AppDataSource.getRepository(BotSettingEntity).upsert([
        { key: backgroundFeatureSettingKey('chatGroupTracking'), value: String(enabled) },
        { key: modeKey(owner), value: enabled ? mode : 'selected' },
    ], ['key']);
    cacheBackgroundFeaturePreferences({ chatGroupTracking: enabled });
}

export async function toggleSummaryGroup(owner: number, id: number, selected: boolean): Promise<void> {
    if (!validId(id)) throw Error('Invalid group ID');
    const key = idsKey(owner);
    await AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const repo = manager.getRepository(BotSettingEntity);
        const ids = new Set(parseIds(await repo.findOneBy({ key })));
        const changed = selected !== ids.has(id);
        if (selected) ids.add(id);
        else ids.delete(id);
        const writes = changed ? [{ key, value: JSON.stringify([...ids]) }] : [];
        if (selected) {
            const muted = new Set(parseIds(await repo.findOneBy({ key: excludedKey(owner) })));
            if (muted.delete(id)) writes.push({ key: excludedKey(owner), value: JSON.stringify([...muted]) });
        }
        if (writes.length) await repo.upsert(writes, ['key']);
    });
}

type FeedbackAction = 'up' | 'down' | 'mute' | 'restore';
export async function recordGroupFeedback(owner: number, id: number, action: FeedbackAction, token: string): Promise<void> {
    if (!validId(id) || !token || token.length > 128) throw Error('Invalid group feedback');
    const vote = action === 'up' || action === 'down';
    const digest = createHash('sha256').update(token).digest('hex');
    // Keep individual receipts out of the hot settings query. A changed vote replaces its previous score.
    const receipt = scopedBotKey(`group-summary:${vote ? 'vote' : action}:${owner}:${id}:${digest}`);
    await AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idsKey(owner)]);
        const repo = manager.getRepository(BotSettingEntity);
        const previous = await repo.findOneBy({ key: receipt });
        if (previous?.value === action) return;
        const key = vote ? feedbackKey(owner) : excludedKey(owner);
        const row = await repo.findOneBy({ key });
        let value: string;
        if (vote) {
            const scores: Record<string, number> = JSON.parse(row?.value ?? '{}');
            const prior = previous ? (previous.value === 'up' ? 1 : -1) : 0;
            const delta = (action === 'up' ? 1 : -1) - prior;
            scores[id] = (scores[id] ?? 0) + delta;
            const delivery = await repo.findOneBy({ key: deliveryKey(owner) });
            const seen: { token: string; signals?: string[] }[] = delivery ? JSON.parse(delivery.value).seen : [];
            const signals = seen.find(event => event.token === token)?.signals;
            if (signals?.length) {
                const signalKey = interestsKey(owner);
                const stored = await repo.findOneBy({ key: signalKey });
                const interests: Record<string, number> = JSON.parse(stored?.value ?? '{}');
                for (const feature of signals) {
                    const updated = (interests[feature] ?? 0) + delta;
                    delete interests[feature];
                    if (updated) interests[feature] = updated;
                }
                const recent = Object.fromEntries(Object.entries(interests).slice(-256));
                await repo.upsert({ key: signalKey, value: JSON.stringify(recent) }, ['key']);
            }
            value = JSON.stringify(scores);
        } else {
            const muted = new Set(parseIds(row));
            if (action === 'mute') {
                muted.add(id);
                // Restoring a group later must not revive an already queued digest.
                const queueKey = deliveryKey(owner);
                await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [queueKey]);
                const delivery = await repo.findOneBy({ key: queueKey });
                if (delivery) {
                    const queue = JSON.parse(delivery.value);
                    queue.pending = queue.pending.filter((event: { id: number }) => event.id !== id);
                    await repo.upsert({ key: queueKey, value: JSON.stringify(queue) }, ['key']);
                }
            } else muted.delete(id);
            value = JSON.stringify([...muted]);
        }
        await repo.upsert([{ key, value }, { key: receipt, value: action }], ['key']);
    });
}

type Client = NonNullable<Awaited<ReturnType<typeof initTelegramClient>>>;
export type SummaryGroup = {
    id: number;
    title: string;
    unknownSize?: boolean;
    dialog?: {
        id: number; title: string; date: number; isGroup: true; isChannel: boolean;
        pinned: boolean; archived: boolean; unreadCount: number; unreadMentionsCount: number;
        entity: { participantsCount?: number };
        message?: { id: number; date: number; out?: boolean; mentioned?: boolean; senderId?: string };
    };
};
export const SUMMARY_PAGE_SIZE = 12;
type Snapshot = { groups: SummaryGroup[]; complete: boolean };
type Scan = {
    client?: Client;
    started: number;
    snapshot?: Snapshot;
    listeners: Set<(snapshot?: Snapshot) => void>;
};
let scan: Scan | undefined;
let cached: { client: Client; snapshot: Snapshot; updated: number } | undefined;

function publish(current: Scan, snapshot?: Snapshot) {
    current.snapshot = snapshot;
    for (const listener of current.listeners) listener(snapshot);
}

async function refresh(current: Scan) {
    try {
        const client = await initTelegramClient({ preloadContacts: false });
        if (!client || scan !== current) throw Error('Telegram unavailable');
        current.client = client;
        const groups = await loadGroups(client, current);
        if (scan !== current) return;
        const snapshot = { groups, complete: true };
        cached = { client, snapshot, updated: Date.now() };
        publish(current, snapshot);
    } catch {
        publish(current);
    } finally {
        if (scan === current) scan = undefined;
    }
}

export async function listSummaryGroups(page = Infinity): Promise<Snapshot> {
    const now = Date.now();
    if (cached && (!isCurrentTelegramClient(cached.client) || now - cached.updated >= 300_000)) cached = undefined;
    if (cached && now - cached.updated < 60_000) return cached.snapshot;
    if (scan && (now - scan.started >= 60_000 || (scan.client && !isCurrentTelegramClient(scan.client)))) {
        publish(scan);
        scan = undefined;
    }
    if (!scan) {
        scan = { started: now, listeners: new Set() };
        void refresh(scan);
    }
    // Keep navigation responsive during a refresh of the same connected account.
    if (cached) return cached.snapshot;
    const current = scan;
    const ready = (s: Snapshot) => s.complete || s.groups.length > (page + 1) * SUMMARY_PAGE_SIZE;
    if (current.snapshot && ready(current.snapshot)) return current.snapshot;
    return new Promise((resolve, reject) => {
        const receive = (snapshot?: Snapshot) => {
            if (snapshot && !ready(snapshot)) return;
            current.listeners.delete(receive);
            clearTimeout(timer);
            if (snapshot) resolve(snapshot);
            else reject(Error('Telegram catalogue unavailable or timeout'));
        };
        const timer = setTimeout(receive, 3_000);
        current.listeners.add(receive);
    });
}

async function loadGroups(client: Client, current: Scan): Promise<SummaryGroup[]> {
    const groups = new Map<number, SummaryGroup & { date: number }>();
    const sorted = () => [...groups.values()]
        .sort((a, b) => b.date - a.date || a.title.localeCompare(b.title, 'ru') || a.id - b.id)
        .map(({ date, ...group }) => group);
    let ordinary = 0;
    for await (const dialog of client.iterDialogs({})) {
        if (scan !== current) return [];
        const id = Number(dialog.id);
        if (!validId(id)) continue;
        const scope = telegramDialogScope(dialog);
        // No history reads in the picker. The tracker verifies size before fetching messages.
        const unknownSize = scope === 'unknownGroup' && Boolean(dialog.isChannel && dialog.inputEntity);
        if (scope !== 'smallGroup' && !unknownSize) continue;
        const date = dialog.message?.date ?? dialog.date ?? 0;
        if ((groups.get(id)?.date ?? -1) > date) continue;
        // Pinned dialogs precede the chronological stream even when very old.
        const count = !dialog.pinned && !groups.has(id);
        const title = dialog.title || dialog.name || 'Без названия';
        const { message, entity, isChannel, pinned, unreadCount, unreadMentionsCount } = dialog;
        // Never retain message text, GramJS peers or access hashes in ranking metadata.
        groups.set(id, { id, date, title, unknownSize, dialog: {
            id, title, date, isGroup: true, isChannel, pinned, archived: dialog.archived, unreadCount, unreadMentionsCount,
            entity: { participantsCount: entity && 'participantsCount' in entity ? entity.participantsCount : undefined },
            message: message && {
                id: message.id, date: message.date, out: message.out,
                mentioned: message.mentioned, senderId: message.senderId?.toString(),
            },
        } });
        if (count && ++ordinary % SUMMARY_PAGE_SIZE === 1 && ordinary > 1 && !cached) {
            publish(current, { groups: sorted(), complete: false });
        }
    }
    return sorted();
}
