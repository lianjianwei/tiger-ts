# tiger-ts 流式响应（SSE）改造方案

> 目标仓库：`/Users/ljw/workspace/github/tiger-ts`（当前 `main`，版本 1.25.2）
>
> 本文档只描述 tiger-ts 的改造，不涉及 AI 业务、模型供应商、前端客户端，也不要求修改 nginx。

## 背景与本轮目标

tiger-ts 现有 `@Api({ stream: true })` 实现位于 `src/service/koa/route-option.ts`，当前仅做两件事：设置三个 SSE 响应头，然后把 `api.call(ctx)` 的返回值赋给 `ctx.body`。实际使用存在以下问题：

1. 当前 Koa 3 只识别 Node `Readable` / Web `ReadableStream`，不识别裸 `AsyncIterable`，但类型与文档声明支持 `AsyncIterable`，业务直接返回 async generator 会得到错误的 `{}` 响应。
2. 没有关闭 `koa-compress`。`text/event-stream` 被判定为可压缩类型，上游 gzip 会缓冲分片，导致前端无法逐 token 收到内容。
3. 缺少应对 nginx 默认 `proxy_buffering on` 的响应头（`X-Accel-Buffering: no`）。
4. 没有心跳。模型长时间无输出时，会触发 nginx 默认 60s 的 `proxy_read_timeout`。
5. 没有客户端断连后的上游取消机制，无法及时停止模型调用/释放资源。
6. 流开始后出错没有规范错误帧，只能断连接。
7. 流式场景的日志收尾不完整（没有读 `ctx.state.streamSummary`，没有 `close` 处理，超时标记对 SSE 无意义）。

本轮目标：让 tiger-ts 提供一套可靠的、与具体业务无关的 SSE 传输能力，后续任何基于 tiger-ts 的服务都能直接使用。

## 核心设计决策

1. **保持 `stream: true` 向后兼容**，不新增必须配置的开关，不破坏已有接口。
2. **修正响应头**（顺序不重要，写清所需头）：
   - `Content-Type: text/event-stream; charset=utf-8`
   - `Cache-Control: no-cache, no-transform`
   - `X-Accel-Buffering: no`（nginx 按响应关闭代理缓冲，因此服务端不需要改 nginx 配置）
   - 删除手工设置的 `Connection: keep-alive`（逐跳头，交给 Node 管理，兼容 HTTP/2）
3. **在流式路由里关闭压缩**：设置 `ctx.compress = false`（按需类型断言），确保即使全局挂了 `koaCompressOption` 也不会压缩 SSE。
4. **返回值统一归一化为 Node `Readable`**：
   - Node `Readable` 原样使用；
   - Web `ReadableStream` 用 `Readable.fromWeb`（按 Node 类型做必要断言）；
   - `AsyncIterable` 用 `Readable.from`；
   - 其他类型在设置响应头之前抛错，走现有 JSON 错误路径。
5. **为流式请求提供 `ctx.signal`**：在 `RouterContext` 上增加可选 `signal?: AbortSignal`，流式路由创建 `AbortController`，客户端断开时 abort，供业务透传给上游模型请求/数据库查询。
6. **新增 `sseStream` helper**，负责 SSE 序列化、心跳、错误帧、断连清理。tiger-ts 不关心 AI 协议；业务只需产出按顺序的普通对象，helper 负责写成 `data: <JSON>\n\n`。
7. **错误语义**：
   - 响应流返回之前抛出的错误（鉴权、参数校验、初始化失败）沿用现有 JSON 错误响应；
   - 流开始后源流抛出错误：发送一次终止错误帧 `event: error\ndata: {"code":...,"message":...}\n\n`，随后正常结束流，不泄露堆栈/上游敏感信息；
   - 业务正常结束由业务自己产出完成事件，框架不自动生成业务完成事件。
8. **日志只做基础设施**：流式响应的日志在流结束/关闭后记录一次，字段包含耗时、`stream: true`，若 `ctx.state.streamSummary` 存在则一并记录；SSE 不设置 `timeout` 标记。

## 改造文件清单

### 1. `src/contract/api-factory-base.ts`

- `RouterContext` 增加 `signal?: AbortSignal`。
- 更新 `stream` 选项的 JSDoc，明确 `call()` 应返回 `Readable`、`ReadableStream` 或 `AsyncIterable`，框架会归一化。
- 不改现有字段名，`stream: boolean` 保持兼容。

### 2. 新增 `src/contract/sse.ts`

定义并导出：

```ts
export type SseStreamOptions = {
    /** 心跳间隔（毫秒），默认 15000；<= 0 关闭心跳 */
    heartbeatInterval?: number;
    /** 是否立即发送首条心跳，默认 true */
    initialHeartbeat?: boolean;
    /** 取消信号；不传时使用 ctx.signal */
    signal?: AbortSignal;
    /** 自定义源流错误到 SSE error 帧的映射 */
    onError?: (err: unknown) => {
        code: string | number;
        message: string;
    };
};
```

并导出 `SseErrorPayload` 类型（如有必要）。

### 3. 新增 `src/service/sse/sse-stream.ts`

导出：

```ts
export function sseStream(
    ctx: RouterContext,
    source: AsyncIterable<unknown>,
    options?: SseStreamOptions
): NodeJS.ReadableStream;
```

实现要求：

- 每个产出值序列化为 `data: ${JSON.stringify(value)}\n\n`，必须按事件边界输出；字符串也按 JSON 序列化（即带引号），不支持原始字节流（原始字节流继续用 `stream: true` 返回 Node `Readable`）。
- 默认立即输出心跳注释 `: connected\n\n`（`initialHeartbeat: false` 可关闭）。
- 等待下一个值期间，每隔 `heartbeatInterval` 输出 `: ping\n\n`。
  - 心跳与 `source` 的 `next()` 必须并行等待，不能阻塞产出；不能同时调用两次 `next()`；
  - 需要正确处理背压（建议用 `Readable` / `Readable.from(asyncGenerator)` 实现）；
  - 流结束、客户端断开、信号触发或销毁时必须清理所有计时器。
- 取消与清理：
  - 优先使用 `options.signal ?? ctx.signal`；若两者都没有，可监听 `ctx.res` 的 `close` 自行触发取消（使用完移除监听）。
  - 取消时停止心跳、调用 `iterator.return?.()`（或销毁源流），并让输出流结束。
- 错误处理：
  - 若 `signal.aborted`，不发送错误帧，直接静默结束；
  - 否则写入一次 `event: error\ndata: ${JSON.stringify({code, message})}\n\n` 然后结束；
  - 默认映射：`CustomError` → `{ code: err.code, message: typeof err.data === 'string' ? err.data : err.message }`；其他错误 → `{ code: 'stream_error', message: 'stream error' }`；
  - 绝不在错误帧里放 stack 或原始上游响应；真实错误通过 `ctx.state.log`（若存在）记录，便于排查。
- JSDoc 必须包含 `@param` / `@returns`。

### 4. `src/service/index.ts`

导出新的 SSE 模块（例如 `export * from './sse';`），并确认 `dist` 构建后声明文件可用。

### 5. `src/service/koa/route-option.ts`

保持路由/鉴权/校验/middleware 行为不变，调整如下：

1. 流式路由在 `api.call(ctx)` 前创建 `AbortController`：
   - 监听 `ctx.res` 的 `close`；如果 `!ctx.res.writableEnded`，调用 `controller.abort()`；
   - 给 `ctx.signal` 赋值；
   - 在 `finish` / `close` 时移除监听，避免泄漏；
   - 非流式路由不需要强制创建（保持现状即可）。
2. `const res = await api.call(ctx);`
3. 如果是 `options.stream`：
   - 先把 `res` 归一化（见设计决策 4）；不支持的类型直接抛错，此时响应头尚未设置；
   - 设置响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；
   - `ctx.status = 200`；`ctx.compress = false`（按需 `as any` 或扩展类型）；
   - `ctx.body = normalizedStream`；
   - 不包装 `{ err, data }`，`origin` 在此模式下无影响。
4. 非流式分支保持现状。
5. 注意当前 TypeScript 配置开启了 `noUnusedLocals` / `noUnusedParameters`。

### 6. `src/service/koa/log-option.ts`

改进流式日志收尾：

- 识别 `ctx.body instanceof Stream` 后，对 `end`、`close`、`error` 做一次性处理（使用标记防重复），结束后记录 `timeDiff`、`stream: true`，若 `ctx.state.streamSummary` 存在则追加记录；
- 正常结束时按现有风格 `debug()`，流错误时记录错误并清理，不要按普通响应设置 `timeout`；
- 与现有非流式分支互不清洗 `ctx.body`；
- 修正或确认文档中提到的 `ctx.state.streamSummary` 已真正被读取（目前实现没有读）。

### 7. `docs/api.md`

重写“流式输出（SSE）”章节：

- 说明正确响应头、关闭压缩、`X-Accel-Buffering: no` 与不改 nginx 的原因；
- 说明 `call()` 可返回 `Readable` / `ReadableStream` / `AsyncIterable`，框架归一化；
- 说明推荐用法：`call()` 快速返回 `sseStream(ctx, source)`，不要在 `call()` 里等待上游连接建立；
- 说明心跳、错误帧格式、`ctx.signal` 取消语义、日志 `streamSummary`；
- 修正当前文档中旧的响应头内容。

### 8. 测试

按仓库约定新增 `*.test.ts`（例如 `src/service/sse/sse-stream.test.ts`、`src/service/koa/stream-option.test.ts`），至少覆盖：

- `stream: true` 设置正确响应头，且不包含手工 `Connection`；
- 同时启用 `koaCompressOption` 时，带 `Accept-Encoding: gzip` 的请求不会产生 `Content-Encoding`，分片能立即到达；
- `call()` 返回 Node `Readable`、Web `ReadableStream`、`AsyncIterable` 三种情况都能正常流式输出；
- `sseStream` 立即发首条心跳、空等期间按间隔发 `: ping`、数据帧格式正确；
- 源流抛 `CustomError` / 普通 `Error` 时发出一次 error 帧且不泄露 stack；
- 客户端主动断开后，`ctx.signal.aborted` 为 true，源的 `return()` 被调用，计时器被清理；
- 日志在流结束后记录一次，包含耗时和 `ctx.state.streamSummary`；
- 错误在 `call()` 返回前抛出时仍返回现有 JSON 错误。

测试可使用随机端口启动 Koa 实例发起真实 HTTP 请求，心跳间隔用 20–50ms 避免测试过慢。

## 业务侧使用示例（供验证 API 是否好用）

```ts
@Api({
    route: '/ai/chat',
    method: 'POST',
    stream: true,
    validateType: ChatBody,
    middlewares: [AuthMiddleware],
    ignoreResponse: true,
})
@Service()
export class ChatApi implements IApi<ChatBody> {
    public async call(ctx: RouterContext<ChatBody>) {
        // 注意：这里必须快速返回流，不要在 call 里 await 模型首响应
        return service.sseStream(ctx, this.chatService.chat(ctx.request.body, {
            signal: ctx.signal!,
        }));
    }
}
```

业务源流产出例如 `{ type: 'delta', content: '...' }`、`{ type: 'done' }` 等普通对象；错误通过抛出 `CustomError` 或普通 `Error` 交给 helper 转换，也可用 `onError` 自定义错误码。

## 验收清单

- [ ] `npm run build` 通过
- [ ] `npm test` 通过，新增测试覆盖上述场景
- [ ] `stream: true` 原有调用方式可继续使用
- [ ] AsyncIterable 不再出现 `{}` 响应
- [ ] 响应头包含 `X-Accel-Buffering: no`，不含手工 `Connection`
- [ ] 全局压缩开启时 SSE 不被压缩
- [ ] 空闲时持续收到心跳注释，流结束后无残留定时器
- [ ] 客户端断开触发 abort，业务可感知并停止上游
- [ ] 文档已更新

## 范围外

- 不引入任何 AI SDK、模型供应商适配、业务事件协议、前端解析器；
- 不修改 nginx 或其他部署配置；
- 不改变普通 JSON API 的响应格式；
- 不提供断线重连/断点续传（由前端或业务按需处理）。
