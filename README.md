# Multica Bot

Orca 插件：把 Multica 的 agent 对应到 Orca bot。插件自己就是 Multica 的 daemon，领到 issue 就叫醒对应的 bot，做完把回答写回 issue。

设计和进度见 [docs/plan.md](docs/plan.md)。现在还不能在面板里设置连接。

```sh
orca plugin types .      # 生成类型声明（.orca/types，不进 git）
orca plugin validate .
orca plugin check .
orca plugin test .       # 只用假的 Orca 和假的 Multica
```

- `src/orca/`：Orca 本机 socket，所有内部接口都在 `bots.ts`
- `src/multica/`：Multica 的 daemon 接口
- `src/daemon/`：领任务（`daemon.ts`）、跑一个任务（`run.ts`）、和 bot 的约定（`brief.ts`）、保存（`store.ts`）
