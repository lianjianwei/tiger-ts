import { Readable } from 'stream';

import { CustomError } from '../error';
import { RouterContext } from '../../contract';
import { SseErrorPayload, SseStreamOptions } from '../../contract/sse';

function logError(ctx: RouterContext, err: unknown) {
    const log = ctx.state?.log;
    if (!log)
        return;
    try {
        log.error(err instanceof Error ? err : new Error(String(err)));
    } catch {
        // 日志记录失败不影响流输出
    }
}

/**
 * 将业务源流包装为 SSE 流，负责序列化、心跳、错误帧与取消清理
 * @param ctx 路由上下文
 * @param source 业务源流，按顺序产出普通对象（或字符串，将按 JSON 序列化）
 * @param options 可选配置
 * @returns 可直接赋给 ctx.body 的 Node Readable 流
 */
export function sseStream(
    ctx: RouterContext,
    source: AsyncIterable<unknown>,
    options: SseStreamOptions = {}
): NodeJS.ReadableStream {
    const signal = options.signal ?? ctx.signal;
    const heartbeatInterval = options.heartbeatInterval ?? 15000;
    const initialHeartbeat = options.initialHeartbeat ?? true;

    const iterator = source[Symbol.asyncIterator]();
    let cancelled = false;
    let waiter: (() => void) | null = null;
    const wake = () => {
        const w = waiter;
        waiter = null;
        w?.();
    };
    const cancel = () => {
        if (cancelled)
            return;
        cancelled = true;
        wake();
    };

    let cleanupListeners: (() => void) | null = null;
    if (signal) {
        const onAbort = () => cancel();
        if (signal.aborted) {
            cancelled = true;
        } else {
            signal.addEventListener('abort', onAbort, { once: true });
            cleanupListeners = () => signal.removeEventListener('abort', onAbort);
        }
    } else if (ctx.res) {
        const res = ctx.res;
        const onClose = () => {
            if (!res.writableEnded)
                cancel();
        };
        res.on('close', onClose);
        cleanupListeners = () => res.off('close', onClose);
    }

    const buildErrorPayload = (err: unknown): SseErrorPayload => {
        if (options.onError) {
            try {
                return options.onError(err);
            } catch (ex) {
                logError(ctx, ex);
            }
        }
        if (err instanceof CustomError) {
            return {
                code: err.code,
                message: typeof err.data === 'string' ? err.data : err.message,
            };
        }
        return {
            code: 'stream_error',
            message: 'stream error',
        };
    };

    async function* produce(): AsyncGenerator<string> {
        type Outcome = { type: 'value'; result: IteratorResult<unknown>; } | { type: 'error'; error: unknown; };
        let iteratorDone = false;
        let pending = false;
        let settled: Outcome | null = null;

        const startNext = () => {
            if (pending)
                return;
            pending = true;
            Promise.resolve()
                .then(() => iterator.next())
                .then(
                    result => {
                        settled = { type: 'value', result };
                        wake();
                    },
                    error => {
                        settled = { type: 'error', error };
                        wake();
                    }
                );
        };

        try {
            if (!cancelled && initialHeartbeat && heartbeatInterval > 0)
                yield ': connected\n\n';

            while (!cancelled) {
                if (!settled) {
                    startNext();
                    let heartbeatDue = false;
                    await new Promise<void>(resolve => {
                        let timer: NodeJS.Timeout | null = null;
                        const finish = () => {
                            if (timer) {
                                clearTimeout(timer);
                                timer = null;
                            }
                            if (waiter === finish)
                                waiter = null;
                            resolve();
                        };
                        waiter = finish;
                        if (settled || cancelled) {
                            finish();
                            return;
                        }
                        if (heartbeatInterval > 0) {
                            timer = setTimeout(() => {
                                heartbeatDue = true;
                                finish();
                            }, heartbeatInterval);
                        }
                    });
                    if (cancelled)
                        break;
                    if (!settled) {
                        if (heartbeatDue)
                            yield ': ping\n\n';
                        continue;
                    }
                }

                const outcome = settled!;
                settled = null;
                pending = false;

                if (outcome.type === 'error')
                    throw outcome.error;

                if (outcome.result.done) {
                    iteratorDone = true;
                    break;
                }

                yield `data: ${JSON.stringify(outcome.result.value)}\n\n`;
            }
        } catch (err) {
            if (!cancelled && !signal?.aborted) {
                logError(ctx, err);
                const payload = buildErrorPayload(err);
                yield `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
            }
        } finally {
            cleanupListeners?.();
            cleanupListeners = null;
            if (!iteratorDone) {
                try {
                    const ret = iterator.return?.();
                    if (ret && typeof (ret as any).catch === 'function')
                        (ret as any).catch(() => {});
                } catch {
                    // 忽略源流清理错误
                }
            }
        }
    }

    const stream = Readable.from(produce(), { objectMode: false });
    stream.on('close', cancel);
    stream.on('error', cancel);
    return stream;
}
