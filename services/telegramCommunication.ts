import type { Api, Bot, Context } from 'grammy';
import { isValidRuntimeOwnerId } from '../utils/runtimeIdentity';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { getGlobalSetting } from './botSettingsService';
import { ensureTelegramAuditSchema, pruneTelegramAudit, saveTelegramDelivery, type TelegramDelivery } from './telegramAuditStore';

export class TelegramCommunicationBlocked extends Error {
    constructor() { super('Включён режим «Общаться только со мной». Отправка за пределы личного чата запрещена.'); }
}

function isOwner(id: unknown, owner = config.allowedUserId): boolean {
    return Number.isSafeInteger(owner) && owner > 0 && String(id) === String(owner);
}

export async function ownerOnlyEnabled(): Promise<boolean> {
    try {
        // Missing setting keeps the original routing. An unreadable policy must never lift a ban.
        return await getGlobalSetting('TELEGRAM_OWNER_ONLY', 'false', true) !== 'false';
    } catch { return true; }
}

export async function canSendTelegram(recipient: number | string): Promise<boolean> {
    // Scheduled tasks also use the internal API-only inbox with a negative principal.
    // Never use this exception in a real Telegram transport.
    const owner = config.allowedUserId;
    return (isValidRuntimeOwnerId(owner) && String(recipient) === String(owner)) || !await ownerOnlyEnabled();
}

let ownerApi: Api | undefined;

export async function initializeTelegramAudit(api: Api) {
    ownerApi = api;
    if (!process.env.KIRA_TENANT_ID && process.env.KIRA_DATABASE_SYNC !== 'false') {
        try { await ensureTelegramAuditSchema(AppDataSource); }
        catch { console.warn('[telegram-audit] Не удалось подготовить журнал.'); }
    }
    const prune = () => pruneTelegramAudit(AppDataSource)
        .catch(() => console.warn('[telegram-audit] Не удалось удалить старые записи.'));
    void prune();
    setInterval(prune, 24 * 60 * 60_000).unref();
}

const messageLabels: Record<string, string> = {
    text: 'Текст', voice: 'Голосовое', photo: 'Фото', video: 'Видео', audio: 'Аудио',
    document: 'Документ', sticker: 'Стикер', animation: 'Анимация', edit: 'Изменение',
    forward: 'Пересылка', copy: 'Копия', poll: 'Опрос', location: 'Геопозиция',
    contact: 'Контакт', reaction: 'Реакция', media: 'Медиа',
};

function notice(event: TelegramDelivery): string {
    const sender = event.sender === 'bot' ? `бот ${config.characterName}` : 'ваш личный аккаунт';
    const name = event.recipientName?.replace(/[\r\n]/g, ' ').slice(0, 200);
    const recipient = name ? `${name} (${event.recipientId})` : event.recipientId;
    const content = event.body || 'Без текста';
    const preview = content.length > 3300 ? content.slice(0, 3300) + '… (полный текст в журнале)' : content;
    return `📤 Исходящее сообщение · ${messageLabels[event.kind] || event.kind}\nКому: ${recipient}\nОтправитель: ${sender}\n\n${preview}`;
}

async function notifyOwner(event: TelegramDelivery) {
    const owner = config.allowedUserId;
    if (!ownerApi || !isOwner(owner) || await getGlobalSetting('TELEGRAM_AUDIT_NOTIFY', 'true', true) !== 'true') return;
    await ownerApi.sendMessage(owner, notice(event), {
        disable_notification: true, protect_content: true, link_preview_options: { is_disabled: true },
    });
}

// Never await either side effect in a delivery path. A reporting error must never cause a retry.
export function recordTelegramDelivery(event: TelegramDelivery): void {
    if (event.sender === 'bot' && isOwner(event.recipientId)) return;
    void saveTelegramDelivery(AppDataSource, event)
        .catch(() => console.warn('[telegram-audit] Не удалось сохранить запись.'));
    void notifyOwner(event)
        .catch(() => console.warn('[telegram-audit] Не удалось уведомить владельца.'));
}

type Fields = Record<string, any>;
const kinds: Record<string, string> = {
    sendMessage: 'text', sendRichMessage: 'text', sendPhoto: 'photo', sendVideo: 'video',
    sendAudio: 'audio', sendDocument: 'document', sendVoice: 'voice', sendSticker: 'sticker',
    sendAnimation: 'animation', sendPoll: 'poll', sendLocation: 'location', sendContact: 'contact',
    forwardMessage: 'forward', forwardMessages: 'forward', copyMessage: 'copy', copyMessages: 'copy',
    setMessageReaction: 'reaction', sendMediaGroup: 'media',
};

function auditResult(method: string, payload: Fields, result: unknown, record: typeof recordTelegramDelivery) {
    const messages = Array.isArray(result) ? result : [result];
    for (const [index, item] of messages.entries()) {
        const sent: Fields = item && typeof item === 'object' ? item : {};
        const chat = sent.chat || {};
        const recipientId = chat.id ?? payload.chat_id;
        if (recipientId == null) continue;
        const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ');
        const recipientName = [name, chat.username && '@' + chat.username].filter(Boolean).join(' ');
        const media = Array.isArray(payload.media) ? payload.media[index] : payload.media;
        const kind = method.startsWith('editMessage') ? 'edit' : media?.type || kinds[method] || method;
        const body = sent.text ?? sent.caption ?? sent.poll?.question ?? payload.text ?? payload.caption
            ?? media?.caption ?? payload.rich_message?.html ?? payload.question ?? payload.emoji
            ?? payload.reaction?.map((r: Fields) => r.emoji || r.type).join(' ');
        record({ sender: 'bot', kind, recipientId, recipientName,
            body: typeof body === 'string' ? body : undefined, messageId: sent.message_id ?? payload.message_id });
    }
}

/** Install inside chat migration so retries are checked at the final address and only success is recorded. */
export function installTelegramTransport(api: Api, owner: number, locked = ownerOnlyEnabled, record = recordTelegramDelivery) {
    api.config.use(async (previous, method, payload, signal) => {
        const data = payload as Fields;
        const outbound = /^(send|editMessage|copyMessage|forwardMessage|setMessageReaction|answerInlineQuery)/.test(method);
        if (!outbound || isOwner(data.chat_id, owner)) return previous(method, payload, signal);
        if (await locked()) throw new TelegramCommunicationBlocked();
        const response = await previous(method, payload, signal);
        if (response.ok && method !== 'sendChatAction' && !method.endsWith('Draft')) {
            try { auditResult(method, data, response.result, record); }
            catch { console.warn('[telegram-audit] Не удалось обработать ответ Telegram.'); }
        }
        return response;
    });
}

export function installTelegramInbox<C extends Context>(bot: Bot<C>, owner: number,
    captureGroup: (ctx: C) => Promise<void>, locked = ownerOnlyEnabled) {
    bot.use(async (ctx, next) => {
        const widget = (ctx.update as Fields).widget_query;
        const chat = widget?.chat ?? ctx.chat;
        const sender = widget?.from ?? ctx.from;
        if (chat?.type === 'private' && isOwner(chat.id, owner) && isOwner(sender?.id, owner)) return next();
        if (!await locked()) return next();
        if (chat?.type === 'group' || chat?.type === 'supergroup') await captureGroup(ctx);
    });
}
