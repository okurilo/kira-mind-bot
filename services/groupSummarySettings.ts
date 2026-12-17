import { In } from 'typeorm';
import { backgroundFeatureSettingKey, defaultBackgroundFeatureEnabled } from '../ai/backgroundFeatures';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { scopedBotKey } from '../utils/botIdentity';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { cacheBackgroundFeaturePreferences } from './backgroundFeatureService';
import { initTelegramClient, isCurrentTelegramClient } from './telegram';

export type GroupSummaryMode = 'off' | 'selected' | 'all';
export interface GroupSummarySettings { mode: GroupSummaryMode; ids: number[]; epoch?: number }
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
        key: In([flag, reading, 'BUDGET_MODE', modeKey(owner), idsKey(owner)]),
    });
    const data = new Map(rows.map(row => [row.key, row]));
    const toggle = data.get(flag);
    const enabled = toggle ? toggle.value === 'true' : defaultBackgroundFeatureEnabled('chatGroupTracking', process.env);
    const scope = data.get(modeKey(owner));
    // Both rows are written in one PostgreSQL statement with the same transaction timestamp.
    // Generic API/admin/preset writes cannot grant or revive permission to follow every group.
    const all = scope?.value === 'all' && !!toggle && scope.updatedAt.getTime() === toggle.updatedAt.getTime();
    const epoch = Math.max(...[flag, reading, 'BUDGET_MODE'].map(key => data.get(key)?.updatedAt.getTime() ?? 0));
    return { mode: !enabled ? 'off' : all ? 'all' : 'selected', ids: parseIds(data.get(idsKey(owner)) ?? null), epoch };
}

export async function setGroupSummaryMode(owner: number, mode: GroupSummaryMode): Promise<void> {
    const enabled = mode !== 'off';
    // Off keeps the selected IDs, but a subsequent generic enable defaults to selected.
    await AppDataSource.getRepository(BotSettingEntity).upsert([
        { key: backgroundFeatureSettingKey('chatGroupTracking'), value: String(enabled) },
        { key: modeKey(owner), value: mode === 'all' ? 'all' : 'selected' },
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
        if (selected) ids.add(id);
        else ids.delete(id);
        await repo.upsert({ key, value: JSON.stringify([...ids]) }, ['key']);
    });
}

type Client = NonNullable<Awaited<ReturnType<typeof initTelegramClient>>>;
type SummaryGroup = { id: number; title: string; unknownSize?: boolean };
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
        groups.set(id, { id, date, title: dialog.title || dialog.name || 'Без названия', unknownSize });
        if (count && ++ordinary % SUMMARY_PAGE_SIZE === 1 && ordinary > 1 && !cached) {
            publish(current, { groups: sorted(), complete: false });
        }
    }
    return sorted();
}
