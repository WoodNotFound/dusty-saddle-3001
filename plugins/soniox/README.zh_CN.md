使用自己的 Soniox 账号，通过 [Omnio](https://docs.soniox.com/api-reference/interactions/) 进行双向实时语音通话。

### 开始使用

1. 在 [Soniox 控制台](https://console.soniox.com/) 创建项目 API 密钥，并启用 Interactions 权限。
2. 安装插件，在插件设置中保存密钥。
3. 打开「模型」中的「实时通话」，选择 Soniox 和可用的 Omnio 模型。下一通电话生效。
4. 通话的音色在「设置 → 语音」里选，每个音色都有自己的母语。试听时，Athena 会进行一次很短的通话，Soniox 同样会计费。

### 费用和数据

通话由 Soniox 向你的项目计费。测试连接只获取可用通话模型列表。通话期间，插件会把麦克风音频、音色和语言偏好、相关的近期聊天、称呼、任务上下文和工具结果发送给 Soniox。挂断后插件会请求删除本次会话，网络中断可能导致删除失败。详见 [Soniox 隐私政策](https://soniox.com/privacy)。
