import assert from "node:assert/strict";
import { describe, test } from "node:test";
import bigInt from "big-integer";
import { Api, TelegramClient } from "telegram";
import { RPCError } from "telegram/errors";
import { getZonedDateKey } from "../utils/time";
import { USER_TIMEZONE } from "../constants";
import { config } from "../config";
import { dmMessageKey, selectAgedUnreadMessages, syncUnreadMessagesFromTelegram } from "../services/dmReportScheduler";
import {
    InboxThreadCandidate,
    normalizeLLMItems,
    runGuardian,
    guardianPromptContext,
    shouldCheckInboxGuardian,
    selectDaytimeContext,
    selectIncomingDaytimeFocusIds,
    sendDaytimeReflection,
    shouldRunDaytimeReflection,
    hasDaytimeSourceOverlap,
    filterDaytimeSourcesFromThreads,
} from "../services/inboxGuardianScheduler";
import { StoredMessage } from "../stores/MessageStore";
import { MessageStore } from "../stores/MessageStore";

import * as telegram from "../services/telegram";
import * as features from "../services/backgroundFeatureService";
import * as completion from "../ai/chatCompletion";
import * as rich from "../utils/richMessage";
import { currentAccountAiOperation } from "../ai/accountPolicy";
import { AppDataSource } from "../data-source";

function message(id: number, ageMinutes: number, chatId = "chat"): StoredMessage & { chatId: string } {
    return {
        chatId,
        id,
        senderId: chatId,
        senderName: "Тестовый контакт",
        text: `Сообщение ${id}`,
        date: new Date(Date.now() - ageMinutes * 60_000),
        isRead: false,
        isBot: false,
    };
}

describe("DM Report", () => {
    test("waits for unread age and only includes Telegram-confirmed unread", () => {
        const oldUnread = message(1, 31);
        const freshUnread = message(2, 29);
        const staleLocal = message(3, 60);
        const confirmed = new Set([dmMessageKey("chat", 1), dmMessageKey("chat", 2)]);

        const selected = selectAgedUnreadMessages(
            [{ chatId: "chat", messages: [oldUnread, freshUnread, staleLocal] }],
            confirmed,
            {},
            Date.now(),
            30 * 60_000,
        );

        assert.deepEqual(selected.map(item => item.id), [1]);
    });

    test("uses chatId with messageId and suppresses already reported messages after restart", () => {
        const firstChat = message(7, 60, "a");
        const secondChat = message(7, 60, "b");
        const confirmed = new Set([dmMessageKey("a", 7), dmMessageKey("b", 7)]);
        const persisted = { [dmMessageKey("a", 7)]: "2026-07-21T10:00:00.000Z" };

        const selected = selectAgedUnreadMessages(
            [
                { chatId: "a", messages: [firstChat] },
                { chatId: "b", messages: [secondChat] },
            ],
            confirmed,
            persisted,
            Date.now(),
            30 * 60_000,
        );

        assert.deepEqual(selected.map(item => item.chatId), ["b"]);
    });

    test("restores only Telegram unread dialogs and applies reads from another client", async () => {
        const store = MessageStore.getInstance();
        store.clear();
        store.addMessage("42", message(3, 60));
        const user = new Api.User({ id: bigInt(42), firstName: "Контакт Альфа" });
        const peer = new Api.PeerUser({ userId: bigInt(42) });
        const rawDialog = new Api.Dialog({
            peer,
            topMessage: 5,
            readInboxMaxId: 3,
            readOutboxMaxId: 0,
            unreadCount: 2,
            unreadMentionsCount: 0,
            unreadReactionsCount: 0,
            notifySettings: new Api.PeerNotifySettings({}),
        });
        const readUser = new Api.User({ id: bigInt(84), firstName: "Прочитанный" });
        const readPeer = new Api.PeerUser({ userId: bigInt(84) });
        let fetchedUnread = 0;
        let fetchedRead = 0;
        let requestedDialogLimit = 0;
        const client = {
            getDialogs: async (options: { limit: number }) => {
                requestedDialogLimit = options.limit;
                return [
                    { isUser: true, entity: user, id: bigInt(42), dialog: rawDialog, unreadCount: 2, inputEntity: peer, name: "Контакт Альфа" },
                    { isUser: true, entity: readUser, id: bigInt(84), dialog: { readInboxMaxId: 99 }, unreadCount: 0, inputEntity: readPeer, name: "Прочитанный" },
                ];
            },
            getMessages: async (input: unknown, options: { minId: number }) => {
                if (input === readPeer) {
                    fetchedRead += 1;
                    return [];
                }
                assert.equal(input, peer);
                assert.equal(options.minId, 3);
                fetchedUnread += 1;
                return [4, 5].map(id => new Api.Message({ id, peerId: peer, date: Math.floor(Date.now() / 1000), message: `m${id}`, out: false,
                    fromId: id === 4 ? new Api.PeerChannel({ channelId: bigInt(901) }) : undefined,
                    replyTo: id === 5 ? new Api.MessageReplyHeader({ replyToMsgId: 4 }) : undefined,
                    entities: id === 5 ? [new Api.MessageEntityBlockquote({ offset: 0, length: 2 })] : undefined }));
            },
        } as unknown as TelegramClient;

        const confirmed = await syncUnreadMessagesFromTelegram(client, store);
        assert.equal(fetchedUnread, 1);
        assert.equal(fetchedRead, 0);
        assert.equal(requestedDialogLimit, config.dmReportDialogLimit);
        assert.deepEqual([...confirmed], [dmMessageKey("42", 4), dmMessageKey("42", 5)]);
        assert.equal(store.getMessages("42").find(item => item.id === 3)?.isRead, true);
        assert.equal(store.getMessages("42").find(item => item.id === 4)?.hasUnknownSender, true);
        assert.equal(store.getMessages("42").find(item => item.id === 5)?.replyToMessageId, 4);
        assert.equal(store.getMessages("42").find(item => item.id === 5)?.hasNestedQuote, true);
        assert.equal(store.getMessages("42").find(item => item.id === 5)?.hasUnknownSender, false);
    });
});

describe("Inbox Guardian reflection", () => {
    const thread: InboxThreadCandidate = {
        chatId: "42",
        senderName: "Тестовый контакт",
        lastIncomingAt: new Date(),
        latestAt: new Date(),
        messages: [message(101, 60)],
    };

    test("requires opinion, real sources and limits output to three observations", () => {
        const complete = {
            signalType: "request" as const,
            observation: "Тестовый контакт ждёт срок документа",
            whyImportant: "Без срока работа заблокирована",
            kiraView: "Я бы не отвечала общим «скоро»",
            suggestedAction: "Назвать дату",
            sourceMessageIds: [101],
            confidence: 0.9,
        };
        const result = normalizeLLMItems({
            items: [
                { chatId: "42", ...complete },
                { chatId: "43", ...complete },
                { chatId: "44", ...complete },
                { chatId: "45", ...complete },
            ],
        }, [
            thread,
            { ...thread, chatId: "43" },
            { ...thread, chatId: "44" },
            { ...thread, chatId: "45" },
        ]);

        assert.equal(result.length, 3);
        assert.ok(result.every(item => item.kiraView && item.sourceMessageIds[0] === 101));
    });

    test("a useful suggestion is not an outstanding action without matching evidence and authorship", () => {
        const messages = [
            { ...message(100, 65), isOwn: true, text: "Участие подтверждаю, пришлю программу." },
            { ...message(101, 60), text: "Хорошо." },
        ];
        const advice = { chatId: "42", observation: "Участие согласовано", signalType: "commitment",
            whyImportant: "Дату уже выбрали", kiraView: "Я бы заранее обсудила формат",
            suggestedAction: "Уточнить формат", sourceMessageIds: [100, 101], confidence: .93 };
        const normalize = (item: Parameters<typeof normalizeLLMItems>[0]) =>
            normalizeLLMItems(item, [{ ...thread, messages }])[0];
        assert.equal(normalize({ items: [advice] }).openAction, undefined);
        const pending = { messageId: 100, quote: "пришлю программу", action: "Прислать программу" };
        const task = normalize({ items: [{ ...advice, pending }] });
        assert.equal(task.openAction, pending.action);
        assert.notEqual(task.openAction, advice.suggestedAction);
        for (const invalid of [{ ...pending, quote: "пришлю билеты" }, { ...pending, messageId: 101, quote: "Хорошо" },
            { ...pending, messageId: 999 }, { ...pending, quote: " " }]) {
            assert.equal(normalize({ items: [{ ...advice, pending: invalid }] }).openAction, undefined);
        }
        const request = { ...advice, signalType: "request", pending: { ...pending, messageId: 101, quote: "Пришли программу" } };
        messages[1].text = "Пришли программу";
        assert.equal(normalize({ items: [request] }).openAction, pending.action);
        assert.equal(normalize({ items: [{ ...request, sourceMessageIds: [100] }] }).openAction, undefined);
    });

    test("suppresses unread-only and ungrounded AI output", () => {
        const base = {
            chatId: "42",
            observation: "Сообщение не прочитано",
            whyImportant: "Оно ждёт",
            kiraView: "Стоит открыть",
            suggestedAction: "Прочитать",
            confidence: 0.95,
        };
        assert.deepEqual(normalizeLLMItems({ items: [
            { ...base, signalType: "unread", sourceMessageIds: [101] },
            { ...base, signalType: "request", sourceMessageIds: [999] },
            { ...base, signalType: "request", sourceMessageIds: [101, 999] },
            { ...base, signalType: "request", sourceMessageIds: [101], confidence: NaN },
        ] }, [thread]), []);
    });

    test("forwarded text cannot establish an obligation", () => {
        const candidate = { ...thread, messages: [{ ...message(101, 60), isForwarded: true }] };
        assert.deepEqual(normalizeLLMItems({ items: [{
            chatId: "42", observation: "Обещание", whyImportant: "Ждут документ", kiraView: "Стоит проверить",
            suggestedAction: "Проверить срок", signalType: "commitment", confidence: .98, sourceMessageIds: [101],
        }] }, [candidate]), []);
    });

    test("daytime mode requires a source from the new fragment and higher confidence", () => {
        const item = {
            chatId: "42",
            signalType: "plan_change" as const,
            observation: "Срок встречи изменился",
            whyImportant: "Старый план больше не действует",
            kiraView: "Я бы сразу перепроверила календарь",
            suggestedAction: "Подтвердить новое время",
            sourceMessageIds: [101],
            confidence: 0.81,
        };
        assert.deepEqual(normalizeLLMItems({ items: [item] }, [thread], {
            maxItems: 1,
            minConfidence: 0.82,
            requiredSourceMessageIds: new Set([202]),
        }), []);

        const newThread = { ...thread, messages: [...thread.messages, message(202, 1)] };
        const result = normalizeLLMItems({ items: [{
            ...item,
            sourceMessageIds: [101, 202],
            confidence: 0.9,
        }] }, [newThread], {
            maxItems: 1,
            minConfidence: 0.82,
            requiredSourceMessageIds: new Set([202]),
        });
        assert.equal(result.length, 1);
        assert.deepEqual(result[0].sourceMessageIds, [101, 202]);
    });

    test("daytime context keeps focus messages outside the newest-message window", () => {
        const messages = Array.from({ length: 14 }, (_, index) => message(200 + index, index + 1));
        const focused = messages[13];
        const selected = selectDaytimeContext(messages, new Set([focused.id]));

        assert.equal(selected.length, 13);
        assert.ok(selected.some(item => item.id === focused.id));
    });

    test("daytime reflection accepts direct incoming messages as its new fragment", () => {
        const incoming = message(301, 2);
        const outgoing = { ...message(302, 1), isOwn: true };
        const forwarded = { ...message(303, 1), isForwarded: true };

        assert.deepEqual(
            [...selectIncomingDaytimeFocusIds([outgoing, incoming, forwarded], [incoming.id, outgoing.id, forwarded.id])],
            [incoming.id],
        );
        assert.deepEqual(
            [...selectIncomingDaytimeFocusIds([outgoing, incoming, forwarded], [outgoing.id, forwarded.id])],
            [],
        );
    });

    test("daytime reflection can be disabled independently", async () => {
        const original = config.daytimeReflectionEnabled;
        config.daytimeReflectionEnabled = false;
        try {
            const sent = await sendDaytimeReflection({} as never, { chatId: "42", currentMessageIds: [101] });
            assert.equal(sent, false);
        } finally {
            config.daytimeReflectionEnabled = original;
        }
    });

    test("daytime reflection skips model usage when only a forward triggered it", async t => {
        const chatId = "synthetic-forward-chat";
        const store = MessageStore.getInstance();
        const quietHours = config.kiraLifeProactiveQuietHoursEnabled;
        config.kiraLifeProactiveQuietHoursEnabled = false;
        t.after(() => {
            config.kiraLifeProactiveQuietHoursEnabled = quietHours;
            store.clear();
        });
        store.addMessage(chatId, { ...message(401, 3, chatId), isForwarded: true });
        const feature = t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
        const model = t.mock.method(completion, 'createChatCompletionForTask', async () => {
            throw Error('A forwarded trigger has no eligible evidence');
        });
        assert.equal(await sendDaytimeReflection({} as never, { chatId, currentMessageIds: [401] }), false);
        assert.equal(feature.mock.callCount(), 1);
        assert.equal(model.mock.callCount(), 0);
    });

    test("daytime reflection requires a critical signal and allows only two cards per day", () => {
        assert.equal(shouldRunDaytimeReflection(false, 0), false);
        assert.equal(shouldRunDaytimeReflection(true, 0), true);
        assert.equal(shouldRunDaytimeReflection(true, 1), true);
        assert.equal(shouldRunDaytimeReflection(true, 2), false);
    });

    test("evening guardian suppresses sources already shown during the day", () => {
        const item = { chatId: "42", sourceMessageIds: [101, 102] };
        assert.equal(hasDaytimeSourceOverlap(item, new Set(["42:102"])), true);
        assert.equal(hasDaytimeSourceOverlap(item, new Set(["43:102"])), false);
    });

    test("removes daytime sources before evening Guardian analysis but keeps newer messages", () => {
        const older = message(101, 120, "42");
        const newer = message(102, 30, "42");
        const filtered = filterDaytimeSourcesFromThreads([{
            ...thread,
            messages: [older, newer],
            lastIncomingAt: older.date,
            latestAt: newer.date,
        }], new Set(["42:101"]));

        assert.equal(filtered.length, 1);
        assert.deepEqual(filtered[0].messages.map(item => item.id), [102]);
        assert.equal(filtered[0].lastIncomingAt.getTime(), newer.date.getTime());
    });
});

test("evening report reads personal history after restart without dmReport and retries a failed analysis", async t => {
    const original = config.allowedUserId;
    config.allowedUserId = 987654;
    t.after(() => { config.allowedUserId = original; });
    MessageStore.getInstance().clear();
    const flags = new Set<string>();
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) => {
        flags.add(feature);
        return feature === 'inboxGuardian';
    });
    const data = new Map<string, string>();
    const manager = {
        getRepository: () => ({
            findOneBy: async ({ key }: any) => data.has(key) ? { value: data.get(key) } : null,
            upsert: async ({ key, value }: any) => data.set(key, value),
        }),
        query: async () => {},
    };
    t.mock.method(AppDataSource, 'getRepository', manager.getRepository);
    t.mock.method(AppDataSource, 'transaction', async (work: any) => work(manager));
    const date = Math.floor(Date.now() / 1000) - 7200;
    const peer = new Api.PeerUser({ userId: bigInt(42) });
    const user = new Api.User({ id: bigInt(42), firstName: 'Контакт' });
    const dialog = { id: user.id, isUser: true, inputEntity: peer, dialog: { readInboxMaxId: 72 },
        unreadCount: 0, name: user.firstName, entity: user, message: { date } };
    let reads = 0;
    let skipped = 0;
    const unavailable = new Api.PeerUser({ userId: bigInt(43) });
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [ { ...dialog, isUser: false },
            { ...dialog, id: bigInt(51), entity: new Api.User({ id: bigInt(51), bot: true }) },
            { ...dialog, id: bigInt(777000), entity: new Api.User({ id: bigInt(777000) }) },
            { ...dialog, id: bigInt(43), entity: new Api.User({ id: bigInt(43) }), inputEntity: unavailable }, dialog ],
        getMessages: async (target: unknown, opts: any) => {
            if (target === unavailable) {
                skipped++;
                throw new RPCError("PEER_ID_INVALID", {} as never, 400);
            }
            reads++;
            if (reads === 1) throw new RPCError("CHANNEL_PRIVATE", {} as never, 400);
            if (reads === 2) throw new RPCError("AUTH_KEY_UNREGISTERED", {} as never, 401);
            assert.equal(target, peer);
            assert.equal(currentAccountAiOperation()?.background, true);
            assert.deepEqual(opts, { limit: 12 });
            return [...(rejectAction ? [new Api.Message({ id: 74, peerId: peer, date, message: 'Документ больше не нужен' })] : []),
                new Api.Message({ id: 73, peerId: peer, date, message: 'Я уже отправила файл',
                    fwdFrom: new Api.MessageFwdHeader({ fromName: 'Тестовый автор', date }) }),
                new Api.Message({ id: 72, peerId: peer, date, message: 'Да, пришлю завтра', out: true,
                    replyTo: new Api.MessageReplyHeader({ replyToMsgId: 71 }) }),
                new Api.Message({ id: 71, peerId: peer, date, message: 'Пришли документ', out: false })];
        },
    }));
    let analyses = 0;
    let rejectAction = false;
    let sawCancellation = false;
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: unknown, req: any) => {
        if (_task === 'lightweightText') {
            assert.match(req.messages[1].content, /Прислать документ.*anchorId.*72.*dialog/);
            if (rejectAction) sawCancellation = req.messages[1].content.includes('Документ больше не нужен');
            return { choices: [{ message: { content: JSON.stringify({ approved: rejectAction ? [] : [0] }) } }] };
        }
        assert.match(req.messages[0].content, /кому адресована просьба и кто явно взялся её выполнить/);
        assert.match(req.messages[0].content, /Цитата и пересылка передают чужие слова/);
        const transcript = req.messages[1].content.replace(/\n/g, " ");
        assert.match(transcript, /"messageId":71.*"author":"Контакт".*"isOwn":false.*Пришли документ.*"messageId":72.*"author":"Владелец".*"isOwn":true.*"replyToMessageId":71.*пришлю завтра/);
        assert.match(transcript, /"messageId":73.*"isForwarded":true.*"forwardSource":"Тестовый автор".*уже отправила файл/);
        assert.match(transcript, /pending=null/);
        if (++analyses === 1) throw Error('Temporary outage');
        const items = [{ chatId: "42", observation: "Ты обещал прислать документ", whyImportant: "Документ ждут",
            kiraView: "Я бы подготовила заранее", suggestedAction: "Проверить файл", sourceMessageIds: [71, 72],
            signalType: "commitment", pending: { action: "Прислать документ", messageId: 72, quote: "Да, пришлю завтра" }, confidence: .96 }];
        return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
    });
    const deliveries: number[] = [];
    let rejection = 0;
    t.mock.method(rich, 'sendStructured', async (_api: any, recipient: number, blocks: unknown, options: rich.SendStructuredOptions) => {
        if (rejection) throw Object.assign(new Error('Rejected'), { error_code: rejection, parameters: { retry_after: 90 } });
        assert.match(JSON.stringify(blocks), /Требует внимания.*Контакт.*Ты обещал прислать документ.*Прислать документ/);
        assert.doesNotMatch(JSON.stringify(blocks), /чекбокс|хвост|Проверить файл/);
        assert.match(JSON.stringify(options.replyMarkup), /Закрыть.*Отложить.*Напомнить/);
        deliveries.push(recipient);
        return { message_id: 500 };
    });
    const bot = { api: {} } as never;
    for (let failure = 0; failure < 3; failure++) {
        await runGuardian(bot);
        assert.equal(data.size, 0);
        assert.deepEqual(deliveries, []);
    }
    await runGuardian(bot);
    await runGuardian(bot);
    assert.deepEqual(deliveries, [config.allowedUserId]);
    assert.deepEqual([...flags], ['inboxGuardian']);
    assert.equal(reads, 4);
    assert.equal(skipped, 4);
    assert.equal(analyses, 2);
    data.clear();
    rejectAction = true;
    data.set('KiraMindBot:KiraMindBot:inboxGuardian:daytimeState',
        JSON.stringify({ dateKey: getZonedDateKey(new Date()), sentCount: 1, sentSourceKeys: ['42:74'] }));
    await runGuardian(bot);
    assert.equal(analyses, 3);
    assert.ok(sawCancellation, "The verifier must see a cancellation already shown during the day");
    assert.deepEqual(deliveries, [config.allowedUserId], 'A rejected action cannot be delivered as a task');
    assert.deepEqual(MessageStore.getInstance().getMessages("42"), []);

    // A definite Telegram rejection allows a retry, but only after retry_after.
    data.clear();
    rejectAction = false;
    rejection = 429;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await runGuardian(bot);
    assert.equal(analyses, 4);
    rejection = 0;
    t.mock.timers.tick(89_000);
    await runGuardian(bot);
    assert.equal(analyses, 4);
    t.mock.timers.tick(1_000);
    await runGuardian(bot);
    await runGuardian(bot);
    assert.equal(analyses, 5);
    data.clear();
    rejection = 403;
    await runGuardian(bot);
    await runGuardian(bot);
    assert.equal(analyses, 6, 'permanent refusal must not keep consuming the AI budget');
    assert.deepEqual(deliveries, [config.allowedUserId, config.allowedUserId]);
});

test("Guardian retries after downtime only within the configured local hour", t => {
    const original = config.inboxGuardianHour;
    t.after(() => { config.inboxGuardianHour = original; });
    const now = new Date("2037-01-12T10:27:00Z");
    config.inboxGuardianHour = Number(new Intl.DateTimeFormat("en-CA", { timeZone: USER_TIMEZONE,
        hour: "2-digit", hourCycle: "h23" }).format(now));
    assert.equal(shouldCheckInboxGuardian(now), true);
    assert.equal(shouldCheckInboxGuardian(now, new Date(now.getTime() - 9 * 60000)), false);
    assert.equal(shouldCheckInboxGuardian(now, new Date(now.getTime() - 10 * 60000)), true);
    assert.equal(shouldCheckInboxGuardian(new Date(now.getTime() + 3600000), now), false);
});

test("Guardian caps model input at whole threads and retains late cancellations", () => {
    const threads = Array.from({ length: 30 }, (_, i) => ({
        chatId: String(100 + i), senderName: "Контакт", lastIncomingAt: new Date(), latestAt: new Date(),
        messages: Array.from({ length: 12 }, (_, index) => ({
            ...message(1000 * (i + 1) + index, 100 - index),
            text: index === 11 ? "Всё отменяется" : "Очень длинное сообщение ".repeat(100),
        })),
    }));
    const { included, context } = guardianPromptContext(threads);
    assert.ok(included.length > 0 && included.length < threads.length);
    assert.ok(context.length <= 48000);
    assert.deepEqual(included, threads.slice(0, included.length));
    assert.equal(context.match(/Всё отменяется/g)?.length, included.length);
    assert.ok(!context.includes("chatId: " + threads[included.length].chatId));
});
