import { Bot } from 'grammy';
import { BotContext } from '../types';
import { processBuffers, queueMessage } from './reflectionModeService';
import { tickTelegramCatchup } from './telegramCatchup';
import { hasActivePersonalSubscription, subscribeToNewMessages } from '../agents/readMessagesAgent';
import { devLog } from '../utils';

/** Интервал запуска цикла обработки буферов — каждые 5 минут */
const INTERVAL_MS = 5 * 60 * 1000;

let timer: NodeJS.Timeout | undefined;
let isRunning = false;

async function tick(bot: Bot<BotContext>, startup: boolean): Promise<void> {
    if (isRunning) return;
    isRunning = true;
    try {
        try {
            const restored = startup || !hasActivePersonalSubscription();
            await subscribeToNewMessages();
            if (hasActivePersonalSubscription()) await tickTelegramCatchup(queueMessage, restored);
        } catch {
            console.warn('[reflectionScheduler] Telegram subscription or recovery unavailable');
        }
        if (!startup) await processBuffers(bot);
    } catch (e) {
        console.error('[reflectionScheduler] Unhandled error:', e);
    } finally {
        isRunning = false;
    }
}

export function startReflectionModeScheduler(bot: Bot<BotContext>): void {
    if (timer) return;
    void tick(bot, true);
    timer = setInterval(() => void tick(bot, false), INTERVAL_MS);

    devLog('[reflectionScheduler] Started (interval: 5 min)');
}

export function stopReflectionModeScheduler(): void {
    if (timer) {
        clearInterval(timer);
        timer = undefined;
        devLog('[reflectionScheduler] Stopped');
    }
}
