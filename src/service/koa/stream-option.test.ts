import 'reflect-metadata';

import { deepStrictEqual, ok, strictEqual } from 'assert';
import http from 'http';
import Koa from 'koa';
import { Readable } from 'stream';
import { Service } from 'typedi';

import { koaCompressOption } from './compress-option';
import { koaLogOption } from './log-option';
import { koaRouteOption } from './route-option';
import { ApiFactory } from '../api';
import { CustomError } from '../error';
import { sseStream } from '../sse';
import { IApi, ILog, LogFactoryBase, RouterContext } from '../../contract';
import { Api } from '../../decorator';

export class TestLog implements ILog {
    public fields: Record<string, any> = {};
    public debugCalled = false;
    public errorCalled = false;

    public addField(key: string, value: any) {
        this.fields[key] = value;
        return this;
    }

    public debug() {
        this.debugCalled = true;
    }

    public info() { }

    public error(_err: Error) {
        this.errorCalled = true;
    }
}

export class TestLogFactory extends LogFactoryBase {
    public logs: TestLog[] = [];

    public build() {
        const log = new TestLog();
        this.logs.push(log);
        return log;
    }
}

const cancelState = {
    aborted: false,
    returned: false,
};

@Api('/sse-test/readable', { method: 'GET', stream: true })
@Service()
export class ReadableApi implements IApi {
    public async call() {
        const stream = new Readable({ read() { } });
        stream.push('one');
        setTimeout(() => {
            stream.push('two');
            stream.push(null);
        }, 50);
        return stream;
    }
}

@Api('/sse-test/web', { method: 'GET', stream: true })
@Service()
export class WebStreamApi implements IApi {
    public async call() {
        const WebStream = (globalThis as any).ReadableStream;
        return new WebStream({
            start(controller: any) {
                controller.enqueue(Uint8Array.from(Buffer.from('web-')));
                controller.enqueue(Uint8Array.from(Buffer.from('stream')));
                controller.close();
            },
        });
    }
}

@Api('/sse-test/async', { method: 'GET', stream: true })
@Service()
export class AsyncIterableApi implements IApi {
    public async call() {
        return (async function* () {
            yield 'a';
            yield 'b';
        })();
    }
}

@Api('/sse-test/error-before', { method: 'GET', stream: true })
@Service()
export class ErrorBeforeApi implements IApi {
    public async call() {
        throw new CustomError(503, 'bad params');
    }
}

@Api('/sse-test/invalid-return', { method: 'GET', stream: true })
@Service()
export class InvalidReturnApi implements IApi {
    public async call() {
        return { invalid: true };
    }
}

@Api('/sse-test/log', { method: 'GET', stream: true })
@Service()
export class LogStreamApi implements IApi {
    public async call(ctx: RouterContext) {
        ctx.state.streamSummary = { tokens: 2, model: 'test' };
        return sseStream(ctx, (async function* () {
            yield { type: 'delta', content: 'a' };
            yield { type: 'done' };
        })(), { heartbeatInterval: 0 });
    }
}

@Api('/sse-test/cancel', { method: 'GET', stream: true })
@Service()
export class CancelApi implements IApi {
    public async call(ctx: RouterContext) {
        ctx.signal.addEventListener('abort', () => {
            cancelState.aborted = true;
        });
        return sseStream(ctx, (async function* () {
            try {
                yield { type: 'start' };
                while (true) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                    yield { type: 'tick' };
                }
            } finally {
                cancelState.returned = true;
            }
        })(), { heartbeatInterval: 50 });
    }
}

type AppOptions = {
    compress?: boolean;
    logFactory?: LogFactoryBase;
    captureHeaders?: boolean;
};

function createApp(options: AppOptions = {}) {
    const app = new Koa();
    app.on('error', () => { });
    let capturedHeaders: Record<string, any> | null = null;
    if (options.compress)
        koaCompressOption({ threshold: 0 })(app);
    if (options.logFactory)
        koaLogOption({ logFactory: options.logFactory })(app);
    if (options.captureHeaders) {
        app.use(async (ctx, next) => {
            await next();
            capturedHeaders = ctx.res.getHeaders();
        });
    }
    koaRouteOption(new ApiFactory())(app);
    return { app, getHeaders: () => capturedHeaders };
}

function listen(app: Koa): Promise<{ server: http.Server; port: number }> {
    return new Promise(resolve => {
        const server = app.listen(0, () => {
            const address = server.address() as any;
            resolve({ server, port: address.port });
        });
    });
}

function closeServer(server: http.Server): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()));
}

function httpRequest(port: number, path: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path,
            method: 'GET',
            headers,
        }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

function delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

describe('src/service/koa/route-option.ts stream', () => {
    it('sets SSE headers without manual Connection header', async () => {
        const { app, getHeaders } = createApp({ captureHeaders: true });
        const { server, port } = await listen(app);
        try {
            const res = await httpRequest(port, '/sse-test/web');
            strictEqual(res.status, 200);
            strictEqual(res.headers['content-type'], 'text/event-stream; charset=utf-8');
            strictEqual(res.headers['cache-control'], 'no-cache, no-transform');
            strictEqual(res.headers['x-accel-buffering'], 'no');
            strictEqual(res.body, 'web-stream');
            const captured = getHeaders();
            ok(captured);
            strictEqual('connection' in captured!, false);
            strictEqual('content-encoding' in captured!, false);
        } finally {
            await closeServer(server);
        }
    });

    it('does not compress SSE and streams chunks immediately when compress is enabled', async () => {
        const { app } = createApp({ compress: true });
        const { server, port } = await listen(app);
        try {
            const times: number[] = [];
            const result = await new Promise<{ headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port,
                    path: '/sse-test/readable',
                    method: 'GET',
                    headers: { 'Accept-Encoding': 'gzip' },
                }, res => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', (chunk: string) => {
                        times.push(Date.now());
                        body += chunk;
                    });
                    res.on('end', () => resolve({ headers: res.headers, body }));
                });
                req.on('error', reject);
                req.end();
            });
            strictEqual(result.headers['content-encoding'], undefined);
            strictEqual(result.body, 'onetwo');
            ok(times.length >= 2, `expected at least 2 chunks, got ${times.length}`);
            ok(times[times.length - 1] - times[0] >= 30, 'chunks should arrive as they are produced');
        } finally {
            await closeServer(server);
        }
    });

    it('supports Readable, ReadableStream and AsyncIterable return values', async () => {
        const { app } = createApp();
        const { server, port } = await listen(app);
        try {
            const readable = await httpRequest(port, '/sse-test/readable');
            strictEqual(readable.body, 'onetwo');

            const web = await httpRequest(port, '/sse-test/web');
            strictEqual(web.body, 'web-stream');

            const asyncIterable = await httpRequest(port, '/sse-test/async');
            strictEqual(asyncIterable.body, 'ab');
        } finally {
            await closeServer(server);
        }
    });

    it('returns existing JSON error when call() throws before returning', async () => {
        const logFactory = new TestLogFactory();
        const { app } = createApp({ logFactory });
        const { server, port } = await listen(app);
        try {
            const res = await httpRequest(port, '/sse-test/error-before');
            const data = JSON.parse(res.body);
            strictEqual(data.err, 503);
            // CustomError handling in log-option returns errMsg from err.data
            strictEqual(data.errMsg, 'bad params');
            ok(logFactory.logs.some(l => l.errorCalled));
        } finally {
            await closeServer(server);
        }
    });

    it('returns JSON error when call() returns unsupported stream type', async () => {
        const logFactory = new TestLogFactory();
        const { app } = createApp({ logFactory });
        const { server, port } = await listen(app);
        try {
            const res = await httpRequest(port, '/sse-test/invalid-return');
            const data = JSON.parse(res.body);
            strictEqual(data.err, 500);
            ok(String(data.errMsg).includes('Readable'));
        } finally {
            await closeServer(server);
        }
    });

    it('logs stream completion once with timeDiff and streamSummary', async () => {
        const logFactory = new TestLogFactory();
        const { app } = createApp({ logFactory });
        const { server, port } = await listen(app);
        try {
            const res = await httpRequest(port, '/sse-test/log');
            strictEqual(res.body, 'data: {"type":"delta","content":"a"}\n\ndata: {"type":"done"}\n\n');
            for (let i = 0; i < 50 && !logFactory.logs.some(l => l.fields.stream); i++)
                await delay(10);
            const streamLogs = logFactory.logs.filter(l => l.fields.stream === true);
            strictEqual(streamLogs.length, 1);
            strictEqual(typeof streamLogs[0].fields.timeDiff, 'number');
            deepStrictEqual(streamLogs[0].fields.streamSummary, { tokens: 2, model: 'test' });
            strictEqual(streamLogs[0].fields.timeout, undefined);
            strictEqual(streamLogs[0].debugCalled, true);
        } finally {
            await closeServer(server);
        }
    });

    it('aborts ctx.signal and calls source return() when client disconnects', async () => {
        cancelState.aborted = false;
        cancelState.returned = false;
        const { app } = createApp();
        const { server, port } = await listen(app);
        try {
            await new Promise<void>((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port,
                    path: '/sse-test/cancel',
                    method: 'GET',
                }, res => {
                    res.once('data', () => {
                        req.destroy();
                        resolve();
                    });
                });
                req.on('error', () => resolve());
                req.end();
                setTimeout(() => reject(new Error('no data received')), 1000);
            });
            for (let i = 0; i < 100 && !(cancelState.aborted && cancelState.returned); i++)
                await delay(10);
            strictEqual(cancelState.aborted, true);
            strictEqual(cancelState.returned, true);
        } finally {
            await closeServer(server);
        }
    });
});
