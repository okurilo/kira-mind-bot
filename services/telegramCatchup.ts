import { Api } from 'telegram';
import { In } from 'typeorm';
import { backgroundFeatureSettingKey } from '../ai/backgroundFeatures';
import { BUDGET_MODE_SETTING_KEY, resolveBudgetMode } from '../ai/budgetMode';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { scopedBotKey } from '../utils/botIdentity';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { telegramAdviceSource } from '../utils/telegramAdviceSource';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';
import { initTelegramClient } from './telegram';
import type { queueMessage } from './reflectionModeService';

export const MAX_CATCHUP_AGE_MS = 60 * 60_000;
const MAX_THREADS = 3;
const MAX_MESSAGES = 12;
const features = ['telegramCatchup', 'telegramReading', 'reflection'] as const;
const legacyKey = scopedBotKey('reflection_mode_enabled');

/** Check durable preferences too: a quick off/on can happen between two scheduler ticks. */
export async function catchupPermissionEpoch(): Promise<number | null> {
    if (!await isBackgroundFeatureEnabled('telegramCatchup')) return null;
    const keys = features.map(backgroundFeatureSettingKey);
    const settings = await AppDataSource.getRepository(BotSettingEntity).findBy({
        key: In([...keys, legacyKey, BUDGET_MODE_SETTING_KEY]),
    });
    const values = new Map(settings.map(row => [row.key, row.value]));
    for (const key of keys) {
        const saved = values.get(key) ?? (key === backgroundFeatureSettingKey('reflection') ? values.get(legacyKey) : undefined);
        if (saved !== undefined && saved !== 'true') return null;
    }
    if (resolveBudgetMode(values.get(BUDGET_MODE_SETTING_KEY)) === 'maximum') return null;
    // A legacy mirror write is not a new consent when the primary preference exists.
    const primary = values.has(backgroundFeatureSettingKey('reflection'));
    const epoch = Math.max(0, ...settings.filter(row => !primary || row.key !== legacyKey)
        .map(row => row.updatedAt.getTime()));
    return Number.isFinite(epoch) ? epoch : null;
}

/** One scheduler per owner. Returns true only after a subscription checkpoint was written, not after AI delivery. */
export async function tickTelegramCatchup(queue: typeof queueMessage, restored: boolean, now = Date.now()): Promise<boolean> {
    const owner = config.allowedUserId;
    if (!owner || !await isBackgroundFeatureEnabled('telegramCatchup')) return false;
    const repo = AppDataSource.getRepository(BotSettingEntity);
    const key = scopedBotKey(`telegram_catchup:${owner}`);
    const previous = Number((await repo.findOneBy({ key }))?.value);
    const checkpoint = () => repo.upsert({ key, value: String(now) }, ['key']);
    if (!Number.isSafeInteger(previous) || previous <= 0 || previous >= now ||
        (!restored && now - previous <= 7 * 60_000)) {
        await checkpoint();
        return true;
    }
    const epoch = await catchupPermissionEpoch();
    if (epoch === null) return false;
    const since = Math.max(now - MAX_CATCHUP_AGE_MS, previous, epoch);
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return false;
    const dialogs = await client.getDialogs({ limit: 50 });
    let reads = 0;
    for (const dialog of dialogs.sort((a, b) => (b.message?.date ?? 0) - (a.message?.date ?? 0))) {
        if (reads >= MAX_THREADS) break;
        const peer = dialog.entity;
        if (telegramDialogScope(dialog) !== 'private' || !(peer instanceof Api.User) ||
            !dialog.id || !peer.id.equals(dialog.id) || peer.id.equals(owner) ||
            !dialog.message?.date || dialog.message.date * 1000 <= since) continue;
        if (await catchupPermissionEpoch() !== epoch) return false;
        const id = String(peer.id);
        const watermark = await repo.findOneBy({ key: scopedBotKey(`reflection_last_analyzed:${id}`) });
        const after = Math.max(since, Number(watermark?.value ?? 0));
        if (!Number.isFinite(after) || dialog.message.date * 1000 <= after) continue;
        reads++;
        const history = await client.getMessages(dialog.inputEntity, { limit: MAX_MESSAGES });
        if (await catchupPermissionEpoch() !== epoch) return false;
        const name = [peer.firstName, peer.lastName].filter(Boolean).join(' ') || peer.username || 'Собеседник';
        for (const m of history.slice(0, MAX_MESSAGES).reverse()) {
            if (!(m instanceof Api.Message) || !(m.peerId instanceof Api.PeerUser) || !m.peerId.userId.equals(peer.id)
                || !Number.isSafeInteger(m.id) || m.id <= 0 || !m.message?.trim() || m.fwdFrom
                || !Number.isFinite(m.date) || m.date * 1000 <= after || m.date * 1000 > now) continue;
            const isOwn = Boolean(m.out);
            const source = telegramAdviceSource(m, Number(id), isOwn ? owner : Number(id));
            await queue(id, name, m.message.trim().slice(0, 1200), new Date(m.date * 1000), isOwn, m.id, { ...source, catchupEpoch: epoch });
        }
    }
    await checkpoint();
    return true;
}
