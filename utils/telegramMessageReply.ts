export function getLocalTelegramReplyId(reply: unknown): number | undefined {
    if (!reply || typeof reply !== 'object' || !('replyToMsgId' in reply)
        || ('replyToPeerId' in reply && reply.replyToPeerId)) return undefined;
    const id = reply.replyToMsgId;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
