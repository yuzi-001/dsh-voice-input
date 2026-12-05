# dsh-voice-input

给 DSH 加一个语音按钮：点一下进「通话模式」，麦克风一直开着；你说的话在后台转成文字、不显示；说到「执行」这种确定的话，才把攒下的内容一次性发出去。

不朗读、不打断你说话，只在你要动手的时候才动。
- 连续 5 分钟没认出人话（只有噪音不算），自动退出通话，不会一直占着麦克风。

## 它是怎么转写的

不自己带模型。转写交给 DSH 宿主里的 `speechToText` 服务——也就是它自带的 SenseVoice（本机跑，不联网，模型在 `~/.dsh/speech-to-text/sensevoice`）。

链路：

```
点一下 → 麦克风常开 → 音量判音（有声音录一段，静 0.9 秒切段）
      → webm 解成 16 kHz 单声道 PCM16 WAV
      → POST /dsh-voice-input/stt
      → ctx.speechToText.resolve({ audio }) + transcribe(spec, signal)
      → 文字进后台缓冲（不上屏）
      → 缓冲里出现触发词 → 一次性塞进输入框并回车
```

宿主只收**规范的 16 kHz 单声道 PCM16 WAV**（`validateWave` 会逐字节校 header），所以客户端必须先转格式。

宿主没挂 `speechToText` 时，回退到外部 HTTP 转写服务（`DSH_VOICE_INPUT_URL`，默认 `http://127.0.0.1:8770`）。两条都断了，按下去会明说"没有可用的识别器"。

## 用法

- **点一下** 🎙 → 进入通话，圆钮变红，右下角红点在呼吸。
- 正常说话，想说什么说什么。说的内容**不显示**。
- 说到触发词才发送。默认：`执行`、`动手`、`开始吧`、`开始干`、`就这么办`、`就这么定`、`照做`、`上吧`、`干吧`、`办了它`、`去办`、`开始执行`。
- **再点一下**（或按 Esc）退出通话。
- 右键圆钮可以隐藏，`Ctrl+Shift+9` 来回切。

发送行为：写进最后一个落过光标的输入框，然后模拟回车；如果界面没接住回车，会再找"发送"按钮点一下；都不成，就把文字留在输入框里提示你手按一下。

## 为什么文字不上屏

你说话的时候界面不该跟着跳。转写结果只进后台缓冲，攒到你说"执行"才一次性交出去——这样中间的口误、停顿、自言自语都不会变成消息。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `DSH_VOICE_INPUT_URL` | `http://127.0.0.1:8770` | 回退用的外部转写服务 |

路由：

- `POST /dsh-voice-input/stt` —— WAV 字节，回 `{ ok, text, provider }`
- `GET /dsh-voice-input/health` —— `{ host: 宿主识别器在不在, external: 回退地址 }`
- `GET /dsh-voice-input/client.js` —— 网页端注入的客户端脚本

## 怎么接进页面的

DSH 插件是 cordis 插件，`export default { name, inject, apply }`。

- **网页端**：`ctx.webServer.tapIndex(html)` 在 `</body>` 前插 `<script>`。
- **桌面端**：`tapIndex` 不生效（桌面页面走 `dsh-app://`，不经过宿主的 `renderIndex()`），唯一通道是 `root.on('webserver/index-inject', table => table.push({ kind: 'script', placement: 'body', text }))`，所以客户端脚本是**内联**注入的。

## 已知问题

- 麦克风只能在 `http://127.0.0.1`、`localhost` 或 https 下用。
- 触发词靠正则匹配，说太快或识别错字会漏；漏了就再说一遍"执行"。
- 静音阈值是按环境噪声自适应算的，风扇声大的房间可能一直不切段。
- SenseVoice 对短句还行，专业词会错；要更准得换更大的 provider。
- 首次使用要装依赖、下模型（宿主 `sensevoice` 的 assets 指向 HuggingFace），网络不通就转不动。

## License

MIT


通话模式里每一段话都先在本地落一份，再送去识别：

- 同名 `.txt` —— 这段识别出来的字

目录可以用环境变量 `DSH_VOICE_DIR` 换；那个目录写不进去就退回 `%USERPROFILE%\dsh-voice`。

## 和官方录音按钮的关系

DSH 自带一个录音按钮（`data-voice-activity`，走单次录音）。装上本插件后：

- 检测到官方按钮：本插件**不显示自己的按钮**，接管官方那个的按下动作——按一下进入通话模式，再按一下退出。通话中官方按钮内描一道红边。
- 没检测到官方按钮：退回到输入框发送键左边的小话筒；再找不到就浮在右下角。
- 官方按钮那套单次录音行为会被挡掉（`pointerdown` 捕获阶段直接吞掉），不会两边同时抢麦克风。

## 改了代码不用刷新页面

页面里注入的是一行版本号（`window.__DVI_VER__`）+ 脚本。脚本每 30 秒问一次 `/dsh-voice-input/version`（版本 = 包版本 + 脚本修改时间）：

- 版本没变：什么都不做。
- 版本变了：先把自己整个拆干净（监听、元素、样式、观察器、麦克风全收），再拉新代码原地跑起来。通话中换版本会自动重进通话。

所以改前端、改玩法，只改 `client/voice-input.js` 就行，`Ctrl+R` 都不用按，半分钟内页面上就是新的。改宿主侧（`lib/index.js`）仍然要重启 DSH，因为那是进程里的代码。

## 排障记录

踩过的坑都写在 [docs/排障记录.md](docs/排障记录.md)：说两三次才执行、录音没写进文件、热更新把自己挡住、Windows 上改 JSON 的坑。
