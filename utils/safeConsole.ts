import { format } from 'node:util';

export function safeLogLine(...args: unknown[]): string {
    try {
        return format(...args)
            .replace(/(\/bot)\d+(?::|%3a)[\w-]+/gi, '$1***')
            .replace(/\b\d{5,}(?::|%3a)[\w-]{15,}/gi, '[hidden]')
            .replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer ***')
            .replace(/(["']?[\w-]{0,64}(?:token|api[_-]?key|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1***')
            .replace(/\bsk-[\w-]{12,}/g, '[hidden]');
    } catch {
        return '[log] Ошибка форматирования';
    }
}

export function installSafeConsole(target: Console = console) {
    for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) {
        const write = target[level].bind(target);
        target[level] = (...args: unknown[]) => write(safeLogLine(...args));
    }
}
