import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot, HttpError } from 'grammy';
import { BOT_COMMANDS, getCapabilitiesKnowledgeBase, getTelegramMenuCommands } from '../capabilities';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { registerTelegramCommandMenu } from '../services/telegramCommandMenu';
import type { BotContext } from '../types';

test('Telegram catalog separates public, owner, group, tenant and administrator commands', t => {
    const { allowedUserId, adminUserId } = config;
    const tenant = process.env.KIRA_TENANT_ID;
    t.after(() => {
        Object.assign(config, { allowedUserId, adminUserId });
        if (tenant === undefined) delete process.env.KIRA_TENANT_ID;
        else process.env.KIRA_TENANT_ID = tenant;
    });
    config.allowedUserId = 123;
    config.adminUserId = 456;
    delete process.env.KIRA_TENANT_ID;
    const names = (scope?: Parameters<typeof getTelegramMenuCommands>[0]) =>
        getTelegramMenuCommands(scope).map(item => item.command);
    assert.deepEqual(names(), ['help']);
    assert.deepEqual(names('ownerGroup'), ['help', 'public_mode']);
    const owner = names('owner');
    assert.deepEqual(owner.slice(0, 4), ['chatgroups', 'reminders', 'telegram_unread', 'tasks']);
    for (const command of ['topics', 'history', 'health_export', 'insights', 'watch_add', 'watch_list', 'memory_history', 'runtime', 'cancel_photo', 'cancel_deep']) {
        assert.ok(owner.includes(command), command);
    }
    assert.ok(owner.indexOf('runtime') > owner.indexOf('health_export'));
    assert.ok(!owner.includes('ai_consent') && !owner.includes('public_mode'));
    assert.ok(!BOT_COMMANDS.some(item => item.scope === 'admin' && owner.includes(item.command)));
    assert.doesNotMatch(getCapabilitiesKnowledgeBase({publicMode:true}), /\/(chatgroups|topics|contacts|history|admin_menu|health|group_context)\b/);
    config.adminUserId = config.allowedUserId;
    process.env.KIRA_TENANT_ID = 'synthetic';
    const admin = names('owner');
    assert.equal(admin[0], 'chatgroups');
    assert.ok(admin.includes('ai_consent'));
    assert.ok(admin.indexOf('personal_chat_memory_status') > admin.indexOf('runtime'));
    assert.ok(admin.indexOf('memory_last_insight') > admin.indexOf('admin_menu'));
    assert.equal(new Set(admin).size, admin.length);
    assert.ok(admin.length <= 100);
    for (const item of BOT_COMMANDS) {
        assert.match(item.command, /^[a-z0-9_]{1,32}$/);
        assert.ok(item.description.length > 0 && item.description.length <= 256);
        assert.equal(admin.includes(item.command), item.scope !== 'group', item.command);
    }
});

test('startup removes a previous private scope, retries an unavailable owner chat and never broadcasts private commands', async t => {
    const previous = config.allowedUserId;
    config.allowedUserId = 123;
    t.after(() => { config.allowedUserId = previous; });
    const repo = { findOneBy: async () => ({value:'456'}), upsert: t.mock.fn(async () => {}) };
    t.mock.method(AppDataSource, 'getRepository', () => repo as any);
    const bot = new Bot<BotContext>('123:synthetic', {
        botInfo:{id:789,is_bot:true,first_name:'Test',username:'test_bot'} as any,
    });
    const calls: any[] = [];
    bot.api.config.use(async (_prev, method, payload: any) => {
        calls.push({method,...payload});
        if (calls.length === 3) throw Error('chat not found');
        return {ok:true,result:true} as any;
    });
    const publish = registerTelegramCommandMenu(bot);
    await publish();
    assert.deepEqual(calls[0].commands.map((c:any) => c.command), ['help']);
    assert.equal(calls[0].scope, undefined);
    assert.deepEqual(calls[1], { method:'deleteMyCommands', scope:{type:'chat',chat_id:456} });
    assert.equal(repo.upsert.mock.callCount(),1);
    const visit = async (user:number, chatId:number) => bot.handleUpdate({update_id:1,message:{
        message_id:1,date:1,chat:{id:chatId,type:chatId<0?'supergroup':'private'},
        from:{id:user,is_bot:false,first_name:'Test'},text:'hello',
    }} as any);
    await visit(456,456);
    await visit(456,-10);
    assert.equal(calls.length,3);
    await visit(123,123);
    await visit(123,123);
    await visit(123,-10);
    await visit(123,-10);
    assert.equal(calls.length,5);
    for (const call of calls.slice(2,4)) {
        assert.deepEqual(call.scope,{type:'chat',chat_id:123});
        assert.equal(call.commands[0].command,'chatgroups');
    }
    assert.deepEqual(calls[4].scope,{type:'chat_member',chat_id:-10,user_id:123});
    assert.deepEqual(calls[4].commands.map((c:any) => c.command),['help','public_mode']);
});

test('the menu catalog covers command handlers without duplicating aliases and start links', async t => {
    const { registerCommandHandlers } = await import('../handlers/commands');
    const { registerAccountConsentHandlers } = await import('../handlers/accountConsent');
    const bot = new Bot<BotContext>('123:synthetic');
    const registrations = t.mock.method(bot, 'command');
    registerAccountConsentHandlers(bot, {
        ownerId: 123, key: 'synthetic', authority: async () => { throw Error('unexpected network request'); },
    });
    registerCommandHandlers(bot);
    const names = new Set(registrations.mock.calls.flatMap(call => call.arguments[0]));
    for (const alias of ['admin', 'settings', 'start']) names.delete(alias);
    // These cancellation shortcuts are intercepted in middleware before bot.command.
    names.add('cancel_deep');
    names.add('cancel_photo');
    assert.deepEqual(new Set(BOT_COMMANDS.map(item => item.command)), names);
});

test('startup retries a transient default menu failure and propagates permanent errors', async t => {
    const bot = new Bot<BotContext>('123:synthetic', {
        botInfo:{id:789,is_bot:true,first_name:'Test',username:'test_bot'} as any,
    });
    const repo = { findOneBy: async () => ({value:String(config.allowedUserId)}) };
    t.mock.method(AppDataSource, 'getRepository', () => repo as any);
    let attempts = 0;
    bot.api.config.use(async (_prev, _method, payload: any) => {
        if (!payload.scope && ++attempts === 1) throw new HttpError('setMyCommands', new Error('reset'));
        return {ok:true,result:true} as any;
    });
    const publish = registerTelegramCommandMenu(bot);
    await publish();
    assert.equal(attempts, 2);
    t.mock.method(bot.api, 'setMyCommands', async () => { throw Error('unauthorized'); });
    await assert.rejects(publish(), /unauthorized/);
});
