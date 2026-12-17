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
const catalogueTtl = 60_000;
let catalogue: { client: Client; expires: number; groups: Promise<SummaryGroup[]> } | undefined;

export async function listSummaryGroups(): Promise<SummaryGroup[]> {
    let timer: NodeJS.Timeout | undefined;
    try {
        // Keep the scan alive so a retry can use its result.
        return await Promise.race([
            getCatalogue(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('Telegram catalogue timeout')), 8_000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function getCatalogue(): Promise<SummaryGroup[]> {
    // Even initializing a connected client normally requires an authorization RPC.
    if (catalogue && catalogue.expires > Date.now() && isCurrentTelegramClient(catalogue.client)) {
        return catalogue.groups;
    }
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) throw Error('Telegram unavailable');
    if (catalogue?.client === client && catalogue.expires > Date.now()) return catalogue.groups;
    const entry = { client, expires: Date.now() + catalogueTtl, groups: loadGroups(client) };
    catalogue = entry;
    try {
        const groups = await entry.groups;
        entry.expires = Date.now() + catalogueTtl;
        return groups;
    } catch (error) {
        if (catalogue === entry) catalogue = undefined;
        throw error;
    }
}

async function loadGroups(client: Client): Promise<SummaryGroup[]> {
    const groups = new Map<number, SummaryGroup & { date: number }>();
    for (const dialog of await client.getDialogs({})) {
        const id = Number(dialog.id);
        if (!validId(id)) continue;
        const scope = telegramDialogScope(dialog);
        // No history reads in the picker. The tracker verifies size before fetching messages.
        const unknownSize = scope === 'unknownGroup' && Boolean(dialog.isChannel && dialog.inputEntity);
        if (scope !== 'smallGroup' && !unknownSize) continue;
        const date = dialog.message?.date ?? dialog.date ?? 0;
        if ((groups.get(id)?.date ?? -1) > date) continue;
        groups.set(id, { id, date, title: dialog.title || dialog.name || 'Без названия', unknownSize });
    }
    return [...groups.values()]
        .sort((a, b) => b.date - a.date || a.title.localeCompare(b.title, 'ru') || a.id - b.id)
        .map(({ date, ...group }) => group);
}
