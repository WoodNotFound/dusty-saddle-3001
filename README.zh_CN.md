# Athena 插件

[English](README.md) | 简体中文

[Athena](https://phibrowser.com) 是 Mac 上的智能助手，这里是它的插件。大多是模型插件：每个插件把 Athena 接到一家厂商，或你自己的服务器，用的是你自己的 Key。也有工具插件，让 Athena 多会做一件事，例如搜索网页。

## 使用插件

在 Athena 里打开**设置 → 插件**，选一个插件，填入 Key。Athena 从这个仓库获取插件列表，核对我们的签名，并让我们的插件保持最新。

也可以从 [Releases](../../releases) 下载安装包，再从文件安装。文件改名不影响安装：Athena 只看包里的内容。标签以 `staging/` 开头的发布只给测试版 Athena 用：里面的安装包文件名相同，但其他版本的 Athena 会提示它被改动过，不会安装。

## 社区插件

其他人写的插件有[自己的仓库](https://github.com/WoodNotFound/olive-walnut-4432)，里面有每一类插件的模板、投稿说明，以及我们审查时看什么。

**还没开放投稿**。现在请先不要提 PR，开放时会写在那边的 README 里。

现在就可以先写给自己用：从那里的模板开始，打好的包可以从文件安装，安装前 Athena 会提示没有签名。

## 目录

```text
├── plugins/<名字>/           我们的插件
├── community/<作者>/<名字>/  其他人的插件
├── templates/                可以复制来改的模板
├── shared/                   多个插件共用的代码
├── sdk/                      Athena 和插件之间的接口
├── tools/                    检查、打包、签名、发布
├── test-support/、tests/     测试共用的代码和一个数据源样例，以及对每个插件都跑的测试
├── order.json                我们的插件的显示顺序
├── blocked.json              Athena 必须停用的版本
└── keys.json                 我们签名用的公钥
```

## 开发

需要 Node.js 24 和 pnpm。

```bash
pnpm install
pnpm test
pnpm package plugins/deepseek
```

最后一条会生成 `dist/ai.phi.deepseek-<version>.athenapkg`。它没有签名，Athena 不会安装：`ai.phi.` 开头的 id 只有我们能发布。

`pnpm local-store` 只适合有 Athena 源码的人，而 Athena 的源码没有公开。它会给你本机代码里的插件打包、签名，供同一台电脑上从源码运行的 Athena 使用，见 [Trying plugins in Athena first](docs/publishing.md#trying-plugins-in-athena-first)（英文）。

- [怎么写模型插件](docs/model-providers.zh_CN.md)
- [怎么写工具插件](docs/tool-plugins.zh_CN.md)
- [怎么写数据源插件](docs/source-plugins.zh_CN.md)
- [怎么写 IM 机器人插件](docs/im-bot-plugins.zh_CN.md)
- [安装包怎么生成、签名和发布](docs/publishing.md)（英文）
- [参与贡献](CONTRIBUTING.md)（英文）
- [报告安全问题](SECURITY.md)（英文）

## 许可证

[Apache License 2.0](LICENSE)。各服务的名称和图标归各自的所有者，见 [NOTICE](NOTICE)。
