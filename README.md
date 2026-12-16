# tiger-ts
tiger-ts 是一个框架，用于快速，高效的构建Node.js服务端应用，支持使用 TypeScript 编写。

Http 服务框架使用的是 [koa](https://github.com/koajs/koa)。

## 功能

1. API定义
    * koa
2. 配置加载器
    * yaml 文件配置加载器
3. 枚举工厂
4. 文件工厂
    * IO文件工厂
5. 数值服务
    * 默认数值处理器（累加）
    * 覆盖数值处理器
    * 过滤数值处理器
6. 数据库工厂
    * mongo 数据库工厂
7. 自定义异常类
8. 测试 mock
9. 日志模块
    * console 日志
    * log4js 日志
10. 解析器
    * number
    * string
    * bool
    * json
    * Value
    * Reward
    * Condition
    * EnumValue
11. 字符串生成器
    * Mongo ObjectId 生成器
12. 线程
13. 分布式锁
    * redis 分布式锁

## 安装

```
npm install tiger-ts
```

## 项目示例

[demo 项目](./examples/demo/README.md)

## 文档

### 入门

* [快速开始](./docs/quick-start.md)

### API

* [API 定义](./docs/api.md)
* [SSE 流式接口](./docs/sse.md)

### 数据库

* [使用 MongoDB](./docs/database-mongo.md)
* [使用 Sequelize](./docs/database-sequelize.md)

### 核心模块

* [日志](./docs/log.md)
* [Redis 分布式锁 & 发布订阅](./docs/redis.md)
* [枚举工厂](./docs/enum-factory.md)
* [数值服务](./docs/value-service.md)
* [解析器](./docs/parser.md)
* [字符串生成器](./docs/string-generator.md)
* [文件工厂](./docs/file-factory.md)

### 进阶

* [应用生命周期](./docs/application-lifecycle.md)
* [RPC 与负载均衡](./docs/rpc.md)
