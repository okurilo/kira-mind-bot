import { withBackgroundAiTask } from '../ai/accountPolicy';
import { Bot } from 'grammy';
import { Api } from 'telegram';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { BotContext } from '../types';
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
type Cursor = { seen: number; reviewedAt: number; groupId: number };
const cursors = new Map<number, Cursor>();
let nextDelivery = 0;
let timer: NodeJS.Timeout | undefined;
let botRef: Bot<BotContext> | undefined;

export function notifyChatGroupTrackerChange(): void {
    if (timer) {
        clearTimeout(timer);
        scheduleNext();
    }
}

async function stillSelected(owner: number, groupId: number, title: string) {
    return owner === config.allowedUserId && await isBackgroundFeatureEnabled('chatGroupTracking') &&
        (await ChatGroupRepository.findAll(owner)).some(g => g.id === groupId && g.isTracking &&
            g.chatNames.some(name => normalizeTitle(name) === normalizeTitle(title)));
}

/** The first snapshot is a baseline. Never replay a backlog after restart or loss of eligibility. */
export async function pollTrackedGroups(bot: Bot<BotContext>, now = Date.now()): Promise<void> {
    const owner = config.allowedUserId;
    if (!owner || !await isBackgroundFeatureEnabled('chatGroupTracking')) {
        cursors.clear();
        return;
    }
    const groups = (await ChatGroupRepository.findAll(owner)).filter(group => group.isTracking);
    if (!groups.length) {
        cursors.clear();
        return;
    }
    if (now < nextDelivery) return;
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return;
    const dialogs = await client.getDialogs({});
    const selected = new Set<number>();
    const pending: Array<{ id: number; title: string; groupName: string; cursor: Cursor; checkSize?: Api.TypeInputPeer }> = [];
    for (const group of groups) {
        for (const chatName of group.chatNames) {
            const title = normalizeTitle(chatName);
            if (!title) continue;
            const matches = dialogs.filter(d => !d.isUser && normalizeTitle(d.title || d.name || '') === title);
            if (matches.length !== 1) continue;
            const dialog = matches[0];
            const id = Number(dialog.id), latest = dialog.message?.id;
            if (!Number.isSafeInteger(id) || id >= 0 || !latest || selected.has(id)) continue;
            const scope = telegramDialogScope(dialog);
            const checkSize = scope === 'unknownGroup' && dialog.isChannel ? dialog.inputEntity : undefined;
            if (scope !== 'smallGroup' && !checkSize) continue;
            selected.add(id);
            const cursor = cursors.get(id);
            if (!cursor || cursor.groupId !== group.id) {
                cursors.set(id, { seen: latest, reviewedAt: 0, groupId: group.id });
            } else if (latest > cursor.seen && now - cursor.reviewedAt >= REVIEW_INTERVAL_MS) {
                pending.push({ id, title: dialog.title || dialog.name || chatName, groupName: group.name, cursor, checkSize });
            }
        }
    }
    for (const id of cursors.keys()) if (!selected.has(id)) cursors.delete(id);
    pending.sort((a, b) => a.cursor.reviewedAt - b.cursor.reviewedAt);
    for (const { id, title, groupName, cursor, checkSize } of pending.slice(0, MAX_GROUPS_PER_POLL)) {
        try {
            if (!await stillSelected(owner, cursor.groupId, title)) continue;
            // Api.Channel may omit participantsCount. Only request the full metadata for
            // an active selected supergroup. Do not fetch history if size remains unknown.
            if (checkSize) {
                cursor.reviewedAt = now;
                const { fullChat } = await client.invoke(new Api.channels.GetFullChannel({ channel: checkSize }));
                if (!(fullChat instanceof Api.ChannelFull) ||
                    telegramDialogScope({ isGroup: true, entity: fullChat }) !== 'smallGroup') {
                    cursors.delete(id);
                    continue;
                }
            }
            const messages = await client.getMessages(id, { limit: HISTORY_LIMIT, minId: cursor.seen });
            const fresh = [...messages].filter(m => m.id > cursor.seen)
                .sort((a, b) => a.id - b.id).slice(-HISTORY_LIMIT);
            if (!fresh.length) continue;
            const latest = fresh[fresh.length - 1].id;
            const incoming: TrackedMessage[] = fresh.flatMap(m => {
                const sender = m.sender;
                if (!m.message?.trim() || m.fwdFrom || (sender && 'bot' in sender && sender.bot)) return [];
                return [{
                    senderName: (sender && 'firstName' in sender && sender.firstName || 'Участник').slice(0, 60),
                    isOwn: Boolean(m.out), text: m.message.trim().slice(0, 700), date: new Date(m.date * 1000),
                }];
            });
            if (!incoming.some(m => !m.isOwn)) {
                cursor.seen = latest;
                continue;
            }
            const result = await withBackgroundAiTask('tracked-chat', `${owner}:${id}:${cursor.seen}:${latest}`, async () => {
                if (!await stillSelected(owner, cursor.groupId, title)) return null;
                cursor.reviewedAt = now;
                return analyzeTrackedMessages(title, groupName, incoming);
            });
            if (!result) continue;
            cursor.seen = latest;
            if (!result.isImportant || !await stillSelected(owner, cursor.groupId, title)) continue;
            const blocks: RichBlock[] = [
                heading(`📡 ${esc(groupName.slice(0, 80))} · ${esc(title.slice(0, 100))}`, 3),
                blockquote(esc(result.notificationText)),
                footer(`${esc(result.reason)} · По последним сообщениям (до ${HISTORY_LIMIT})`),
            ];
            nextDelivery = now + DELIVERY_INTERVAL_MS;
            await sendStructured(bot.api as any, owner, blocks);
            return;
        } catch {
            console.warn('[chatGroupTracker] Group review unavailable');
            if (now < nextDelivery) return;
        }
    }
}

function scheduleNext(): void {
    timer = setTimeout(async () => {
        timer = undefined;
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
