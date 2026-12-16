import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import Koa from 'koa';
import Router, { RouterOptions } from '@koa/router';
import { Readable } from 'stream';
import Container from 'typedi';

import { KoaOption } from './option';
import { CustomError } from '../error';
import { ApiFactoryBase, RouterContext } from '../../contract';
import { API_METEDATA } from '../../decorator';
import { enum_ } from '../../model';

export function koaRouteOption(apiFactory: ApiFactoryBase, opt?: RouterOptions): KoaOption {
    return (app: Koa) => {
        const router = new Router(opt);

        for (const [route, data] of Object.entries(API_METEDATA)) {
            const middlewares = (data.options.middlewares || []).map(r => {
                const middlewareInstance = Container.get(r);
                return async (ctx: RouterContext, next: Koa.Next) => {
                    await middlewareInstance.use(ctx, next, data.options);
                };
            });

            router[data.options.method.toLowerCase()](route, ...middlewares, async (ctx: RouterContext) => {
                const { api, options } = apiFactory.build(route);
                if (options.validateType) {
                    const body = plainToInstance(options.validateType, ctx.request.body);
                    const res = await validate(body, {
                        forbidUnknownValues: false
                    });
                    if (res.length)
                        throw new CustomError(enum_.ErrorCode.invalidParams, res);
                }

                let abortController: AbortController | null = null;
                if (options.stream) {
                    abortController = new AbortController();
                    ctx.signal = abortController.signal;
                    const res = ctx.res;
                    const onResClose = () => {
                        if (!res.writableEnded)
                            abortController.abort();
                    };
                    const cleanup = () => {
                        res.off('close', onResClose);
                        res.off('finish', cleanup);
                        res.off('close', cleanup);
                    };
                    res.on('close', onResClose);
                    res.once('finish', cleanup);
                    res.once('close', cleanup);
                }

                const res = await api.call(ctx);
                if (options.stream) {
                    const stream = normalizeStream(res);
                    ctx.set({
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache, no-transform',
                        'X-Accel-Buffering': 'no',
                    });
                    ctx.status = 200;
                    (ctx as any).compress = false;
                    ctx.body = stream;
                } else if (options.origin) {
                    ctx.body = res;
                } else {
                    ctx.body = {
                        err: enum_.ErrorCode.success,
                        data: res
                    };
                }
            });
        }

        app.use(router.routes());
        app.use(router.allowedMethods());
    };
}

function normalizeStream(res: unknown): NodeJS.ReadableStream {
    if (res instanceof Readable)
        return res;

    const WebReadableStream = (globalThis as any).ReadableStream;
    if (WebReadableStream && res instanceof WebReadableStream)
        return Readable.fromWeb(res as any);

    if (res && typeof (res as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function')
        return Readable.from(res as AsyncIterable<unknown>);

    throw new CustomError(
        enum_.ErrorCode.serverInternal,
        'stream api call() must return Readable, ReadableStream or AsyncIterable'
    );
}
