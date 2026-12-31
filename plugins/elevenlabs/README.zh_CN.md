用你自己的 API 密钥，让 ElevenLabs 把你说的话变成文字，为你朗读或与你实时通话。

### 开始使用

1. 登录 [ElevenLabs](https://elevenlabs.io/app/settings/api-keys)，创建一个 API 密钥。如果你限制了密钥的权限，请允许它使用文字转语音、语音转文字，并读取音色和模型。
2. 安装插件，在它的设置里填入密钥。
3. 在「模型」页的「语音识别」和「语音合成」里，为需要的用途选择 ElevenLabs。通话请在「实时通话」里选择 Eleven Realtime v1 Mini 或 Max。密钥需要有 Eleven Realtime 的使用权限，无需另建智能体。

### 能用在哪

- 语音输入和对讲
- 朗读回复
- 播客
- 实时通话，支持 Eleven Realtime v1 Mini 和 Max

朗读和通话都可以用你 ElevenLabs 账户里的音色，包括你自己创建的，在「设置 → 语音」里选。如果 ElevenLabs 没有某个音色的录音，试听时 Athena 会用你的密钥生成一小段，同样会计费。

Eleven Realtime 每次通话只支持一种语言，所以通话使用你的语言列表里的第一种。说其他语言时，它可能听不懂。

### 费用和数据

实时通话会把麦克风音频、通话上下文和工具返回的结果直接发给 ElevenLabs。通话费用由 ElevenLabs 从你的账户收取。

ElevenLabs 按朗读的字符数和识别的音频时长收费。为了把人名和术语写对，Athena 会附上一些词语，这部分另外收费。你说的话和要朗读的文字会直接发给 ElevenLabs，它默认会保留数据。详见它的[隐私政策](https://elevenlabs.io/privacy-policy)。
