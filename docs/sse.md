# SSE 流式接口使用指南

tiger-ts 提供与业务无关的 SSE 传输能力，后续任何基于 tiger-ts 的服务都可以直接对接 AI 模型或任意流式数据源。

适用场景：AI 对话逐 token 推送、长任务进度推送等需要服务端持续向客户端追加数据的接口。

## 1. 定义流式 API

在 `@Api` 中设置 `stream: true`，并在 `call()` 中快速返回流：

```typescript
import { IApi, RouterContext, decorator, service } from 'tiger-ts';
import { Service } from 'typedi';

const { Api } = decorator;

@Api('/ai/chat', {
    method: 'POST',
    stream: true,
    // validateType: ChatBody,
    // middlewares: [AuthMiddleware],
})
@Service()
export class ChatApi implements IApi {
    public async call(ctx: RouterContext) {
        // 注意：这里必须快速返回流，不要在 call() 里 await 模型首响应
        return service.sseStream(ctx, chatService.chat(ctx.request.body, {
            signal: ctx.signal,
        }));
    }
}
```

- `call()` 可返回 Node `Readable`、Web `ReadableStream` 或 `AsyncIterable`，框架会统一归一化为 Node `Readable`。
- 不支持的返回类型会在设置响应头之前抛错，走现有 JSON 错误响应。
- `call()` 返回前抛出的错误（鉴权、参数校验、初始化失败）同样沿用现有 JSON 错误响应；流开始后源流抛出的错误会转换为 SSE 错误帧。
- API 文件必须被入口 import，以触发 `@Api` 装饰器注册（参见 [API 定义](./api.md)）。

## 2. 使用 `sseStream` 包装业务源流

`sseStream(ctx, source, options?)` 接收一个 `AsyncIterable`，业务只需按顺序产出普通对象（或字符串，会按 JSON 序列化）：

```typescript
@Api('/chat', { method: 'POST', stream: true })
@Service()
export class ChatApi implements IApi {
    public async call(ctx: RouterContext) {
        // 可选：写入日志摘要，流结束后框架日志中间件会记录
        const summary = { model: 'gpt-4o', tokens: 0 };
        ctx.state.streamSummary = summary;

        async function* source() {
            try {
                for await (const chunk of aiClient.stream(ctx.request.body.messages, {
                    signal: ctx.signal,
                })) {
                    summary.tokens++;
                    yield { type: 'delta', content: chunk };
                }
                yield { type: 'done' };
            } finally {
                // 业务自行决定是否/如何落库
            }
        }

        return service.sseStream(ctx, source(), {
            heartbeatInterval: 15000,
        });
    }
}
```

`call()` 返回的是 `sseStream` 生成的流，本身快速返回；模型真正的首响应在源流被消费时产生。业务正常结束由业务源流自行结束（例如产出 `{ type: 'done' }`），框架不会自动附加业务完成事件。

### `SseStreamOptions`

| 选项 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `heartbeatInterval` | `number` | `15000` | 心跳间隔（毫秒）；`<= 0` 关闭心跳 |
| `initialHeartbeat` | `boolean` | `true` | 是否立即发送首条心跳 `: connected\n\n` |
| `signal` | `AbortSignal` | `ctx.signal` | 取消信号；不传时优先使用 `ctx.signal`，都没有时监听 `ctx.res` 的 `close` |
| `onError` | `(err: unknown) => { code: string \| number; message: string }` | — | 自定义源流错误到 SSE error 帧的映射 |

## 3. 接入应用

在应用入口按顺序注册 Koa 中间件即可，无需额外开关：

```typescript
import 'reflect-metadata';
import './api/chat'; // 触发 @Api 注册
import { service } from 'tiger-ts';
import Container from 'typedi';

new service.KoaApplication([
    service.koaCorsOption(),
    service.koaCompressOption(),                     // 可选，SSE 会自动跳过压缩
    service.koaBodyOption(),
    service.koaLogOption({ logFactory }),            // 统一错误响应与日志
    service.koaRouteOption(new service.ApiFactory()),
], logFactory).listen(3000);
```

- 即使全局启用了 `koaCompressOption`，SSE 路由也会设置 `ctx.compress = false`，不会被压缩。
- 响应由路由中间件自动设置以下响应头：
  ```text
  Content-Type: text/event-stream; charset=utf-8
  Cache-Control: no-cache, no-transform
  X-Accel-Buffering: no
  ```
  `X-Accel-Buffering: no` 让 nginx 按响应关闭代理缓冲，因此不需要修改 nginx 配置；不再手工设置 `Connection`，逐跳头交给 Node 管理（兼容 HTTP/2）。

## 4. 客户端如何消费

服务端输出三类帧：

```text
: connected

data: {"type":"delta","content":"你"}

: ping

event: error
data: {"code":503,"message":"invalid params"}
```

| 帧 | 说明 |
|----|------|
| `: ...` 注释行 | 心跳，客户端直接忽略 |
| `data: <JSON>\n\n` | 业务数据帧，每个事件的 data 为一行 JSON |
| `event: error\ndata: <JSON>\n\n` | 流开始后源流出错时发送一次，随后服务端关闭流，不含堆栈或上游敏感信息 |

- 客户端可用 `EventSource`、`fetch` + `ReadableStream` 或其他 SSE 库解析；注意服务端只发送 UTF-8 文本事件，不支持原始二进制。
- 业务完成事件由业务自定义，例如 `data: {"type":"done"}`；框架不会自动生成。
- 若需要原样透传上游字节流（例如直接代理模型供应商的 SSE），可以不使用 `sseStream`，让 `call()` 直接返回 Node `Readable`（或 Web `ReadableStream`、`AsyncIterable`），产出字符串或 Buffer；框架只负责响应头与流式传输。

## 5. 取消与断连

- 流式路由会创建 `AbortController` 并挂在 `ctx.signal` 上。
- 客户端主动断开后，若响应尚未结束，会触发 `controller.abort()`；业务应把 `ctx.signal` 透传给上游模型请求或数据库查询。
- `sseStream` 在取消时会停止心跳、调用源流迭代器的 `return()` 并结束输出，同时清理计时器与事件监听。
- 取消后若源流仍有异常，框架不会发送错误帧，直接静默结束。

## 6. 日志与数据存储

框架日志只做基础设施记录：

- 流结束、关闭或出错后记录一次，字段包含 `timeDiff`、`stream: true`；
- 若业务设置了 `ctx.state.streamSummary`，日志会一并记录 `streamSummary`；
- SSE 不设置普通请求的 `timeout` 标记；
- 源流错误通过 `ctx.state.log` 记录真实错误，错误帧本身不暴露堆栈。

```typescript
ctx.state.streamSummary = {
    model: 'gpt-4o',
    inputTokens: 120,
    outputTokens: 350,
    finishReason: 'stop',
    aborted: false,
};
```

建议：**日志只放运行摘要（模型、耗时、token、是否中断等），会话消息等完整输入输出由业务写入自己的数据库**，不要把完整 prompt/completion 塞进普通日志。

## 7. 本地验证

```bash
curl -N -X POST http://127.0.0.1:3000/ai/chat \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"hello"}'
```

`-N` 关闭 curl 缓冲，可观察到心跳注释与数据帧是否实时到达。
