import { HttpError } from 'grammy';
import { setTimeout as delay } from 'node:timers/promises';
import type { Bot } from 'grammy';
import type { BotContext } from '../types';
import { getTelegramMenuCommands } from '../capabilities';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { isApiOnlyRuntime } from '../utils/runtimeIdentity';

// Chat scopes override the default menu entirely. Never fall back to publishing
// private commands globally, even before the owner has started the bot.
export function registerTelegramCommandMenu(bot: Bot<BotContext>) {
    if (isApiOnlyRuntime()) return async () => {};
    const owner = config.allowedUserId;
    const installed = new Map<number, number>();
    async function install(chatId: number) {
        if ((installed.get(chatId) ?? 0) > Date.now()) return;
        const privateChat = chatId === owner;
        installed.set(chatId, Date.now() + 60_000);
        try {
            await bot.api.setMyCommands(getTelegramMenuCommands(privateChat ? 'owner' : 'ownerGroup'), {
                scope: privateChat ? { type: 'chat', chat_id: owner }
                    : { type: 'chat_member', chat_id: chatId, user_id: owner },
            });
            installed.set(chatId, Infinity);
        } catch {
            // Telegram may reject a chat scope before the first private interaction.
            // Retry on that interaction or back off if the bot lacks group permissions.
            if (privateChat) installed.delete(chatId);
            console.warn('[telegram] Не удалось установить меню чата. Повтор при следующем обращении.');
        }
    }

    bot.use((ctx, next) => {
        if (owner > 0 && ctx.from?.id === owner && ctx.chat &&
            (ctx.chat.type === 'private' ? ctx.chat.id === owner : ctx.chat.type === 'group' || ctx.chat.type === 'supergroup')) {
            void install(ctx.chat.id);
        }
        return next();
    });

    return async () => {
        // Replace the former shared owner menu before installing any overrides.
        for (let attempt = 1; ; attempt++) {
            try {
                await bot.api.setMyCommands(getTelegramMenuCommands());
                break;
            } catch (error) {
                if (!(error instanceof HttpError) || attempt >= 3) throw error;
                console.warn('[telegram] Повтор публикации меню', error);
                await delay(attempt * 1000);
            }
        }
        await bot.init();
        const key = `telegram:command-menu-owner:${bot.botInfo.id}`;
        const repo = AppDataSource.getRepository(BotSettingEntity);
        const previous = Number((await repo.findOneBy({ key }))?.value);
        if (Number.isSafeInteger(previous) && previous > 0 && previous !== owner) {
            await bot.api.deleteMyCommands({ scope: { type: 'chat', chat_id: previous } });
        }
        if (!Number.isSafeInteger(owner) || owner <= 0) return;
        if (previous !== owner) await repo.upsert({ key, value: String(owner) }, ['key']);
        await install(owner);
    };
}
