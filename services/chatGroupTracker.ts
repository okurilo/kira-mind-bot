import { withBackgroundAiTask } from '../ai/accountPolicy';
import { Bot } from 'grammy';
import { Api } from 'telegram';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { BotContext } from '../types';
import { getGroupSummarySettings } from './groupSummarySettings';
import { ChatGroupRepository } from './ChatGroupRepository';
import { initTelegramClient } from './telegram';
import { analyzeTrackedMessages, TrackedMessage } from '../agents/trackingAnalysisAgent';
import { config } from '../config';
import { esc, heading, blockquote, footer, RichBlock, sendStructured } from '../utils/richMessage';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';

// Exact title matching needs the entire catalogue to reject duplicates. Scan at most four times per hour.
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const REVIEW_INTERVAL_MS = 30 * 60 * 1000;
const DELIVERY_INTERVAL_MS = 15 * 60 * 1000;
const HISTORY_LIMIT = 20;
const MAX_GROUPS_PER_POLL = 3;

const normalizeTitle = (name: string) => name.trim().toLowerCase();
type Cursor = { seen: number; reviewedAt: number };
let cursorEpoch: number | undefined;
let cursorOwner: number | undefined;
const cursors = new Map<number, Cursor>();
let nextDelivery = 0;
let selectionRevision = 0;
let botRef: Bot<BotContext> | undefined;

export function notifyChatGroupTrackerChange(id?: number): void {
    // Even an off/on pair between polls must invalidate the old read and its baseline.
    selectionRevision++;
    if (id === undefined) cursors.clear();
    else cursors.delete(id);
}

async function stillSelected(owner: number, id: number, title: string, groupId?: number) {
    if (owner !== config.allowedUserId || !await isBackgroundFeatureEnabled('chatGroupTracking')) return false;
    const settings = await getGroupSummarySettings(owner);
    if (settings.mode === 'off' || settings.epoch !== cursorEpoch) return false;
    if (settings.mode === 'all' || settings.ids.includes(id)) return true;
    return groupId !== undefined && (await ChatGroupRepository.findAll(owner)).some(g =>
        g.id === groupId && g.isTracking && g.chatNames.some(name => normalizeTitle(name) === normalizeTitle(title)));
}

/** The first snapshot is a baseline. Never replay a backlog after restart or loss of eligibility. */
export async function pollTrackedGroups(bot: Bot<BotContext>, now = Date.now()): Promise<void> {
    const owner = config.allowedUserId;
    const revision = selectionRevision;
    if (owner !== cursorOwner) {
        cursors.clear();
        cursorOwner = owner;
        nextDelivery = 0;
    }
    if (!owner || !await isBackgroundFeatureEnabled('chatGroupTracking')) {
        cursors.clear();
        return;
    }
    const settings = await getGroupSummarySettings(owner);
    if (settings.epoch !== cursorEpoch) {
        cursors.clear();
        cursorEpoch = settings.epoch;
    }
    const groups = settings.mode === 'selected' ? (await ChatGroupRepository.findAll(owner)).filter(group => group.isTracking) : [];
    const ids = new Set(settings.ids);
    if (settings.mode === 'off' || (settings.mode === 'selected' && !ids.size && !groups.length)) {
        cursors.clear();
        return;
    }
    if (now < nextDelivery) return;
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return;
    const dialogs = await client.getDialogs({});
    if (revision !== selectionRevision || owner !== config.allowedUserId) return;
    const legacy = new Map<string, typeof groups[number]>();
    for (const group of groups) {
        for (const name of group.chatNames) {
            const key = normalizeTitle(name);
            if (key && !legacy.has(key)) legacy.set(key, group);
        }
    }
    // A legacy title is safe only when unique. Explicit IDs survive renames and duplicate titles.
    const counts = new Map<string, number>();
    if (legacy.size) for (const dialog of dialogs) {
        if (dialog.isUser) continue;
        const key = normalizeTitle(dialog.title || dialog.name || '');
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const selected = new Set<number>();
    const pending: Array<{ id: number; title: string; groupName: string; groupId?: number; snapshot: number; cursor: Cursor; checkSize?: Api.TypeInputPeer }> = [];
    for (const dialog of dialogs) {
        const id = Number(dialog.id), latest = dialog.message?.id;
        if (!Number.isSafeInteger(id) || id >= 0 || !latest || selected.has(id)) continue;
        const title = dialog.title || dialog.name || '';
        const key = normalizeTitle(title);
        const group = counts.get(key) === 1 ? legacy.get(key) : undefined;
        if (settings.mode !== 'all' && !ids.has(id) && !group) continue;
        const scope = telegramDialogScope(dialog);
        const checkSize = scope === 'unknownGroup' && dialog.isChannel ? dialog.inputEntity : undefined;
        if (scope !== 'smallGroup' && !checkSize) continue;
        selected.add(id);
        const cursor = cursors.get(id);
        if (!cursor) {
            cursors.set(id, { seen: latest, reviewedAt: 0 });
        } else if (latest > cursor.seen && now - cursor.reviewedAt >= REVIEW_INTERVAL_MS) {
            pending.push({ id, title: title || 'Без названия', groupName: group?.name || 'Сводка группы', groupId: group?.id, snapshot: latest, cursor, checkSize });
        }
    }
    for (const id of cursors.keys()) if (!selected.has(id)) cursors.delete(id);
    pending.sort((a, b) => a.cursor.reviewedAt - b.cursor.reviewedAt);
    for (const { id, title, groupName, groupId, snapshot, cursor, checkSize } of pending.slice(0, MAX_GROUPS_PER_POLL)) {
        // A failing lookup consumes its slot as well; let untried groups go first on the next poll.
        cursor.reviewedAt = now;
        try {
            if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) continue;
            // Api.Channel may omit participantsCount. Only request the full metadata for
            // an active selected supergroup. Do not fetch history if size remains unknown.
            if (checkSize) {
                const { fullChat } = await client.invoke(new Api.channels.GetFullChannel({ channel: checkSize }));
                if (!(fullChat instanceof Api.ChannelFull) ||
                    telegramDialogScope({ isGroup: true, entity: fullChat }) !== 'smallGroup') {
                    cursor.seen = snapshot;
                    continue;
                }
            }
            if (revision !== selectionRevision) return;
            const messages = await client.getMessages(id, { limit: HISTORY_LIMIT, minId: cursor.seen });
            const fresh = [...messages].filter(m => m.id > cursor.seen)
                .sort((a, b) => a.id - b.id).slice(-HISTORY_LIMIT);
            if (!fresh.length) continue;
            const latest = fresh[fresh.length - 1].id;
            const incoming: TrackedMessage[] = fresh.flatMap(m => {
                const sender = m.sender;
                if (!m.message?.trim() || m.fwdFrom || (sender && 'bot' in sender && sender.bot)) return [];
                const senderName = sender && 'firstName' in sender
                    ? [sender.firstName, sender.lastName].filter(Boolean).join(' ')
                    : sender && 'title' in sender ? sender.title : undefined;
                return [{
                    senderName: (senderName || 'Участник').slice(0, 60), senderId: m.senderId?.toString(),
                    messageId: m.id,
                    replyToMessageId: m.replyTo instanceof Api.MessageReplyHeader && !m.replyTo.replyToPeerId
                        ? m.replyTo.replyToMsgId : undefined,
                    isOwn: Boolean(m.out), text: m.message.trim().slice(0, 700), date: new Date(m.date * 1000),
                }];
            });
            if (!incoming.some(m => !m.isOwn)) {
                cursor.seen = latest;
                continue;
            }
            const result = await withBackgroundAiTask('tracked-chat', `${owner}:${id}:${cursor.seen}:${latest}`, async () => {
                if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) return null;
                return analyzeTrackedMessages(title, groupName, incoming);
            });
            if (revision !== selectionRevision) return;
            if (!result) continue;
            cursor.seen = latest;
            if (!result.isImportant || !await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) continue;
            const blocks: RichBlock[] = [
                heading(`📡 ${esc(groupName.slice(0, 80))} · ${esc(title.slice(0, 100))}`, 3),
                blockquote(esc(result.notificationText)),
                footer(`${esc(result.reason)} · По последним сообщениям (до ${HISTORY_LIMIT})`),
            ];
            nextDelivery = now + DELIVERY_INTERVAL_MS;
            await sendStructured(bot.api as any, owner, blocks, { fallbackOnlyOnRejection: true });
            return;
        } catch {
            console.warn('[chatGroupTracker] Group review unavailable');
            if (now < nextDelivery) return;
        }
    }
}

function scheduleNext(): void {
    setTimeout(async () => {
        try {
            await pollTrackedGroups(botRef!);
        } catch {
            console.warn('[chatGroupTracker] Poll unavailable');
        }
        scheduleNext();
    }, POLL_INTERVAL_MS);
}

export function startChatGroupTracker(bot: Bot<BotContext>): void {
    if (botRef) return;
    botRef = bot;
    scheduleNext();
}
