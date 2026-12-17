import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeTrackedMessages, hasUrgentSignal, isWorthReviewing, TrackedMessage } from '../agents/trackingAnalysisAgent';
import * as completion from '../ai/chatCompletion';
import * as vectors from '../services/VectorServiceFactory';

function message(text: string, messageId = 1): TrackedMessage {
    return { text, messageId, isOwn: false, senderName: 'Участник', senderId: '23', date: new Date(1800000000000) };
}

test('live hints recognize changes and tight deadlines without waking on common noise', () => {
    for (const text of ['Встречу перенесли на 15:00', 'Выезд через 10 минут!', 'Ждём тебя у вокзала', 'Please reply ASAP']) {
        assert.equal(hasUrgentSignal(text), true, text);
    }
    for (const text of ['Отпуск в июле', 'Не срочно, можно до пятницы', '#реклама Срочно! Скидка!', 'Бессрочный пропуск']) {
        assert.equal(hasUrgentSignal(text), false, text);
    }
});

test('noise never reaches retrieval or completion, but short replies, times and corrections do', async t => {
    const memory = t.mock.method(vectors, 'getVectorService', () => null);
    const model = t.mock.method(completion, 'createChatCompletionForTask', async () => { throw Error('unexpected model'); });
    const noise = [message('👌'), message('Привет!'), message('Спасибо!'), message('#реклама отдых'),
        { ...message('Срочно, я уехал'), isOwn: true }];
    assert.equal((await analyzeTrackedMessages('Группа', 'Планы', noise))?.isImportant, false);
    assert.equal(memory.mock.callCount() + model.mock.callCount(), 0);
    for (const m of [message('21:00'), message('Отбой'), message('Не приеду'), { ...message('Ок'), replyToMessageId: 3 }]) {
        assert.equal(isWorthReviewing([...noise, m]), true);
    }
});

test('review packs corrections, authorship, owner feedback and personal context into a single bounded request', async t => {
    const memory = t.mock.method(vectors, 'getVectorService', () => ({
        searchAllDomains: async (_query: string, _owner: string, limit: number) =>
            Array.from({ length: limit }, () => ({content: 'Друзья '.repeat(100)})),
    } as any));
    const requests: any[] = [];
    let output: unknown;
    const model = t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        requests.push(params);
        return { choices: [{message: {content: JSON.stringify(output)}}] } as any;
    });
    const batch = Array.from({length: 20}, (_, i) => message(`Изменение ${i} ${'а'.repeat(650)}. Отмена!`, i + 1));
    batch[1].text = batch[0].text;
    batch[2].replyToMessageId = 2;
    const run = () => analyzeTrackedMessages('Друзья', 'Поход', batch, -2);
    output = { isImportant: true, priority: 'urgent', reason: 'Не опоздай', notificationText: 'Выезд через час.' };
    assert.equal((await run())?.priority, 'urgent');
    assert.equal(model.mock.callCount(), 1);
    assert.equal(memory.mock.callCount(), 1);
    assert.equal(requests[0].max_completion_tokens, 300);
    const input = JSON.parse(requests[0].messages[1].content);
    assert.equal(input.feedback, -2);
    assert.ok(input.memoryContext.length > 0 && input.memoryContext.length <= 452);
    const sent: TrackedMessage[] = input.newMessages;
    assert.equal(sent.length, 20);
    assert.equal(sent[1].messageId, sent[2].replyToMessageId);
    assert.ok(sent.every(m => m.text.endsWith('Отмена!')));
    assert.ok(sent.reduce((sum, m) => sum + m.text.length, 0) <= 3600);
    output = { isImportant: true, priority: 'evening', reason: 'Новости', notificationText: 'Вышел альбом.' };
    assert.equal((await run())?.priority, 'evening');
    output = { isImportant: true, priority: 'immediate', reason: 'Планы', notificationText: 'Встреча в среду.' };
    assert.equal((await run())?.priority, 'important');
    output = { isImportant: true, priority: 'urgent', notificationText: '' };
    assert.equal(await run(), null);
});
