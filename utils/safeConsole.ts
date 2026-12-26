import { format } from 'node:util';

export function safeLogLine(...args: unknown[]): string {
    try {
        return format(...args)
            .replace(/(\/bot)\d+(?::|%3a)[\w-]+/gi, '$1***')
            .replace(/\b\d{5,}(?::|%3a)[\w-]{15,}/gi, '[hidden]')
            .replace(/\b(Bearer|Basic)[ \t]+[^\s"',}&]+/gi, '$1 ***')
            .replace(/(\b[a-z][\w+.-]{0,31}:\/\/[^\s\/@:]+:)[^\s\/@]+@/gi, '$1***@')
            // Query parameters must not swallow the rest of the URL or stack.
            .replace(/([?&][\w-]*(?:token|api[_-]?(?:key|hash)|password|secret|authorization|session[_-]?string)=)[^&\s#"'<>]*/gi, '$1***')
            .replace(/(?<![?&\w-])([\w-]*(?:token|api[_-]?(?:key|hash)|password|secret|authorization|session[_-]?string)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s,}]+)/gi,
                (value, prefix: string) => {
                    const quote = value[prefix.length];
                    return prefix + (/["'`]/.test(quote) ? quote + '***' + quote : '***');
                })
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
