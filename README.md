# Multica Bot

Orca 插件：把 Multica 的 agent 对应到 Orca bot。插件自己就是 Multica 的 daemon，领到 issue 就叫醒对应的 bot，做完把回答写回 issue。

设计和进度见 [docs/plan.md](docs/plan.md)。

## 使用

要求 Orca 1.4.324 或更高版本。

1. 在 Orca 里加载这个文件夹：`orca plugin dev load .`，按提示批准。
2. 打开侧栏的「Multica Bot」，用本机的 Multica 登录，或者手动填写服务器地址和访问凭证。
3. 连接一个或多个工作区，再添加对应关系：选工作区、agent 和 bot。
4. 在 Multica 里把 issue 派给这个 agent。

处理 issue 的指派、评论和唤醒（例如子 issue 都交付后叫醒父 issue 的 agent）。

## 开发

```sh
orca plugin types .      # 生成类型声明（.orca/types，不进 git）
orca plugin validate .
orca plugin check .
orca plugin test .       # 只用假的 Orca 和假的 Multica
```

- `src/orca/`：Orca 本机 socket，所有内部接口都在 `bots.ts`
- `src/multica/`：Multica 的 daemon 接口，读本机登录
- `src/daemon/`：领任务（`daemon.ts`）、管多个工作区（`fleet.ts`）、跑一个任务（`run.ts`）、和 bot 的约定（`brief.ts`）、保存（`store.ts`）
- `src/panel/`：侧栏面板（网页）
- `scripts/try-real-bot.ts`：用真实的 Orca bot 和假的 Multica 试跑，会给 bot 发消息

## 许可证

[MIT](LICENSE)
