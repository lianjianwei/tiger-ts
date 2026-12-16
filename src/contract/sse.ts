/**
 * SSE 错误帧数据
 */
export type SseErrorPayload = {
    /**
     * 错误码
     */
    code: string | number;
    /**
     * 错误信息
     */
    message: string;
};

/**
 * sseStream 配置项
 */
export type SseStreamOptions = {
    /**
     * 心跳间隔（毫秒），默认 15000；<= 0 关闭心跳
     */
    heartbeatInterval?: number;
    /**
     * 是否立即发送首条心跳，默认 true
     */
    initialHeartbeat?: boolean;
    /**
     * 取消信号；不传时使用 ctx.signal
     */
    signal?: AbortSignal;
    /**
     * 自定义源流错误到 SSE error 帧的映射
     */
    onError?: (err: unknown) => SseErrorPayload;
};
