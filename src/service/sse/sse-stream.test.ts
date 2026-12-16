import 'reflect-metadata';

import { ok, strictEqual } from 'assert';
import { Readable } from 'stream';

import { sseStream } from './sse-stream';
import { CustomError } from '../error';

function createCtx(): any {
    return {
        state: {},
        res: {
            writableEnded: true,
            on() { },
            off() { },
        },
    };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
    let out = '';
    for await (const chunk of stream as Readable) {
        out += chunk.toString();
    }
    return out;
}

function delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

describe('src/service/sse/sse-stream.ts', () => {
    it('immediately sends initial heartbeat and data frames', async () => {
        async function* source() {
            yield { a: 1 };
            yield 'hi';
        }

        const output = await readAll(sseStream(createCtx(), source(), { heartbeatInterval: 1000 }));
        strictEqual(output, ': connected\n\ndata: {"a":1}\n\ndata: "hi"\n\n');
    });

    it('sends ping heartbeats while waiting for the next value', async () => {
        async function* source() {
            await delay(70);
            yield { done: true };
        }

        const output = await readAll(sseStream(createCtx(), source(), {
            heartbeatInterval: 20,
            initialHeartbeat: false,
        }));
        ok(output.startsWith(': ping\n\n'));
        ok(output.includes('data: {"done":true}\n\n'));
    });

    it('maps CustomError to a single error frame without stack', async () => {
        async function* source() {
            yield { a: 1 };
            throw new CustomError(123, 'bad');
        }

        const output = await readAll(sseStream(createCtx(), source(), { heartbeatInterval: 0 }));
        strictEqual(output, 'data: {"a":1}\n\nevent: error\ndata: {"code":123,"message":"bad"}\n\n');
    });

    it('maps generic Error to a safe error frame', async () => {
        async function* source() {
            throw new Error('secret upstream detail');
        }

        const output = await readAll(sseStream(createCtx(), source(), { heartbeatInterval: 0 }));
        strictEqual(output, 'event: error\ndata: {"code":"stream_error","message":"stream error"}\n\n');
        ok(!output.includes('secret upstream detail'));
        ok(!output.includes('at '));
    });

    it('supports custom onError mapping', async () => {
        async function* source() {
            throw new Error('boom');
        }

        const output = await readAll(sseStream(createCtx(), source(), {
            heartbeatInterval: 0,
            onError: () => ({ code: 'custom', message: 'custom message' }),
        }));
        strictEqual(output, 'event: error\ndata: {"code":"custom","message":"custom message"}\n\n');
    });

    it('aborts on signal, calls source return() and ends silently', async () => {
        let returned = false;
        const controller = new AbortController();
        const source: AsyncIterable<unknown> = {
            [Symbol.asyncIterator]() {
                return {
                    next: () => new Promise(() => { }),
                    return: async () => {
                        returned = true;
                        return { value: undefined, done: true };
                    },
                };
            },
        };

        const stream = sseStream(createCtx(), source, {
            heartbeatInterval: 20,
            signal: controller.signal,
        });
        const reading = readAll(stream);
        await delay(40);
        controller.abort();

        const output = await Promise.race([
            reading,
            new Promise<string>((_, reject) => setTimeout(() => reject(new Error('stream did not end')), 1000)),
        ]);
        strictEqual(returned, true);
        ok(!output.includes('event: error'));
        ok(!output.includes('data:'));
    });

    it('stops heartbeats after source ends', async () => {
        async function* source() {
            yield { a: 1 };
        }

        const stream = sseStream(createCtx(), source(), { heartbeatInterval: 20 });
        const output = await readAll(stream);
        strictEqual(output, ': connected\n\ndata: {"a":1}\n\n');
        await delay(60);
        let rest = '';
        for await (const chunk of stream as Readable)
            rest += chunk.toString();
        strictEqual(rest, '');
    });
});
