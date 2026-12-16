import Koa from 'koa';
import { RouterContext as KoaRouterContgext } from '@koa/router';
import { Files } from 'formidable';

import { ILog } from './log-factory-base';
import { Type } from './type';

export type BaseState = {
    log?: ILog;
    originResponse?: any;
    streamSummary?: any;
};

export type RouterContext<T = any, S = any> = KoaRouterContgext<S> & {
    request: KoaRouterContgext['request'] & {
        body?: T;
        files?: Files;
    };
    /**
     * 流式路由的取消信号，客户端断开时触发 abort
     */
    signal?: AbortSignal;
};

export type HttpMethod = 'GET' | 'POST' | 'DELETE' | 'PUT' | 'ALL' | 'HEAD' | 'OPTIONS';

export interface IApiMiddleware {
    use(ctx: RouterContext, next: Koa.Next, apiOption: ApiOption): Promise<void>;
}

export type ApiOption = Partial<{
    /**
     * 支持的方法
     */
    method: HttpMethod;
    /**
     * 校验请求体的参数
     */
    validateType: Type<any>;
    /**
     * 是否直接返回api返回的数据，不包装一层{ err: 0, data: any }
     */
    origin: boolean;
    /**
     * 中间件
     * 按顺序执行
     */
    middlewares: Type<IApiMiddleware>[];
    /**
     * 是否为流式输出（SSE），适用于 AI 对话等场景
     * 若为 true，call 方法应返回 Readable、ReadableStream 或 AsyncIterable，框架会统一归一化为 Node Readable
     */
    stream: boolean;
    /**
     * 其他自定义元数据
     */
    [key: string]: any;
}>;

export interface IApi<TBody = any, TSession = any> {
    call(ctx: RouterContext<TBody, TSession>): Promise<any> | Promise<NodeJS.ReadableStream | AsyncIterable<any>>;
}

export abstract class ApiFactoryBase {
    public abstract build(route: string): { api: IApi; options: ApiOption; };
}
