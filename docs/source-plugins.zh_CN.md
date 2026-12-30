# 数据源插件

[English](source-plugins.md) | 简体中文

数据源插件让用户连接某个服务的账号，例如待办清单或知识库，Athena 就能在里面查找和改动内容。怎么连接账号、怎么读写，都由插件自己的代码来做。

我们发布的 Gmail、Slack 等插件不一样：它们只写明是哪个服务，由 Athena 自己连接。只有 `ai.phi.` 开头的 id 可以这样写，因为这种插件代表用户在那个服务里已经连接的账号。

数据源的 `engines.athenaPluginApi` 要写 `^1.2.0`。范围里包括 1.1.0 就会被拒绝，否则旧版 Athena 会提供一个它运行不了的版本。

## 谁做什么

| Athena                            | 插件                                        |
| --------------------------------- | ------------------------------------------- |
| 显示表单，或者打开服务的登录网页  | 说明要填哪些内容，或者登录地址和需要的权限  |
| 保存 Key 和令牌，令牌快过期时刷新 | 每次只拿到一个账号的 Key 或令牌，自己发请求 |
| 管理账号列表，用户可以给账号改名  | 说明这是谁的账号                            |
| 决定用哪个账号、要不要先问用户    | 用拿到的这个账号做事                        |
| 断开账号时删掉 Key 和令牌         | 服务支持的话，在服务那边把授权一起取消      |

Athena 目前还不会关注这些账号里的新内容，`watches` 只能是 `false`。

## 从模板开始

自己写插件，从[社区插件的仓库](../README.zh_CN.md#社区插件)里的 `templates/source` 开始。它是一个完整的插件：用 Key 连接 Todoist，带测试。要改哪些地方、怎么跑测试、怎么打包，写在它的 `GUIDE.zh_CN.md` 里；怎么投稿，见那边的 `CONTRIBUTING.zh_CN.md`。`id` 写成 `community.<作者>.<名字>`。我们自己的插件在这里的 `plugins/<名字>/`，`id` 是 `ai.phi.<名字>`。

- `id` 定了就不能再改，用户的账号是按它保存的。
- 数据源写在 `src/index.ts`，测试放在旁边。
- `README.md` 是用户安装前看到的介绍，中文放在 `README.zh_CN.md`；图标是 `icon.svg`。

同一个插件在这里也有一份：[`test-support/todoist-source`](../test-support/todoist-source)，可以和本文对照着看。它只是样例，不会发布。

## 清单怎么写

```json
"engines": { "athenaPluginApi": "^1.2.0" },
"meta": { "name": { "en": "Example Tasks", "zh_CN": "示例待办" }, "category": "other" },
"main": "index.js",
"contributes": {
  "toolSummary": "Find and add tasks in Example Tasks.",
  "sources": [
    {
      "id": "tasks",
      "name": { "en": "Example Tasks", "zh_CN": "示例待办" },
      "auth": {
        "type": "fields",
        "fields": {
          "apiKey": {
            "type": "secret",
            "required": true,
            "label": { "en": "API key", "zh_CN": "API 密钥" }
          }
        }
      },
      "actions": [
        {
          "name": "find_tasks",
          "title": { "en": "Find tasks", "zh_CN": "查找待办" },
          "description": "Returns the open tasks that contain a text, at most 50.",
          "effect": "read",
          "investigation": {
            "records": "tasks",
            "objectId": ["id"],
            "link": ["url"],
            "actor": ["creatorId"],
            "absent": ["thread"]
          },
          "inputSchema": {
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"],
            "additionalProperties": false
          }
        },
        {
          "name": "add_task",
          "title": { "en": "Add a task", "zh_CN": "添加待办" },
          "description": "Adds a task to the person's own list. Nobody else sees it.",
          "effect": "write",
          "reachesOthers": false,
          "inputSchema": {
            "type": "object",
            "properties": { "title": { "type": "string" } },
            "required": ["title"],
            "additionalProperties": false
          }
        }
      ]
    }
  ]
}
```

| 字段            | 说明                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `meta.category` | `mail`（邮件）、`files`（文件）、`communication`（沟通）、`development`（开发）或 `other`（其他）   |
| `toolSummary`   | 一行英文，最多 200 个字符。模型一开始只看得到这一行，需要时才加载这些操作                           |
| `sources`       | 只能有一个数据源，插件也不能再提供别的东西                                                          |
| `id`            | 小写字母、数字和 `-`。只在代码里注册时用。账号按插件的 id 保存，不能改的是插件的 id                 |
| `name`          | 给用户看的名字，必须有英文                                                                          |
| `auth`          | 怎么连接账号：[填表单](#填表单)或[网页登录](#网页登录)                                              |
| `actions`       | 1 到 32 个[操作](#操作)。在 `activate` 里注册的必须和这里写的一样，不能多也不能少，否则插件启动不了 |
| `watches`       | 不写，或者写 `false`                                                                                |

这里有 Athena 不认识的内容时，会直接报错，不会忽略。

### 填表单

`"type": "fields"` 让用户填 Key，以及区分账号需要的其他内容。字段只能是 `text`、`url`、`select` 和 `secret`，设置里的其他类型都会被拒绝，选项里也不能写 `origin`。`label` 和 `description` 必须有英文。

填的内容全部交给插件，包括 Key。所以 `secret` 不写 `sendTo`，也不写 `givenToPlugin`；用户安装前会看到插件能拿到这个 Key。

### 网页登录

`"type": "oauth2"` 会打开服务自己的网页，用户在那里登录：

```json
"auth": {
  "type": "oauth2",
  "authorizationUrl": "https://tasks.example.com/oauth/authorize",
  "tokenUrl": "https://tasks.example.com/oauth/token",
  "scopes": ["tasks:read", "tasks:write"],
  "clientId": "your-client-id",
  "redirectPort": 47123
}
```

| 字段                           | 说明                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorizationUrl`、`tokenUrl` | `https` 地址，不能带用户名和 `#`。`authorizationUrl` 里的查询参数会保留：有的服务要写上 `?access_type=offline` 才给刷新令牌                     |
| `scopes`                       | 需要的权限，每一项只写一个，Athena 用空格把它们连起来。服务要求用逗号分隔时，全部写在同一项里。只写操作用得上的：以后每加一项，用户都要重新登录 |
| `clientId`                     | 你在服务那边注册的应用的客户端 ID。不写时，由用户填自己的应用的客户端 ID，应用有密钥的话也填上                                                  |
| `redirectPort`                 | 1024 到 65535。有的服务要求事先登记完整的返回地址，这时才写；不写就用任意一个空闲的端口                                                         |

写了 `redirectPort`，在服务那边登记的地址必须是 `http://127.0.0.1:<端口>/oauth/callback`。写成 `localhost` 就对不上。

`tokenUrl` 必须返回 JSON，`access_token` 要在最外层。没有 `expires_in` 时，Athena 会当作这个令牌一直有效，不会刷新。

清单谁都能看到，所以没有写客户端密钥的地方。请注册不需要密钥的应用，或者不写 `clientId`。

## 操作

操作的 `name`、`title`、`description` 和 `inputSchema` 与[工具](tool-plugins.zh_CN.md#清单怎么写)相同，另外还有：

| 字段            | 说明                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `effect`        | `read` 或 `write`，[选法和工具一样](tool-plugins.zh_CN.md#effect-怎么选)。没有 `local`：只在本机计算的事用不到账号 |
| `reachesOthers` | 只能写在 `write` 的操作上，而且只能是 `false`，见下文                                                              |
| `investigation` | 只能写在 `read` 的操作上，见[下文](#investigation)                                                                 |

Athena 会给每个操作加一个参数 `account`，写明用哪个账号，调用你的代码之前再去掉。操作自己不能有同名的参数。为了看得出有没有，参数都要写在 `properties` 里：`inputSchema` 的最外层不能用 `$ref`、`then`、`else`、`dependencies`、`dependentRequired` 和 `dependentSchemas`。

### `reachesOthers`

对 `write` 的操作，除非用户已经明确要求做这件事，Athena 都会先问。写上 `"reachesOthers": false`，表示这个操作不会给别人发东西，不会通知别人，也不会邀请别人。这时由 Athena 自己检查每次调用，觉得不对才问用户。

| 操作                                 | `reachesOthers` | 为什么                               |
| ------------------------------------ | --------------- | ------------------------------------ |
| 往用户自己的清单里加一条待办         | `false`         | 别人看不到                           |
| 标为已读                             | `false`         | 只有用户自己看到的变了               |
| 把待办分配给某个人                   | 不写            | 服务会通知那个人                     |
| 完成一条待办，可能在共享的清单里     | 不写            | 别人看得到，分配它的人可能会收到通知 |
| 在共享页面上评论                     | 不写            | 别人会看到，有的人还会收到通知       |
| 往任意清单里加待办，可能是共享的清单 | 不写            | 要看参数才知道。拿不准就不写         |

写错了，Athena 就可能不问用户，直接把内容发给别人。审查时会逐个核对。

### `investigation`

Athena 在提醒用户之前，可能会先在后台核实情况，这时没有人可以问。它只用写了 `investigation` 的操作，而且要认得出返回的是什么。所以这里不像工具那样写 `true`，而是写明这些内容在 `data` 的什么位置：

| 字段       | 说明                                                                                 |
| ---------- | ------------------------------------------------------------------------------------ |
| `records`  | 记录在哪里，可以是一条，也可以是一个列表。不写时，`data` 本身就是记录或列表          |
| `objectId` | 这条记录的编号。必填                                                                 |
| `link`     | 它的网页地址                                                                         |
| `thread`   | 它属于哪里的编号，例如会话、页面、清单或项目                                         |
| `actor`    | 写它或建它的人的编号                                                                 |
| `absent`   | `"thread"`、`"actor"` 或两个都写，表示服务没有这一项。这两项要么写位置，要么写在这里 |

`records` 是一个位置，其他几项是列表，写的是在一条记录里的位置。位置的各级用点隔开，例如 `creator.id`。从前往后，以第一个有值的为准，`null` 算没有值。**只认文字**：这个值是数字或空白时，不管后面的位置有没有文字，整次返回的结果都不会用。所以数字要先转成文字再返回，但缺的内容不要转：`String(null)` 会变成文字 `null`。位置中间经过列表时取不到内容，所以 `actor` 不能是几个人的列表。

编号要用服务自己给的、不会变的那一种，而且处处一致：用户自己写的内容，`actor` 就是 `identify` 返回的 `id`。

**只要有一条记录缺了这里写明的内容，整次返回的结果 Athena 都不会用**。每条记录都要有 `objectId`；`thread` 和 `actor` 没有写进 `absent` 的，也必须有。所以返回之前，先去掉缺内容的记录，并写明去掉了几条，否则用户在对话里会以为没有这些内容。

以后用户可以让 Athena 不看某个会话或某个人，Athena 就靠这里写的位置来判断。所以服务确实没有这一项时，才写进 `absent`。

## 写代码

```ts
import type {
  AthenaPlugin,
  PluginManifest,
  SourceAccount,
} from "@phi-ai/athena-plugin-sdk/athena-plugin";
import { SourceSignInNeeded } from "@phi-ai/athena-plugin-sdk/errors";
import manifest from "../athena-plugin.json";

async function ask(account: SourceAccount, path: string, init: RequestInit): Promise<any> {
  const hint = init.method ? " It may have worked: look before trying again." : "";
  // `json()` 的报错会带出服务的回答，所以不用它。
  const lost = (): never => {
    init.signal?.throwIfAborted();
    throw new Error(`The service's answer was lost or could not be read.${hint}`);
  };
  const response = await fetch(`https://api.example.com/v1${path}`, {
    ...init,
    // 网页登录的账号写：`Bearer ${await account.token()}`。
    headers: {
      authorization: `Bearer ${account.fields.apiKey}`,
      "content-type": "application/json",
    },
    redirect: "error",
  }).catch(lost);
  if (response.status === 401) throw new SourceSignInNeeded();
  if (!response.ok)
    throw new Error(
      `The service answered with status ${response.status}.${response.status < 500 ? "" : hint}`,
    );
  return response.status === 204 ? undefined : response.json().catch(lost);
}

const activate: AthenaPlugin["activate"] = (api) => {
  api.sources.register("tasks", {
    async identify(account, { signal }) {
      const me = await ask(account, "/me", { signal });
      return { id: String(me.id), name: me.email };
    },
    actions: {
      async find_tasks({ text }: { text: string }, { account, signal }) {
        const found = await ask(account, `/tasks?${new URLSearchParams({ text })}`, { signal });
        const tasks = found.items.map((task: any) => ({
          id: String(task.id),
          title: task.title,
          url: task.url,
          creatorId: String(task.creator.id),
        }));
        return { data: { tasks } };
      },
      async add_task({ title }: { title: string }, { account, signal }) {
        const body = JSON.stringify({ title });
        const task = await ask(account, "/tasks", { method: "POST", body, signal });
        return { data: { id: String(task.id), url: task.url } };
      },
    },
  });
};

export const plugin: AthenaPlugin = {
  // TypeScript 自己看不出文件里正好有一个数据源。
  manifest: manifest as unknown as PluginManifest,
  activate,
};
```

- **`account`**：这次要用的那一个账号，有它在 Athena 里的 `id` 和 `name`、用户填的内容（`fields`），以及 `token()`。拿不到其他账号。
- **`token()`**：返回网页登录的账号的访问令牌，快过期时会先刷新。每次请求都重新调用，不要把结果存起来。填表单连接的账号没有令牌，调用会报错。插件看不到刷新令牌。
- **`identify`**：说明这是谁的账号。Athena 在连接账号和重新登录时调用，最多等 20 秒。`id` 是文字，用服务自己给的固定编号，不要用邮箱和名字，这些会变。Athena 靠它认出账号是否已经连接过，以及登录的是不是换了人。`name` 是账号在 Athena 里最初的名字。`groups` 可以写用户所在团队的编号。
- **操作**：拿到的参数已经按 `inputSchema` 检查过，返回 `{ data }`，内容要能写成 JSON。只返回模型用得上的，不要把服务的回答原样全给。太长的结果会被截断，在后台截得更早。所以要分页返回，`cursor` 和条数放在记录前面。
- **`revoke`**：可以不写。断开账号时，用它在服务那边取消 Key 或令牌。所有账号一共最多等 10 秒，不管结果如何，Athena 都会删掉这个账号。服务那边没有取消成功时，要抛出错误。这时，或者没有写 `revoke` 时，Athena 会告诉用户自己去服务那边取消。在这里调用 `token()`，拿到的可能是刚刷新的令牌；登录已经失效时，它会报错。
- **`signal`**：用户点停止或者时间到了，它就会中止，操作的时间是 60 秒。每个请求都要带上它。
- **出错**：服务不再接受这个 Key 或令牌时，抛出 `SourceSignInNeeded`，Athena 会请用户重新登录。其他情况抛出 `Error`，写清楚出了什么问题、能怎么办。在对话里，模型看得到大约前 200 个字符；在后台核实时，它只看得到 Athena 自己写的一句固定的话。`write` 的操作失败后不要自己重试。没有收到回答，或者回答是 5xx 时，操作可能已经成功了，要在错误里写明，否则模型会再试一次。

### Key 会交到你手里

在别处，Key 由 Athena 自己加到请求上，插件看不到。数据源不一样，插件会拿到 Key 和令牌，自己发请求。所以只能把它们发给所属的服务，必须用 `https`，也不要带着它们跟随跳转。不要写进日志，也不要返回：Athena 看到了会抹掉，但不要指望这一点。

## 什么时候要升大版本

大版本要用户同意后才会更新，更新前会告诉用户有什么变化。下面这些改动要升大版本：

- 登录方式变了，每个账号都要重新登录：新增权限，换了 `authorizationUrl`、`tokenUrl` 或 `clientId`，在填表单和网页登录之间换了，多了必填的字段，字段换了类型，或者 `select` 少了一个选项；
- 新增一个 `write` 操作，或者把操作从 `read` 改成 `write`；
- 给原来没有 `"reachesOthers": false` 的操作加上它；
- 给原来没有 `investigation` 的操作加上它；
- 多要一个原来不要的 Key；
- 删掉操作、给操作改名，或者多了一个必填的参数。

换 `redirectPort`、改文字、减少权限、增加选项、增加可以不填的字段（`secret` 除外）、去掉一个字段都不用。这些改动仓库的检查都查得出来。

## 审查时看什么

1. 写了 `"reachesOthers": false` 的操作，是不是真的影响不到别人。
2. `identify` 和写成 `read` 的操作，会不会改动服务里的内容。
3. `investigation` 写的位置是不是真的对得上，用的是不是服务的固定编号；写在 `absent` 里的，服务是不是真的没有。
4. Key 和令牌是不是只发给了这个服务。

其他插件要有的它也要有：写明服务怎么收费、数据发到哪里的介绍，测试，以及图标。

## 测试

`@phi-ai/athena-plugin-sdk/testing` 的 `createTestApi` 会把注册的数据源放在 `sources` 里。账号由测试自己造，服务用 `127.0.0.1` 上的假服务或者自己写的 `fetch` 代替，测试不访问真实的服务，也不放真实的 Key。你的代码用的是全局的 `fetch`，所以要换掉的是它，不是传给 `createTestApi` 的那个：

```ts
test("an account is known by the service's own id", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://api.example.com/v1/me");
    return Response.json({ id: 7, email: "me@example.com" });
  });
  const { api, sources } = createTestApi({
    manifest: plugin.manifest,
    fetch: async () => assert.fail("a source does not use this one"),
  });
  await plugin.activate(api);
  const source = sources.get("tasks")!;
  const account = {
    id: "1",
    name: "Me",
    fields: { apiKey: "a-key-for-tests" },
    token: async () => assert.fail("this account has no token"),
  };
  const { signal } = new AbortController();
  assert.deepEqual(await source.identify(account, { signal }), { id: "7", name: "me@example.com" });
});
```

操作这样调用：`source.actions.find_tasks!({ text: "milk" } as never, { account, signal })`。

注册时，清单里没有的数据源或操作会报错，少了操作也会报错。它不会按 `inputSchema` 检查参数，也不会核对 `investigation` 写的位置和返回的内容，所以要自己测每个位置都取得到文字，可以参考[样例的测试](../test-support/todoist-source/src/index.test.ts)里的 `assertMarked`。至少要测：正常的结果、Key 被拒绝（`SourceSignInNeeded`）、失败时会抛出错误。

## 在 Athena 里试

照模板的 `GUIDE.zh_CN.md` 打包，安装包会写到 `dist/<id>-<version>.athenapkg`。打开**设置 → 插件 → 从文件安装…**选它。自己打的包没有签名，Athena 会提醒。

连接两个测试用的账号。先不说账号名，让 Athena 查其中一个里的内容，再说明账号名试一次。每个 `write` 操作试两次：一次说清楚要做什么，一次说得含糊。最后在服务那边取消 Key，Athena 应该会请你重新登录。
