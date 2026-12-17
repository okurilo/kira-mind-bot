import { Bot, InlineKeyboard } from 'grammy';
import { BotContext } from '../types';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import { ChatGroupEntity } from '../entity/ChatGroupEntity';
import { notifyChatGroupTrackerChange } from '../services/chatGroupTracker';
import { editReplyMarkupIfChanged } from '../utils/telegramMessageEdit';
import { rankGroups } from '../services/groupRanking';
import { GroupSummarySettings, recordGroupFeedback, SUMMARY_PAGE_SIZE, getGroupSummarySettings, setGroupSummaryMode, listSummaryGroups, toggleSummaryGroup } from '../services/groupSummarySettings';
import { isBackgroundFeatureEnabled } from '../services/backgroundFeatureService';
import { config } from '../config';
import { getBotGenderedText } from '../persona';
import { esc, heading, list, paragraph, footer, RichBlock, sendStructured, editStructuredCtx } from '../utils/richMessage';

const ITEMS_PER_PAGE = 5;
const TRACKING_SCOPE = 'В режимах «Умный выбор» и «Выбранные» учитываются и отмеченные подборки. Для подборки нужно точное уникальное название чата. Сводки доступны для групп до 999 участников.';
const MODE_LABELS = { off: 'Выкл', selected: 'Выбранные', smart: 'Умный выбор', all: 'Все подходящие' } as const;

function isOwnerChat(ctx: BotContext) {
    return ctx.chat?.type === 'private' && ctx.chat.id === config.allowedUserId && ctx.from?.id === ctx.chat.id;
}

function manualIds(settings: Pick<GroupSummarySettings, 'ids' | 'excluded'>) {
    return settings.ids.filter(id => !settings.excluded?.includes(id));
}

async function summaryMenu(owner: number) {
    const [{ mode, ids, excluded = [] }, reading] = await Promise.all([
        getGroupSummarySettings(owner), isBackgroundFeatureEnabled('telegramReading'),
    ]);
    // Warm the same catalogue the picker uses while the owner reads the menu.
    if (reading) void listSummaryGroups().catch(() => undefined);
    const blocks: RichBlock[] = [
        heading('Сводки из групп', 3),
        paragraph(`Режим · <b>${MODE_LABELS[mode]}</b>`),
        paragraph(`Срочное приходит отдельно. Важное собирается за два часа, остальные новости — к вечернему обзору после ${String(config.inboxGuardianHour).padStart(2, '0')}:00.`),
        paragraph('Участвуют группы до 999 человек. Каналы, форумы и личные чаты исключены.'),
        paragraph('«Выбранные» включает ручные отметки и подборки с включённым отслеживанием. «Умный выбор» добавляет до 20 групп по твоей активности и оценкам. Список обновляется автоматически.'),
        paragraph('«Все подходящие» охватывает и новые группы. Исключения действуют во всех режимах.'),
    ];
    if (!reading) blocks.push(paragraph('⚠️ Для доставки подключи личный Telegram и включи «Фоновое чтение Telegram».'));
    else if (mode !== 'off' && !await isBackgroundFeatureEnabled('chatGroupTracking')) {
        blocks.push(paragraph('⚠️ Сводки приостановлены. Проверь настройки самостоятельности и экономии.'));
    }
    blocks.push(footer('Отдельные темы форумов — /topics'));
    const keyboard = new InlineKeyboard();
    for (const key of ['off', 'selected', 'smart', 'all'] as const) {
        keyboard.text(`${mode === key ? '✓ ' : ''}${MODE_LABELS[key]}`, mode === key ? 'cg:noop' : `cg:mode:${key}`);
        if (key === 'selected') keyboard.row();
    }
    keyboard.row().text('Посмотреть рекомендации', 'cg:recommend:0').row()
        .text(`Выбрать группы · ${manualIds({ ids, excluded }).length}`, 'cg:pick:0')
        .text(`Исключения · ${excluded.length}`, 'cg:excluded:0').row()
        .text('Подборки чатов', 'cg:page:0');
    return { blocks, keyboard };
}

type Catalogue = Awaited<ReturnType<typeof listSummaryGroups>>;
// The catalog publishes immutable snapshots. Share local ranking between views and pages,
// but invalidate it when the owner, selection, votes or the available dialogs change.
const rankings = new WeakMap<Catalogue, { key: string; result: ReturnType<typeof rankGroups> }>();
function recommendationsFor(catalogue: Catalogue, settings: GroupSummarySettings) {
    const owner = config.allowedUserId;
    const key = JSON.stringify([owner, settings]);
    const cached = rankings.get(catalogue);
    if (cached?.key === key) return cached.result;
    const result = rankGroups(owner, catalogue.groups.map(group => group.dialog), settings, Date.now());
    rankings.set(catalogue, { key, result });
    void result.catch(() => rankings.delete(catalogue));
    return result;
}

async function picker(catalogue: Catalogue, requested: number, settings: GroupSummarySettings, unavailable: boolean, blocking: boolean) {
    const { complete } = catalogue;
    const manual = manualIds(settings);
    const selectedIds = new Set(manual);
    const recommended = new Set<number>();
    let groups = catalogue.groups;
    const missing = new Set<number>();
    if (!blocking) {
        const remaining = new Map(groups.map(group => [group.id, group]));
        const ordered: Catalogue['groups'] = [];
        for (const id of manual.slice().reverse()) {
            const group = remaining.get(id);
            if (!group) missing.add(id);
            ordered.push(group ?? { id, title: `${complete ? 'Недоступна' : 'Загружается'} · ${id}` });
            remaining.delete(id);
        }
        // A ranking failure must not block manual selection.
        for (const { id } of await recommendationsFor(catalogue, settings).catch(() => [])) {
            const group = remaining.get(id);
            if (!group || settings.excluded?.includes(id)) continue;
            recommended.add(id);
            ordered.push(group);
            remaining.delete(id);
        }
        groups = [...ordered, ...remaining.values()];
    }
    const pages = Math.max(1, Math.ceil(groups.length / SUMMARY_PAGE_SIZE));
    const page = Math.min(requested, pages - 1);
    const start = page * SUMMARY_PAGE_SIZE;
    const visible = groups.slice(start, start + SUMMARY_PAGE_SIZE);
    const blocks: RichBlock[] = [
        heading(blocking ? 'Исключить из сводок' : 'Группы для сводок', 3),
        paragraph(blocking ? 'Нажми на группу, чтобы исключить её из всех сводок. Нажми ещё раз, чтобы вернуть.'
            : `Режим · <b>${MODE_LABELS[settings.mode]}</b>\n✅ Выбрано вручную · <b>${manual.length}</b>  ·  ⭐ Рекомендации\nОстальные — по последнему сообщению. Снятие ✅ не запрещает автоматический выбор. Чтобы отключить сводки из группы, нажми «Исключить группы».`),
    ];
    if (missing.size) blocks.push(paragraph(complete
        ? 'Часть отмеченных групп недоступна для сводок. Нажми на запись с ID, чтобы снять отметку.'
        : 'Названия отмеченных групп ещё загружаются. Обнови список через несколько секунд.'));
    if (unavailable) blocks.push(paragraph('Эта группа больше недоступна. Список обновлён.'));
    if (!visible.length) blocks.push(paragraph('Подходящих групп пока нет.'));
    if (visible.some(group => group.unknownSize)) blocks.push(footer('◷ Размер уточняется перед чтением. Группы от 1 000 участников пропускаются.'));
    const keyboard = new InlineKeyboard();
    for (const group of visible) {
        const muted = settings.excluded?.includes(group.id);
        const selected = selectedIds.has(group.id);
        const title = group.title.replace(/\s+/gu, ' ').trim();
        const suffix = groups.some(other => other.id !== group.id && other.title === group.title) ? ` · ${group.id}` : '';
        keyboard.text(`${muted ? '🔕' : blocking ? '➖' : selected ? '✅' : recommended.has(group.id) ? '⭐' : '▫️'} ${group.unknownSize ? '◷ ' : ''}${title}${suffix}`,
            blocking ? `cg:block:${page}:${group.id}:${muted ? 0 : 1}` : `cg:choose:${page}:${group.id}:${selected ? 0 : 1}`).row();
    }
    if (!complete && !blocking) keyboard.text('Обновить список', `cg:pick:${page}`).row();
    navigation(keyboard, blocking ? 'block' : 'pick', page, pages, complete);
    keyboard.text(blocking ? 'К ручному выбору' : '🔕 Исключить группы', `cg:${blocking ? 'pick' : 'block'}:${page}`).row();
    keyboard.text('Назад к режимам', 'cg:summary');
    return { blocks, keyboard };
}

function navigation(keyboard: InlineKeyboard, view: string, page: number, pages: number, complete = true) {
    if (pages <= 1) return;
    if (page > 0) keyboard.text('◀️', `cg:${view}:${page - 1}`);
    keyboard.text(`${page + 1}/${complete ? pages : "…"}`, 'cg:noop');
    if (page + 1 < pages) keyboard.text('▶️', `cg:${view}:${page + 1}`);
    keyboard.row();
}

async function recommendations(catalogue: Catalogue, requested: number, settings: GroupSummarySettings) {
    const ranked = await recommendationsFor(catalogue, settings);
    const pages = Math.ceil(ranked.length / ITEMS_PER_PAGE);
    const page = Math.max(0, Math.min(requested, pages - 1));
    const blocks: RichBlock[] = [
        heading('Рекомендации для сводок', 3),
        paragraph(settings.mode === 'smart' ? 'Умный выбор включён.' : 'Это предварительный просмотр. Режим не изменён.'),
    ];
    const keyboard = new InlineKeyboard();
    if (!catalogue.complete) blocks.push(paragraph('Часть групп ещё загружается. Обнови рекомендации через несколько секунд.'));
    if (!ranked.length) blocks.push(paragraph('Пока мало сигналов для подбора. Можно отметить группы вручную.'));
    for (const [i, group] of ranked.slice(page * ITEMS_PER_PAGE, (page + 1) * ITEMS_PER_PAGE).entries()) {
        const n = page * ITEMS_PER_PAGE + i + 1;
        const pinned = settings.ids.includes(group.id);
        const duplicate = catalogue.groups.some(other => other.id !== group.id && other.title === group.title);
        const title = group.title.replace(/\s+/gu, ' ').trim().slice(0, 100) + (duplicate ? ` · ${group.id}` : '');
        blocks.push(paragraph(`<b>${n}. ${esc(title)}</b> · ${esc(group.category)}\n${esc(group.reason.slice(0, 160))}`));
        keyboard.text(`${n} · ${pinned ? 'Снять отметку' : 'Закрепить'}`, `cg:recommend:${page}:${group.id}:${pinned ? 0 : 1}`)
            .text('🔕 Исключить', `cg:recommend:${page}:${group.id}:mute`).row();
    }
    navigation(keyboard, 'recommend', page, pages);
    if (!catalogue.complete) keyboard.text('Обновить рекомендации', 'cg:recommend:0').row();
    if (settings.mode !== 'smart') keyboard.text('Включить умный выбор', 'cg:mode:smart').row();
    keyboard.text('Выбрать группы вручную', 'cg:pick:0').row().text('Назад к режимам', 'cg:summary');
    return { blocks, keyboard };
}

function buildMainMenu(groups: ChatGroupEntity[], page = 0): { blocks: RichBlock[]; keyboard: InlineKeyboard } {
    const total = groups.length;
    const start = page * ITEMS_PER_PAGE;
    const pageGroups = groups.slice(start, start + ITEMS_PER_PAGE);

    const blocks: RichBlock[] = [heading('📂 Группы чатов', 3)];
    if (total === 0) {
        blocks.push(paragraph('Группы ещё не созданы.'));
    } else {
        pageGroups.forEach((g, i) => {
            blocks.push(heading(`${start + i + 1}. ${esc(g.name)}`, 4));
            if (g.chatNames.length > 0) {
                blocks.push(list(g.chatNames.map(c => esc(c))));
            }
        });
    }

    blocks.push(footer(TRACKING_SCOPE));
    const kb = new InlineKeyboard();

    pageGroups.forEach(g => {
        kb.text(`✏️ ${g.name}`, `cg:edit:${g.id}`).text(`🗑️`, `cg:del:${g.id}`).row();
    });

    // Пагинация
    const totalPages = Math.ceil(total / ITEMS_PER_PAGE);
    if (totalPages > 1) {
        if (page > 0) kb.text('◀️', `cg:page:${page - 1}`);
        kb.text(`${page + 1}/${totalPages}`, 'cg:noop');
        if (page < totalPages - 1) kb.text('▶️', `cg:page:${page + 1}`);
        kb.row();
    }

    kb.text('➕ Новая группа', 'cg:new').row().text('Назад к режимам', 'cg:summary');

    return { blocks, keyboard: kb };
}

function buildGroupDetailMenu(group: ChatGroupEntity): { blocks: RichBlock[]; keyboard: InlineKeyboard } {
    const trackingLabel = group.isTracking ? '🔕 Отключить сводки' : '📡 Включить сводки';
    const blocks: RichBlock[] = [
        heading(`✏️ ${esc(group.name)}`, 3),
        paragraph('<b>Чаты:</b>'),
    ];
    if (group.chatNames.length > 0) {
        blocks.push(list(group.chatNames.map((c, i) => `${i + 1}. ${esc(c)}`), true));
    } else {
        blocks.push(paragraph('В группе пока нет чатов.'));
    }
    blocks.push(footer(group.isTracking
        ? '📡 Подборка входит в режимы «Выбранные» и «Умный выбор». Изменить режим можно в /chatgroups.'
        : TRACKING_SCOPE));
    blocks.push(paragraph('Что сделать?'));

    const kb = new InlineKeyboard()
        .text('➕ Добавить чат', `cg:addchat:${group.id}`).row()
        .text('➖ Удалить чат', `cg:rmchat:${group.id}`).row()
        .text('🔁 Переименовать', `cg:rename:${group.id}`).row()
        .text(trackingLabel, `cg:track:${group.id}`).row()
        .text('🗑️ Удалить группу', `cg:del:${group.id}`).row()
        .text('◀️ Назад', 'cg:back').row();

    return { blocks, keyboard: kb };
}

export function registerChatGroupCommands(bot: Bot<BotContext>) {

    // ── Команда /chatgroups ────────────────────────────────────────────────────
    bot.command('chatgroups', async ctx => {
        if (!isOwnerChat(ctx)) return;
        delete ctx.session.chatGroupState;
        const { blocks, keyboard } = await summaryMenu(ctx.chat.id);
        await sendStructured(ctx.api as any, ctx.chat.id, blocks, { replyMarkup: keyboard });
    });

    bot.callbackQuery(/^cg:/, async (ctx, next) => {
        if (!isOwnerChat(ctx)) { await ctx.answerCallbackQuery(); return; }
        return next();
    });

    bot.callbackQuery(/^cg:(?:summary|mode:(off|selected|smart|all))$/, async ctx => {
        // Telegram may expire the acknowledgement while earlier updates are processing.
        void ctx.answerCallbackQuery().catch(() => undefined);
        const owner = config.allowedUserId;
        const mode = ctx.match[1];
        if (mode === 'off' || mode === 'selected' || mode === 'smart' || mode === 'all') {
            await setGroupSummaryMode(owner, mode);
            notifyChatGroupTrackerChange();
        }
        const { blocks, keyboard } = await summaryMenu(owner);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    bot.callbackQuery(/^cg:fb:(up|down|mute):(-\d{1,16}):([0-9a-f]{16})$/, async ctx => {
        const [, action, rawId, token] = ctx.match;
        const id = Number(rawId);
        const message = ctx.callbackQuery.message;
        const rows = message?.reply_markup?.inline_keyboard;
        // A callback payload alone is not proof this group was in the delivered summary.
        const row = rows?.findIndex(buttons => buttons.some(b => 'callback_data' in b && b.callback_data === ctx.callbackQuery.data));
        if (!message || message.from?.id !== ctx.me.id || !rows || row === undefined || row < 0 ||
            !Number.isSafeInteger(id) || id >= 0 || !(action === 'up' || action === 'down' || action === 'mute')) {
            await ctx.answerCallbackQuery('Оценка недоступна.').catch(() => undefined);
            return;
        }
        await recordGroupFeedback(config.allowedUserId, id, action, token);
        if (action === 'mute') notifyChatGroupTrackerChange(id);
        const label = action === 'mute' ? '🔕 Группа исключена' : action === 'up' ? '👍 Полезно' : '👎 Неинтересно';
        void ctx.answerCallbackQuery(label).catch(() => undefined);
        await editReplyMarkupIfChanged(ctx.api, message, {
            inline_keyboard: rows.map((buttons, i) => {
                if (i !== row) return buttons;
                if (action === 'mute') return [{ text: rows.length > 1 ? `${i + 1}. ${label}` : label, callback_data: 'cg:noop' }];
                return buttons.map(button => {
                    if (!('callback_data' in button)) return button;
                    const mark = button.callback_data === ctx.callbackQuery.data ? '✓ ' : '';
                    return { ...button, text: mark + button.text.replace(/^✓ /, '') };
                });
            }),
        });
    });

    bot.callbackQuery(/^cg:excluded:(\d{1,6})(?::(-\d{1,16}))?$/, async ctx => {
        void ctx.answerCallbackQuery().catch(() => undefined);
        const owner = config.allowedUserId;
        let { excluded = [] } = await getGroupSummarySettings(owner);
        const id = Number(ctx.match[2]);
        if (excluded.includes(id)) {
            await recordGroupFeedback(owner, id, 'restore', ctx.callbackQuery.id);
            notifyChatGroupTrackerChange(id);
            ({ excluded = [] } = await getGroupSummarySettings(owner));
        }
        // Restoring an exclusion must also work if Telegram is temporarily disconnected.
        const catalogue = excluded.length ? await listSummaryGroups().catch(() => undefined) : undefined;
        const pages = Math.ceil(excluded.length / SUMMARY_PAGE_SIZE);
        const page = Math.max(0, Math.min(Number(ctx.match[1]), pages - 1));
        const keyboard = new InlineKeyboard();
        for (const groupId of excluded.slice(page * SUMMARY_PAGE_SIZE, (page + 1) * SUMMARY_PAGE_SIZE)) {
            const group = catalogue?.groups.find(g => g.id === groupId);
            keyboard.text(`Вернуть · ${group ? group.title + ' · ' : ''}${groupId}`, `cg:excluded:${page}:${groupId}`).row();
        }
        navigation(keyboard, 'excluded', page, pages);
        keyboard.text('🔕 Исключить группы', 'cg:block:0').row().text('Назад к режимам', 'cg:summary');
        await editStructuredCtx(ctx, [heading('Исключения', 3),
            paragraph(excluded.length ? 'Возврат снимает запрет и сохраняет прежние ручные отметки.' : 'Исключённых групп нет.')],
            { replyMarkup: keyboard });
    });

    bot.callbackQuery(/^cg:(pick|choose|block|recommend):(\d{1,6})(?::(-\d{1,16}):(0|1|mute))?$/, async ctx => {
        void ctx.answerCallbackQuery().catch(() => undefined);
        const owner = config.allowedUserId;
        const [, view, rawPage, rawId, action] = ctx.match;
        const page = Number(rawPage);
        const id = Number(rawId);
        if ((view === 'pick' && rawId) || (view === 'choose' && !rawId) || (action === 'mute' && view !== 'recommend')) return;
        let catalogue: Catalogue;
        try {
            catalogue = await listSummaryGroups(view === 'recommend' ? 0 : page);
        } catch {
            await editStructuredCtx(ctx, [paragraph('Список групп пока недоступен. Повтори действие через несколько секунд.')], {
                replyMarkup: new InlineKeyboard().text('Повторить', ctx.match[0]).row().text('Назад к режимам', 'cg:summary'),
            });
            return;
        }
        let settings = await getGroupSummarySettings(owner);
        const removingSaved = view === 'choose' && action === '0' && manualIds(settings).includes(id);
        const unavailable = !!rawId && !removingSaved && (!Number.isSafeInteger(id) || !catalogue.groups.some(group => group.id === id));
        if (rawId && !unavailable) {
            const muted = !!settings.excluded?.includes(id);
            const blocking = view === 'block' || action === 'mute';
            const enabled = blocking ? muted : settings.ids.includes(id) && !muted;
            const requested = action !== '0';
            if (enabled !== requested) {
                if (blocking) await recordGroupFeedback(owner, id, requested ? 'mute' : 'restore', ctx.callbackQuery.id);
                else await toggleSummaryGroup(owner, id, requested);
                notifyChatGroupTrackerChange(id);
                settings = await getGroupSummarySettings(owner);
            }
        }
        const { blocks, keyboard } = view === 'recommend' ? await recommendations(catalogue, page, settings)
            : await picker(catalogue, view === 'choose' && action === '1' && !unavailable ? 0 : page, settings, unavailable, view === 'block');
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: quick-save после inline-анализа нескольких чатов ───────────
    bot.callbackQuery('cg:quicksave', async (ctx) => {
        await ctx.answerCallbackQuery();
        const pending = ctx.session.chatGroupState?.pendingChatNames;
        if (!pending?.length) {
            await ctx.reply('Нет чатов для сохранения. Используй /chatgroups чтобы создать группу вручную.');
            return;
        }
        ctx.session.chatGroupState = { step: 'awaiting_name', pendingChatNames: pending };
        const list = pending.map(c => `• ${c}`).join('\n');
        await ctx.reply(`Введи название для новой группы с этими чатами:\n\n${list}`);
    });

    // ── Callback: пагинация ────────────────────────────────────────────────────
    bot.callbackQuery(/^cg:page:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const page = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        const groups = await ChatGroupRepository.findAll(chatId);
        const { blocks, keyboard } = buildMainMenu(groups, page);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: noop (заголовок пагинации) ──────────────────────────────────
    bot.callbackQuery('cg:noop', async (ctx) => { await ctx.answerCallbackQuery(); });

    // ── Callback: назад в список ──────────────────────────────────────────────
    bot.callbackQuery('cg:back', async (ctx) => {
        await ctx.answerCallbackQuery();
        const chatId = ctx.chat?.id;
        if (!chatId) return;
        delete ctx.session.chatGroupState;

        const groups = await ChatGroupRepository.findAll(chatId);
        const { blocks, keyboard } = buildMainMenu(groups);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: новая группа ────────────────────────────────────────────────
    bot.callbackQuery('cg:new', async (ctx) => {
        await ctx.answerCallbackQuery();
        ctx.session.chatGroupState = { step: 'awaiting_name' };
        await ctx.reply('Введи название новой группы (например: Рабочие чаты)');
    });

    // ── Callback: открыть детали группы для редактирования ────────────────────
    bot.callbackQuery(/^cg:edit:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        const groups = await ChatGroupRepository.findAll(chatId);
        const group = groups.find(g => g.id === id);
        if (!group) { await ctx.answerCallbackQuery('Группа не найдена'); return; }

        const { blocks, keyboard } = buildGroupDetailMenu(group);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: удалить группу ──────────────────────────────────────────────
    bot.callbackQuery(/^cg:del:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        await ChatGroupRepository.delete(id);

        const chatId = ctx.chat?.id;
        if (!chatId) return;
        const groups = await ChatGroupRepository.findAll(chatId);
        const { blocks, keyboard } = buildMainMenu(groups);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: добавить чат в группу ───────────────────────────────────────
    bot.callbackQuery(/^cg:addchat:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        const groups = await ChatGroupRepository.findAll(chatId);
        const group = groups.find(g => g.id === id);
        if (!group) return;

        ctx.session.chatGroupState = { step: 'awaiting_chats', editGroupId: id, editGroupName: group.name };
        await ctx.reply(
            `Перечисли названия чатов, которые хочешь добавить в группу «${group.name}», через запятую или с новой строки:`
        );
    });

    // ── Callback: удалить чат из группы ───────────────────────────────────────
    bot.callbackQuery(/^cg:rmchat:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        const groups = await ChatGroupRepository.findAll(chatId);
        const group = groups.find(g => g.id === id);
        if (!group) return;

        if (group.chatNames.length === 0) {
            await ctx.answerCallbackQuery('В группе нет чатов');
            return;
        }

        ctx.session.chatGroupState = { step: 'awaiting_remove_chat', editGroupId: id, editGroupName: group.name };

        const listItems = group.chatNames.map((c, i) => `${i + 1}. ${esc(c)}`);
        const blocks: RichBlock[] = [
            paragraph(`Напиши номер или название чата, который хочешь убрать из «${esc(group.name)}»:`),
            list(listItems, true),
        ];
        await sendStructured(ctx.api as any, chatId, blocks);
    });

    // ── Callback: включить/выключить отслеживание ─────────────────────────────
    bot.callbackQuery(/^cg:track:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        if (ctx.chat?.type !== 'private' || chatId !== config.allowedUserId || ctx.from.id !== chatId) return;
        const groups = await ChatGroupRepository.findAll(chatId);
        const group = groups.find(g => g.id === id);
        if (!group) return;
        const isNowTracking = !group.isTracking;
        if (!await ChatGroupRepository.setTracking(id, chatId, isNowTracking)) return;
        group.isTracking = isNowTracking;
        notifyChatGroupTrackerChange();

        const statusBlocks: RichBlock[] = isNowTracking
            ? [
                paragraph(TRACKING_SCOPE),
                paragraph(`✅ Подборка «${esc(group.name)}» добавлена в режимы «Выбранные» и «Умный выбор».`),
                paragraph('Проверь режим сводок в /chatgroups.'),
            ]
            : [paragraph(`🔕 Подборка «${esc(group.name)}» исключена из режимов «Выбранные» и «Умный выбор». Отдельно выбранные группы сохраняются.`)];

        await sendStructured(ctx.api as any, chatId, statusBlocks);

        const { blocks, keyboard } = buildGroupDetailMenu(group);
        await editStructuredCtx(ctx, blocks, { replyMarkup: keyboard });
    });

    // ── Callback: переименовать группу ────────────────────────────────────────
    bot.callbackQuery(/^cg:rename:(\d+)$/, async (ctx) => {
        await ctx.answerCallbackQuery();
        const id = parseInt(ctx.match[1]);
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        const groups = await ChatGroupRepository.findAll(chatId);
        const group = groups.find(g => g.id === id);
        if (!group) return;

        ctx.session.chatGroupState = { step: 'awaiting_name', editGroupId: id, editGroupName: group.name };
        await ctx.reply(`Введи новое название для группы «${group.name}»:`);
    });

    // ── Обработка текстовых ответов пользователя ──────────────────────────────
    bot.on('message:text', async (ctx, next) => {
        const watchState = ctx.session.chatPromptWatchState;
        if (watchState && watchState.expiresAt > Date.now()) return next();
        if (watchState) delete ctx.session.chatPromptWatchState;

        const state = ctx.session.chatGroupState;
        if (!state || !isOwnerChat(ctx)) return next();

        const text = ctx.message.text.trim();
        const chatId = ctx.chat?.id;
        if (!chatId) return next();

        // Шаг 1: ожидаем название группы
        if (state.step === 'awaiting_name') {
            if (!text) {
                await ctx.reply('Название не может быть пустым. Попробуй ещё раз:');
                return;
            }

            if (state.editGroupId) {
                // Переименование существующей группы
                const groups = await ChatGroupRepository.findAll(chatId);
                const group = groups.find(g => g.id === state.editGroupId);
                if (groups.some(g => g.id !== state.editGroupId && g.name.toLowerCase() === text.toLowerCase())) {
                    await ctx.reply('Подборка с таким названием уже есть. Введи другое название.');
                    return;
                }
                const renamed = group && await ChatGroupRepository.rename(group.id, chatId, text);
                delete ctx.session.chatGroupState;
                await ctx.reply(renamed ? `✅ Группа переименована в «${text}».` : 'Подборка больше недоступна.');
            } else if (state.pendingChatNames?.length) {
                // Quick-save: имя группы получено, чаты уже известны
                const saved = await ChatGroupRepository.save(chatId, text, state.pendingChatNames);
                delete ctx.session.chatGroupState;
                const blocks: RichBlock[] = [
                    paragraph(`✅ Группа «${esc(saved.name)}» сохранена!`),
                    list(saved.chatNames.map(c => esc(c))),
                    footer(`Теперь можешь писать: «Проанализируй ${esc(saved.name)}».`),
                ];
                await sendStructured(ctx.api as any, chatId, blocks);
            } else {
                // Новая группа — запрашиваем чаты
                ctx.session.chatGroupState = { step: 'awaiting_chats', groupName: text };
                await ctx.reply(
                    `Отлично! Теперь перечисли названия Telegram-чатов для группы «${text}» — через запятую или с новой строки. Названия должны совпадать с тем, как чаты называются в Telegram.`
                );
            }
            return;
        }

        // Шаг 2: ожидаем список чатов (создание новой или добавление в существующую)
        if (state.step === 'awaiting_chats') {
            const parsed = text
                .split(/[\n,]+/)
                .map(s => s.trim())
                .filter(Boolean);

            if (parsed.length === 0) {
                await ctx.reply(getBotGenderedText('Не нашла', 'Не нашёл') + ' ни одного названия чата. Перечисли их через запятую или с новой строки:');
                return;
            }

            if (state.editGroupId && state.editGroupName) {
                // Добавление чатов в существующую группу
                const groups = await ChatGroupRepository.findAll(chatId);
                const group = groups.find(g => g.id === state.editGroupId);
                if (group) {
                    const merged = Array.from(new Set([...group.chatNames, ...parsed]));
                    await ChatGroupRepository.updateChatNames(group.id, merged);
                    delete ctx.session.chatGroupState;
                    const blocks: RichBlock[] = [
                        paragraph(`✅ Группа «${esc(group.name)}» обновлена:`),
                        list(merged.map(c => esc(c))),
                    ];
                    await sendStructured(ctx.api as any, chatId, blocks);
                }
            } else if (state.groupName) {
                // Создание новой группы
                const saved = await ChatGroupRepository.save(chatId, state.groupName, parsed);
                delete ctx.session.chatGroupState;
                const blocks: RichBlock[] = [
                    paragraph(`✅ Группа «${esc(saved.name)}» сохранена!`),
                    list(parsed.map(c => esc(c))),
                    footer(`Теперь можешь писать: «Проанализируй ${esc(saved.name)}».`),
                ];
                await sendStructured(ctx.api as any, chatId, blocks);
            }
            return;
        }

        // Шаг 3: ожидаем название/номер чата для удаления
        if (state.step === 'awaiting_remove_chat' && state.editGroupId) {
            const groups = await ChatGroupRepository.findAll(chatId);
            const group = groups.find(g => g.id === state.editGroupId);
            if (!group) {
                delete ctx.session.chatGroupState;
                return next();
            }

            // Попытка разобрать как номер
            const idx = parseInt(text);
            let toRemove: string | undefined;
            if (!isNaN(idx) && idx >= 1 && idx <= group.chatNames.length) {
                toRemove = group.chatNames[idx - 1];
            } else {
                toRemove = group.chatNames.find(c => c.toLowerCase() === text.toLowerCase());
            }

            if (!toRemove) {
                await ctx.reply(`${getBotGenderedText('Не нашла', 'Не нашёл')} чат «${text}» в группе. Попробуй ещё раз (номер или точное название):`);
                return;
            }

            const updated = group.chatNames.filter(c => c !== toRemove);
            await ChatGroupRepository.updateChatNames(group.id, updated);
            delete ctx.session.chatGroupState;

            if (updated.length === 0) {
                await ctx.reply(`✅ Удалён чат «${toRemove}». В группе «${group.name}» больше нет чатов.`);
            } else {
                const blocks: RichBlock[] = [
                    paragraph(`✅ Удалён чат «${esc(toRemove)}» из группы «${esc(group.name)}».`),
                    paragraph('<b>Осталось:</b>'),
                    list(updated.map(c => esc(c))),
                ];
                await sendStructured(ctx.api as any, chatId, blocks);
            }
            return;
        }

        return next();
    });
}
