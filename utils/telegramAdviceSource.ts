export interface TelegramAdviceSource {
    hasUnknownSender?: boolean;
    hasNestedQuote?: boolean;
    sourceText?: string;
}

type TelegramMessage = {
    peerId?: unknown;
    fromId?: unknown;
    viaBotId?: unknown;
    message?: string;
    entities?: readonly { className?: string }[];
};

function matchesUser(peer: unknown, id: number): boolean {
    return Number.isSafeInteger(id) && id > 0 && !!peer && typeof peer === 'object'
        && 'userId' in peer && String(peer.userId) === String(id);
}

/** Private Telegram messages may omit fromId. Their checked direction identifies the sender. */
export function telegramAdviceSource(message: TelegramMessage, chatId: number, senderId: number, renderedText?: string): TelegramAdviceSource {
    const sourceText = message.message?.trim() ?? '';
    return {
        hasUnknownSender: !matchesUser(message.peerId, chatId)
            || !Number.isSafeInteger(senderId) || senderId <= 0
            || message.viaBotId != null
            || (message.fromId != null && !matchesUser(message.fromId, senderId)),
        // A quoted reply's header text is separate from the message body. A blockquote is in the body.
        hasNestedQuote: message.entities?.some(entity => entity.className === 'MessageEntityBlockquote') ?? false,
        ...(renderedText !== undefined && renderedText !== sourceText ? { sourceText } : {}),
    };
}
