import Koa from 'koa';
import { Stream } from 'stream';
import { DatabaseError, UniqueConstraintError } from 'sequelize';

import { KoaOption } from './option';
import { CustomError } from '../error';
import { BaseState, LogFactoryBase, RouterContext } from '../../contract';
import { enum_ } from '../../model';

export type LogOption = {
    logFactory: LogFactoryBase;
    timeout?: number;
};

export function koaLogOption(logOption: LogOption): KoaOption {
    const { logFactory } = logOption;
    logOption.timeout ??= 2000;
    return (app: Koa) => {
        app.use(async (ctx: RouterContext<any, BaseState>, next) => {
            const log = logFactory.build();
            ctx.state.log = log;
            log.addField('route', ctx.request.path)
                .addField('header', ctx.request.header)
                .addField('ip', ctx.request.ip)
                .addField('body', ctx.request.body)
                .addField('query', ctx.request.query)
                .addField('files', ctx.request.files);
            const beginOn = Date.now();

            try {
                await next();

                if (ctx.body instanceof Stream) {
                    // 流式响应：等待流结束后再记录，响应时间为流完全结束的时间
                    const body = ctx.body;
                    log.addField('response', '[stream]');
                    let finished = false;
                    const finish = (err?: any) => {
                        if (finished)
                            return;
                        finished = true;
                        body.off('end', onEnd);
                        body.off('close', onClose);
                        body.off('error', onError);

                        log.addField('timeDiff', Date.now() - beginOn);
                        log.addField('stream', true);
                        if (ctx.state.streamSummary !== undefined)
                            log.addField('streamSummary', ctx.state.streamSummary);
                        if (err)
                            log.error(err);
                        else
                            log.debug();
                    };
                    const onEnd = () => finish();
                    const onClose = () => finish();
                    const onError = (err: any) => finish(err);
                    body.on('end', onEnd);
                    body.on('close', onClose);
                    body.on('error', onError);
                } else {
                    const timeDiff = Date.now() - beginOn;
                    log.addField('timeDiff', timeDiff);
                    if (timeDiff > logOption.timeout) {
                        log.addField('timeout', true);
                    }
                    if (ctx.state.originResponse) {
                        log.addField('response', ctx.state.originResponse);
                    } else {
                        log.addField('response', ctx.body);
                    }
                    log.debug();
                }
            } catch (err) {
                if (err instanceof CustomError) {
                    ctx.body = {
                        err: err.code,
                        errMsg: err.data
                    };
                } else {
                    if (err instanceof DatabaseError || err instanceof UniqueConstraintError) {
                        ctx.body = {
                            err: enum_.ErrorCode.serverInternal,
                            errMsg: err.parent.message,
                        };
                        log.addField('original', err.original);
                    } else {
                        ctx.body = {
                            err: enum_.ErrorCode.serverInternal,
                            errMsg: (err instanceof Error) ? err.stack : null
                        };
                    }
                }
                const timeDiff = Date.now() - beginOn;
                log.addField('timeDiff', timeDiff);
                if (timeDiff > logOption.timeout) {
                    log.addField('timeout', true);
                }
                log.addField('response', ctx.body)
                    .error(err);
            }
        });
    };
}
