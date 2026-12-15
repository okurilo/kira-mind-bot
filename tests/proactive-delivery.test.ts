import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paragraph, sendStructured } from '../utils/richMessage';
import { ApiError } from '../api/contracts';

test('proactive delivery allows explicit rejections and never retries ambiguous errors', async t => {
    const previous = process.env.RICH_MESSAGES_ENABLED;
    process.env.RICH_MESSAGES_ENABLED = 'true';
    t.after(() => {
        if (previous === undefined) delete process.env.RICH_MESSAGES_ENABLED;
        else process.env.RICH_MESSAGES_ENABLED = previous;
    });
    const sendMessage = t.mock.fn(async () => ({ message_id: 1 }));
    const send = (error: unknown) => sendStructured({
        sendRichMessage: async () => { throw error; }, sendMessage, editMessageText: async () => {},
    }, 123, [paragraph('Проверка')], { fallbackOnlyOnRejection: true });
    for (const error of [Error('timeout'), { error_code: 429 }, { error_code: 503, description: 'method not supported' }]) {
        await assert.rejects(send(error));
    }
    assert.equal(sendMessage.mock.callCount(), 0);
    await sendStructured({ sendMessage } as any, 123, [paragraph('Проверка')], { fallbackOnlyOnRejection: true });
    await send(new ApiError(409, 'telegram_not_connected', 'API-only'));
    await send({ error_code: 400, description: 'Bad Request: invalid rich message' });
    await send({ error_code: 404, description: 'Method not found' });
    assert.equal(sendMessage.mock.callCount(), 4);
});
