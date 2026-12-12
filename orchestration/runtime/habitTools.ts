import { USER_TIMEZONE } from '../../constants';
import { isBackgroundFeatureEnabled } from '../../services/backgroundFeatureService';
import { habitCard } from '../../handlers/habitCards';
import { habitDay, HabitStore, type Habit, type HabitMode } from '../../services/habits';
import { getZonedDateKey } from '../../utils/time';
import { objectSchema, textSchema } from './registry';
import type { ToolDefinition, ToolOutput } from './types';

export type HabitAction = 'show' | 'create' | 'mark' | 'unmark' | 'schedule' | 'unschedule';
const writeActions: HabitAction[] = ['create', 'mark', 'unmark', 'schedule', 'unschedule'];
const date = textSchema('Сегодня = today, вчера = yesterday, иначе YYYY-MM-DD. Используй дату, указанную владельцем.', 10);
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').trim();
const ask = (question: string, data?: unknown): ToolOutput => ({
    status: 'needs_input', summary: question, question, data, result: { responseText: question },
});
const failed = (summary: string): ToolOutput => ({ status: 'failed', summary, result: { responseText: summary } });

export function habitTools(store = new HabitStore()): ToolDefinition[] {
    const selection = { query: textSchema('Название привычки или ID из результатов habits.show. Пропусти, чтобы выбрать из своих привычек.', 120) };
    return [{
        name: 'habits.show', skill: 'habits', ownerOnly: true, privateOnly: true, effect: 'read',
        description: 'Показать счётчик привычки или список привычек владельца.',
        inputSchema: objectSchema(selection, []),
        async execute(args, ctx) {
            const habits = await store.list(ctx.ctx.from!.id);
            if (!habits.length) return failed('Привычек пока нет. Можно написать «отслеживай дни, когда я читаю».');
            const selected = selectHabit(habits, args.query, ctx.clarificationObservation?.data, ctx.continuationAnswer);
            if (!selected) return choose(habits, args.query, ctx.clarificationObservation?.data, ctx.continuationAnswer);
            const view = await store.snapshot(ctx.ctx.from!.id, selected.id, new Date());
            if (!view) return failed('Привычка недоступна.');
            return cardOutput(view, ctx.ctx.sessionStorageKey);
        },
    }, {
        name: 'habits.change', skill: 'habits', ownerOnly: true, privateOnly: true, effect: 'state',
        description: 'Выполнить явно запрошенное создание, отметку, удаление отметки или настройку ежедневной карточки.',
        inputSchema: objectSchema({
            ...selection, action: { type: 'string', enum: writeActions },
            mode: { type: 'string', enum: ['streak', 'since_event'] }, day: date,
            time: textSchema('Явно указанное локальное время HH:mm. Если названо только время суток, пропусти поле для уточнения.', 5),
        }, ['action']),
        async execute(args, ctx) {
            const action = args.action as HabitAction;
            if (![ctx.classification, ...(ctx.classification.subIntents ?? [])].some(item =>
                item.intent === 'ПРИВЫЧКИ' && item.details?.habitAction === action)) return failed('Для изменения нужна явная просьба владельца.');
            if (ctx.isForwarded || ctx.recurringTaskRun) return failed('Отметку может изменить владелец в личном диалоге.');
            const owner = ctx.ctx.from!.id;
            const now = new Date();
            const prior = ctx.clarificationObservation?.data as { id?: string; field?: string; title?: string; mode?: HabitMode } | undefined;
            const answer = ctx.continuationAnswer?.trim();
            const supplied = (field: string) => prior?.field === field && answer ? answer : String(args[field] ?? '');
            if (action === 'create') {
                const title = (prior?.title ?? supplied('query')).trim();
                if (!title || title.length > 120 || /[\r\n\x00]/u.test(title)) return ask('Как назвать привычку?', { field: 'query' });
                const choice = normalize(supplied('mode')).replace(/[.!]$/u, '');
                const mode = prior?.mode ?? (/^(?:1|серия|серию|дни подряд|streak)$/u.test(choice) ? 'streak'
                    : /^(?:2|дни с последнего события|с последнего события|since_event)$/u.test(choice) ? 'since_event' : undefined);
                if (!mode) return ask('Что считать? Ответь номером.\n1. Серия дней подряд\n2. Дни с последнего события', { field: 'mode', title });
                const day = habitDay(supplied('day'), getZonedDateKey(now, USER_TIMEZONE));
                if (!day && (mode === 'since_event' || supplied('day')))
                    return ask('Когда было событие? Напиши «сегодня», «вчера» или дату ГГГГ-ММ-ДД.', { field: 'day', title, mode });
                const habit = await store.create(owner, title, mode, USER_TIMEZONE, day);
                const view = await store.snapshot(owner, habit.id, now);
                if (!view) return failed('Не удалось показать сохранённую привычку.');
                return cardOutput(view, ctx.ctx.sessionStorageKey);
            }
            const habits = await store.list(owner);
            if (!habits.length) return failed('Привычек пока нет.');
            const selected = selectHabit(habits, prior?.id ?? args.query, ctx.clarificationObservation?.data, answer);
            if (!selected) return choose(habits, args.query, ctx.clarificationObservation?.data, ctx.continuationAnswer);
            if (action === 'schedule' || action === 'unschedule') {
                const time = supplied('time');
                if (action === 'schedule' && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(time))
                    return ask('Во сколько присылать карточку? Напиши время в формате ЧЧ:ММ.', { id: selected.id, field: 'time' });
                if (!await store.schedule(owner, selected.id, action === 'schedule' ? time : null, now))
                    return failed('Не удалось изменить расписание. Возможно, карточка сейчас отправляется.');
                let summary = `Рассылка «${selected.title}» отключена. Отметки сохранены.`;
                if (action === 'schedule') {
                    const enabled = await isBackgroundFeatureEnabled('recurringTasks').catch(() => false);
                    summary = enabled
                        ? `Карточка «${selected.title}» будет приходить ежедневно в ${time} (${selected.timezone}).`
                        : `Расписание «${selected.title}» сохранено на ${time} (${selected.timezone}). Отправка приостановлена. Проверь настройки фоновых регулярных задач.`;
                }
                return { status: 'ok', summary, result: { responseText: summary } };
            }
            const day = habitDay(supplied('day') || (action === 'mark' ? 'today' : ''), getZonedDateKey(now, selected.timezone));
            if (!day) return ask('За какую дату изменить отметку? Напиши «сегодня», «вчера» или дату ГГГГ-ММ-ДД.', { id: selected.id, field: 'day' });
            const view = await store.snapshot(owner, selected.id, now, { day, remove: action === 'unmark' });
            return view ? cardOutput(view, ctx.ctx.sessionStorageKey) : failed('Привычка недоступна.');
        },
    }];
}

function cardOutput(view: NonNullable<Awaited<ReturnType<HabitStore['snapshot']>>>, sessionKey?: string): ToolOutput {
    const result = habitCard(view);
    if (sessionKey?.startsWith('api:')) result.keyboard = undefined;
    return { status: 'ok', summary: result.responseText, result, data: view.habit };
}

const nextPage = /^дальше[.!]?$/iu;

function selectHabit(habits: Habit[], query: unknown, prior: unknown, answer?: string): Habit | undefined {
    const choices = (prior as { choices?: string[] } | undefined)?.choices;
    if (choices && answer) {
        if (nextPage.test(answer.trim())) return;
        const ordinal = /^\d{1,2}$/u.test(answer.trim()) ? Number(answer.trim()) : 0;
        if (ordinal) return habits.find(item => item.id === choices[ordinal - 1]);
        query = answer;
        habits = habits.filter(item => choices.includes(item.id));
    }
    if (typeof query !== 'string' || !query.trim()) return habits.length === 1 ? habits[0] : undefined;
    const matches = habits.filter(item => item.id === query || normalize(item.title) === normalize(query));
    return matches.length === 1 ? matches[0] : undefined;
}

function choose(habits: Habit[], query: unknown, prior: unknown, answer?: string): ToolOutput {
    const page = prior as { offset?: number; choices?: string[] } | undefined;
    const matches = typeof query === 'string' ? habits.filter(item => normalize(item.title) === normalize(query)) : [];
    const candidates = matches.length ? matches : habits;
    const next = page?.choices && nextPage.test(answer?.trim() ?? '');
    const start = (page?.offset ?? 0) + (next ? 10 : 0);
    const offset = start < candidates.length ? start : 0;
    const options = candidates.slice(offset, offset + 10);
    return ask('Какую привычку выбрать? Ответь номером.\n' + options.map((item, index) =>
        `${index + 1}. ${item.title} · ${item.mode === 'streak' ? 'серия' : 'дни с события'}`).join('\n') +
        (candidates.length > 10 ? '\nНапиши «дальше», чтобы сменить страницу.' : ''),
    { choices: options.map(item => item.id), offset });
}
