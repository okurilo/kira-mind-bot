import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from 'grammy';
import { installSafeConsole, safeLogLine } from '../utils/safeConsole';

test('all runtime console levels hide Telegram credentials and preserve nested fetch stacks', () => {
    const lines: string[] = [];
    const levels = ['log', 'info', 'debug', 'warn', 'error'] as const;
    const target = Object.fromEntries(levels.map(level => [level, (line: string) => lines.push(line)])) as unknown as Console;
    installSafeConsole(target);
    const token = '123456789:' + 'synthetic'.repeat(4);
    const url = 'https://api.telegram.org/bot' + token + '/setMyCommands';
    const cause = Object.assign(new Error(url), {code:'ECONNRESET'});
    for (const level of levels) {
        target[level]('startup', new HttpError('setMyCommands failed', cause), url, encodeURIComponent(token), {token});
    }
    assert.equal(lines.length, levels.length);
    for (const line of lines) {
        assert.match(line, /ECONNRESET/);
        assert.match(line, /Error: https:\/\/api\.telegram\.org\/bot\*\*\*\/setMyCommands/);
        assert.match(line, /\n\s+at /);
        assert.doesNotMatch(line, /synthetic|123456789/);
    }
});

test('formatted text, structured keys, multiline errors and long dumps', () => {
    const line = safeLogLine('request %s', 'Bearer privateValue', {api_key:'privateValue'}, '{"password":"privateValue"}', 'error\n    at handler.ts:42');
    assert.match(line, /request/);
    assert.doesNotMatch(line, /privateValue/);
    assert.ok(line.endsWith('error\n    at handler.ts:42'));
    const long = 'a'.repeat(10000) + '\nlast line';
    assert.equal(safeLogLine(long), long);
    assert.equal(safeLogLine(long + ' password=privateValue END'), long + ' password=*** END');
});

test('credentials are hidden without dropping query diagnostics or later stack lines', () => {
    const url = new URL('https://example.org/path?api_key=privateValue&offset=8#info');
    url.username = 'user';
    url.password = 'privateValue';
    const masked = new URL(safeLogLine(url.href));
    assert.equal(masked.password, '***');
    assert.equal(masked.search + masked.hash, '?api_key=***&offset=8#info');
    const line = safeLogLine('Authorization: Basic privateValue\n', {
        TELEGRAM_SESSION_STRING: 'privateValue', apiHash: 'privateValue',
    }, JSON.stringify({password: 'escaped" privateValue'}));
    assert.doesNotMatch(line, /privateValue/);
    assert.match(line, /TELEGRAM_SESSION_STRING/);
    assert.equal(safeLogLine('token:\n    at handler.ts:42'), 'token:\n    at handler.ts:42');
});
