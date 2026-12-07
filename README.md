<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Snow Code logo" />
</p>

<h1 align="center">Snow Code</h1>

> **Unofficial fork.** Snow Code is a personal fork built from the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or supported by T3 Tools, Inc. "T3 Code" and its logos are trademarks of T3 Tools, Inc.
>
> **非官方分支。** Snow Code 是基于 T3 Code 源代码的个人分支，与 T3 Tools, Inc. 无关，也未获其认可或支持。

Snow Code 在本机运行编码 agent（Claude Code、Codex、ACP 系等），用一个界面管理它们，可以从桌面、网页和手机访问同一台服务器。

## 和上游的区别

- 移除了全部遥测和上报。
- 使用自己的名称和图标。部分界面文案和内部标识仍是上游的名字，改名正在进行。
- 计划中的功能（尚未实现）：
  - [个人 bot 设计](./docs/snow/bot-design.md)：用户自己命名的 bot，有人格、记忆和自己的工具，能按定时和事件主动工作，身份跟着线程走，可随时切换模型和 harness。
  - [VPS 自建中转计划](./docs/snow/relay-and-outbox-plan.md)：可部署在自己 VPS 上的中转。中转只转发密文（端到端加密，后量子混合密钥协商），并在断线时暂存第三方 webhook。

## 从源码运行

本项目不提供安装包。从源码构建请看[开发文档](./docs/operations/00_development.md#first-checkout)，架构说明见 [architecture overview](./docs/internals/01_architecture.md)。

## 许可

- **源代码**：采用 [MIT License](./LICENSE)（与上游一致）。
- **Snow Code 品牌与原创美术资源**：Snow Code 的品牌名称、雪花图标与原创美术资源保留所有权利（All Rights Reserved），不属于 MIT 许可范围，未经书面许可不得用于第三方发行版、二次打包或商业用途，详见 [BRAND_AND_ASSETS_LICENSE.md](./BRAND_AND_ASSETS_LICENSE.md)。
- **上游商标与原有素材**：MIT 许可同样不授予 T3 Tools, Inc. 商标、名称或原有素材的任何权利，详见 [TRADEMARK.md](./TRADEMARK.md)。
