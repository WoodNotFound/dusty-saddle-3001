在 Athena 里使用你在自己的 Microsoft Azure 资源中部署的模型。

### 开始使用

1. 用付费的 Azure 订阅，在 Microsoft Foundry 门户里[创建资源并部署模型](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/deploy-foundry-models)。部署的详情页会显示终结点和 Key。
2. 安装插件，在它的设置里填入终结点、Key 和你的部署名称。
3. 到「模型」页，为需要的功能选择你的部署。

### 能用在哪

- 对话
- 看图
- 生图
- 记忆和搜索（向量）

### 实时通话

在部署列表中填写部署名和模型名，例如 `my-call=gpt-realtime`。在模型页选择部署名。在「模型 → 实时通话」中选择，下次通话生效。通话时，麦克风音频、语言与声音偏好、相关的近期对话、称呼、任务信息和工具结果会发给所选服务，由该服务按账号计费。通话的音色在「设置 → 语音」里选。试听时，Athena 会用这个模型进行一次很短的通话，服务同样会计费。

### 费用和数据

Azure 把用量计入你的 Azure 订阅账单；免费和试用订阅可能无法部署这些模型。使用某个部署时，这项功能需要的内容（例如你的对话）会发到你的 Azure 资源。Microsoft 表示，这些数据不会提供给 OpenAI，未经你允许也不会用于训练模型。它会做滥用监测，被标记的内容可能会被保存和审查，包括人工审查。**如果部署类型是「全局」或「数据区域」，数据可能在资源所在区域之外处理。**详见 [Microsoft 的数据与隐私说明](https://learn.microsoft.com/en-us/azure/foundry/responsible-ai/openai/data-privacy)和[隐私声明](https://privacy.microsoft.com/en-us/privacystatement)。
