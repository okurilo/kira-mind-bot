import { createHash } from 'node:crypto';
import { scopedBotKey } from '../utils/botIdentity';

export const deliveryKey = (owner: number) => scopedBotKey(`group-summary:delivery:${owner}`);
export const interestsKey = (owner: number) => scopedBotKey(`group-summary:interests:${owner}`);

// Keep preference features owner-local. They are hints, never authorization to read a dialog.
export function preferenceSignals(owner: number, text: string, author?: string): string[] {
    const hash = (kind: string, value: string) => createHash('sha256')
        .update(`${owner}:${kind}:${value}`).digest('hex').slice(0, 20);
    const words = text.toLowerCase().match(/[\p{L}]{6,}/gu) ?? [];
    const topics = [...new Set(words)].slice(0, 8).map(word => hash('topic', word));
    if (author) topics.push(hash('author', author));
    return topics;
}

export function preferenceBoost(scores: Record<string, number> | undefined, signals: string[]) {
    if (!scores) return 0;
    // Repeated evidence matters, but it must not overpower direct feedback on the group.
    const values = new Set(signals);
    const total = [...values].reduce((sum, key) => sum + (scores[key] ?? 0), 0);
    return Math.max(-2, Math.min(2, total));
}
