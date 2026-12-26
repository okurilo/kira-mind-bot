import test from 'node:test';
import assert from 'node:assert/strict';
import { Api, Bot } from 'grammy';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { installTelegramChatMigration, TelegramChatMigrations } from '../services/telegramChatMigration';
import { initializeTelegramAudit, installTelegramInbox, installTelegramTransport, ownerOnlyEnabled,
    canSendTelegram, recordTelegramDelivery, TelegramCommunicationBlocked } from '../services/telegramCommunication';
import type { TelegramDelivery } from '../services/telegramAuditStore';

const token = '1234567890:abcdefghijklmnopqrstuvwxyzABCDE';
const owner = 310001;
const other = 310002;
const flush = () => new Promise(resolve => setImmediate(resolve));

test('missing setting leaves Telegram intact, switching is live and unreadable policy fails closed', async t => {
    const original = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = original; });
    let setting: string | undefined;
    t.mock.method(AppDataSource, 'getRepository', () => ({
        async findOneBy({key}: {key: string}) {
            assert.equal(key, 'global:TELEGRAM_OWNER_ONLY');
            if (setting === 'offline') throw Error('offline');
            return setting === undefined ? null : { value: setting };
        },
    }));
    assert.equal(await ownerOnlyEnabled(), false);
    for (setting of ['true', 'false', 'invalid', 'offline']) {
        assert.equal(await canSendTelegram(owner), true);
        assert.equal(await canSendTelegram(other), setting === 'false');
        assert.equal(await canSendTelegram(-1), setting === 'false');
    }
});

test('owner commands, widget queries and passive group observation survive strict mode', async () => {
    const bot = new Bot(token, {botInfo: {id: 1234567890} as any});
    let locked = true;
    const seen: number[] = [], observed: number[] = [];
    installTelegramInbox(bot, owner, async ctx => { observed.push(ctx.update.update_id); }, async () => locked);
    bot.use(async ctx => { seen.push(ctx.update.update_id); });
    const incoming = (update_id: number, sender: number, chat = sender, key = 'message') => bot.handleUpdate({
        update_id, [key]: { chat: {id: chat, type: chat > 0 ? 'private' : 'group'}, from: {id: sender}, text: '/start' },
    } as any);
    await incoming(1, owner);
    await incoming(2, other);
    await incoming(3, owner, -100);
    await incoming(4, other, -100);
    await incoming(5, owner, owner, 'widget_query');
    await incoming(6, other, owner, 'widget_query');
    await bot.handleUpdate({update_id:7, callback_query:{from:{id:other},message:{chat:{id:other,type:'private'}}}} as any);
    locked = false;
    await incoming(8, other);
    assert.deepEqual(seen, [1,5,8]);
    assert.deepEqual(observed, [3,4]);
});

test('grammY ctx.reply and scheduled calls share policy, owner and failed requests never audited', async () => {
    const bot = new Bot(token, {botInfo:{id:1234567890} as any});
    const calls: string[] = [], audit: TelegramDelivery[] = [];
    let locked = false;
    bot.api.config.use(async (_, method, payload: any) => {
        calls.push(method);
        if (payload.text === 'error') throw Error('offline');
        return {ok:true, result:{message_id:4,chat:{id:payload.chat_id,first_name:'Тест',username:'sample'},text:payload.text}} as any;
    });
    installTelegramTransport(bot.api, owner, async () => locked, event => audit.push(event));
    bot.on('message', async ctx => { await ctx.reply('Ответ'); });
    await bot.handleUpdate({update_id:1,message:{chat:{id:other,type:'private'},from:{id:other},text:'hi'}} as any);
    assert.deepEqual(audit, [{sender:'bot',recipientId:other,recipientName:'Тест @sample',kind:'text',body:'Ответ',messageId:4}]);
    await assert.rejects(bot.api.sendMessage(other,'error'), /offline/);
    await bot.api.sendChatAction(other,'typing');
    locked = true;
    for (const method of ['sendMessage','forwardMessages','copyMessage','editMessageCaption','sendRichMessage','sendWidget',
        'setMessageReaction','sendMediaGroup','sendChatAction','sendPhoto','sendVoice','sendMessageDraft']) {
        await assert.rejects((bot.api.raw as any)[method]({chat_id:-100}), TelegramCommunicationBlocked);
    }
    await bot.api.sendMessage(owner,'private');
    assert.deepEqual(calls, ['sendMessage','sendMessage','sendChatAction','sendMessage']);
    assert.equal(audit.length, 1);
});

test('audit records only successful migrated destination, media and edits without changing Telegram results', async () => {
    const api = new Api(token), audit: TelegramDelivery[] = [];
    api.config.use(async (_, method, payload: any) => {
        if (payload.chat_id === -10) return {ok:false,error_code:400,description:'migrated',parameters:{migrate_to_chat_id:-10010}} as any;
        const message = {message_id:5,chat:{id:payload.chat_id,title:'Группа'}};
        return {ok:true,result:method === 'sendMediaGroup' ? [message,{...message,message_id:6}] : message} as any;
    });
    installTelegramTransport(api, owner, async () => false, event => audit.push(event));
    installTelegramChatMigration(api, new TelegramChatMigrations({async read(){return undefined;},async save(){}}));
    const sent = await api.sendMessage(-10,'test');
    assert.equal(sent.message_id,5);
    assert.equal(audit.length,1);
    assert.equal(String(audit[0].recipientId),'-10010');
    assert.equal(audit[0].recipientName,'Группа');
    await api.sendMediaGroup(-10010,[{type:'photo',media:'id',caption:'one'},{type:'video',media:'id',caption:'two'}]);
    await api.editMessageText(-10010,5,'edited');
    await api.sendRichMessage(-10010,{html:'<b>rich</b>'});
    assert.deepEqual(audit.slice(1).map(e => [e.kind,e.body]), [['photo','one'],['video','two'],['edit','edited'],['text','<b>rich</b>']]);
});

test('audit failure never retries a send, reports only to owner and never records its own notifications', async t => {
    const original = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = original; });
    let notify: string | undefined;
    t.mock.method(AppDataSource, 'getRepository', () => ({async findOneBy() {return notify ? {value:notify} : null;}}));
    const rows: unknown[][] = [];
    t.mock.method(AppDataSource, 'query', async (sql: string, values: unknown[]) => {
        if (/INSERT INTO telegram_outbound_audit/.test(sql)) {
            rows.push(values);
            if (rows.length === 1) throw Error('storage offline');
        }
        return [];
    });
    const api = new Api(token), calls: any[] = [];
    api.config.use(async (_, _method, payload: any) => {
        calls.push(payload);
        return {ok:true,result:{message_id:7,chat:{id:payload.chat_id},text:payload.text}} as any;
    });
    installTelegramTransport(api,owner,async()=>false);
    await initializeTelegramAudit(api);
    assert.equal((await api.sendMessage(other,'external')).message_id,7);
    await flush();
    assert.deepEqual(calls.map(c=>c.chat_id),[other,owner]);
    assert.match(calls[1].text,/external/);
    assert.equal(calls[1].link_preview_options.is_disabled,true);
    assert.equal(calls[1].protect_content,true);
    assert.equal(rows.length,1);
    notify = 'false';
    recordTelegramDelivery({sender:'user',recipientId:other,kind:'voice',body:'sample'});
    recordTelegramDelivery({sender:'bot',recipientId:owner,kind:'text',body:'private'});
    recordTelegramDelivery({sender:'user',recipientId:owner,kind:'text',body:'saved'});
    await flush();
    assert.deepEqual(rows[1].slice(1,6),['user',String(other),'','voice','sample']);
    assert.equal(rows.length,3);
    assert.deepEqual(rows[2].slice(1,6),['user',String(owner),'','text','saved']);
    assert.equal(calls.length,2);
});

test('mobile reminder dispatcher inherits audit and live policy for direct Bot API calls', async () => {
    const { BotApiBackend } = await import('../api/backend');
    const bot = new Bot<import('../types').BotContext>(token, {botInfo: {
        id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'synthetic_bot',
    } as any});
    let locked = false;
    const events: TelegramDelivery[] = [];
    bot.api.config.use(async () => ({ok:true,result:{message_id:1,chat:{id:-42},text:'test'}} as any));
    installTelegramTransport(bot.api, owner, async () => locked, event => events.push(event));
    const backend = new BotApiBackend(bot, { ownerId: owner, token: 'synthetic-communication-token-1234567890', host:'127.0.0.1', port:0 });
    const api = backend['dispatcher'].api;
    await api.editMessageText(-42, 1, 'test');
    locked = true;
    await assert.rejects(api.sendMessage(-42, 'test'), TelegramCommunicationBlocked);
    assert.deepEqual(events.map(e => e.recipientId), [-42]);
});

test('API-only inbox continues to receive reminders without allowing a negative Telegram group ID', async t => {
    const env = { KIRA_RUNTIME_MODE: 'api_only', KIRA_TENANT_ID: '00000000-0000-4000-8000-000000095101', KIRA_RUNTIME_PRINCIPAL: '-95101' };
    const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
    const original = config.allowedUserId;
    t.after(() => {
        config.allowedUserId = original;
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    Object.assign(process.env, env);
    config.allowedUserId = -95101;
    t.mock.method(AppDataSource, 'getRepository', () => ({ async findOneBy() { return {value:'true'}; } }));
    assert.equal(await canSendTelegram(-95101), true);
    assert.equal(await canSendTelegram(-95102), false);
    const api = new Api(token);
    api.config.use(async () => { throw Error('unexpected network call'); });
    installTelegramTransport(api, -95101);
    await assert.rejects(api.sendMessage(-95101, 'test'), TelegramCommunicationBlocked);
});
