/** GramJS supergroups can be both isGroup and isChannel. Never infer size from unread counts. */
export function telegramDialogScope(dialog: {
    id?: unknown; isUser?: boolean; isGroup?: boolean; isChannel?: boolean; entity?: unknown;
}) {
    const peer = dialog.entity as {
        bot?: boolean; self?: boolean; deleted?: boolean; left?: boolean; deactivated?: boolean;
        broadcast?: boolean; forum?: boolean; participantsCount?: number;
    } | undefined;
    if (peer?.left || peer?.deactivated || peer?.deleted || peer?.self || peer?.bot) return 'excluded';
    if (dialog.isUser) return String(dialog.id) === '777000' ? 'excluded' : 'private';
    if (peer?.broadcast || (dialog.isChannel && !dialog.isGroup)) return 'channel';
    if (!dialog.isGroup) return 'excluded';
    if (peer?.forum) return 'forum';
    const count = peer?.participantsCount;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return 'unknownGroup';
    return count < 1000 ? 'smallGroup' : 'largeGroup';
}

export type TelegramDialogScope = ReturnType<typeof telegramDialogScope>;
export function requiresNamedHistory(scope: TelegramDialogScope): boolean {
    return scope !== 'smallGroup' && scope !== 'private';
}
