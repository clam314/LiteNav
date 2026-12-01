# 调研：角色接入 TTS（Fish Audio）并对口型

> 2026 年 12 月调研，尚未实现。结论、数据和验证方法记在这里，动手实现时从这里接着做。

## 结论

可以做到。做法是**按音量对口型**：TTS 合成的音频在浏览器里播放时，用 Web Audio 的 `AnalyserNode` 每帧算一次音量（RMS），平滑后映射成 0–1 的张嘴程度，在模型每帧的动作更新之后写入它的张嘴参数。这也是 Live2D 官方 SDK 的做法，不依赖语种，中文、日文都能用。

能直接用的是**碧蓝航线的 Live2D 角色**；天命之子基本不行；NIKKE、棕色尘埃 2 只能近似。

## 各来源的可行性

| 来源 | 数量 | 张嘴参数 | 可行性 |
|---|---|---|---|
| 碧蓝航线 Live2D（Cubism 3/4） | 245 | 244 个 `model3.json` 里 238 个在 `Groups` 中声明了 `LipSync` | 直接可用 |
| 天命之子 Live2D（Cubism 2） | 943 | 抽查 30 个 `.moc`，只有 3 个有 `PARAM_MOUTH_OPEN*` 一类参数 | 基本不行 |
| NIKKE（Spine 4.x） | 413 | 都有嘴部 slot/附件，但命名各异；抽查 10 个，2 个有 `talk_start` / `talk_end` 动画 | 只能近似 |
| 棕色尘埃 2（Spine 4.x） | 208 立绘 + 175 动作 | 同上；抽查 6 个立绘，3 个有 `_faceN_talk` 动画 | 只能近似 |
| 碧蓝航线动态立绘（Spine 3.8） | 141 | 未检查 | 估计不行 |

碧蓝航线 `LipSync` 组里声明的参数：`ParamMouthOpenY` 217 个，其余是 `ParamMouthOpenY2`、`ParamMouthOpenYSD` 等变体；个别是自定义名，例如火奴鲁鲁·两人的夏日祭声明的是 `ParamMouthKaiBiwawa`，但模型里同时也有 `ParamMouthOpenY`。没有声明 `LipSync` 的 6 个：zhangwu_2、baifeng_2、fengyun_4、shuixinghao_2、banerwei_3、suweiaitongmeng_2。**建议同时写入声明的参数和 `ParamMouthOpenY`（如果存在）。**

Spine 角色的近似方案：有说话动画的，在有声音时把它放在一条高位轨道上播放，按音量调混合比例（`TrackEntry.alpha`）。这只是“在说话”，不逐字对口型，而且要逐个模型适配，**未验证**。

## 已验证的部分

在服务器版页面（devicePixelRatio 2，1440×900）里临时暴露模型对象做的验证，测试代码已删除：

- **参数生效**：碧蓝航线·阿达尔伯特亲王（`ParamMouthOpenY`），停掉动作后把参数在 0 和 1 之间反复切换，嘴在闭合的线和张开的口型之间变化，四次切换结果一致。
- **写入时机**：pixi-live2d-display 0.4.0 的 Cubism 4 模型每帧依次 `emit('beforeMotionUpdate')` → 动作 → `emit('afterMotionUpdate')` → 眨眼、物理等 → `emit('beforeModelUpdate')` → `coreModel.update()`。在 `internalModel.on('beforeModelUpdate', …)` 里用 `coreModel.setParameterValueById(id, value)` 写入，动作不会覆盖它。注意 `update()` 结束时会 `loadParameters()` 还原，之后读参数值会看到旧值，但画面已经按写入值变形。
- **音频驱动**：点击页面后建 `AudioContext`，用一段测试信号（180 Hz 锯齿波，每秒约 5 个音节，输出静音）经 `AnalyserNode` 取 RMS，`target = min(1, rms × 3)`，上升系数 0.6、回落系数 0.3 平滑。4 秒里张嘴程度随音节在约 0.3–0.9 之间起伏（约 34 帧/秒）。回落偏慢，音节间嘴没完全合上，实现时要调。

## Fish Audio 接口要点

来源：Fish Audio 官方文档（见文末链接）。

- **普通合成**：`POST https://api.fish.audio/v1/tts`，`Authorization: Bearer <key>`，可选请求头 `model`（`s2.1-pro` 默认，`s2.1-pro-free` 免费档，另有 `s2-pro`、`drama-3`、`s3-pro`；`s1` 将于 2026-12-31 下线）。请求体主要字段：`text`、`reference_id`（音色）、`format`（`mp3` 默认 / `wav` / `pcm` / `opus`）、`sample_rate`、`latency`（`low` / `balanced` 默认 / `normal`）、`prosody.speed`、`language`（如 `zh-CN`，只用于文本规范化和对齐）。响应分块传输。
- **带时间戳的流式合成**：`POST /v1/tts/stream/with-timestamp`，SSE，每条事件含 `audio_base64`、`alignment.segments[]`（按词的 `text` / `start` / `end` 秒，相对本段）、`chunk_seq`、`chunk_audio_offset_sec`。对口型用不到，可用于字幕。
- **实时 WebSocket**：`wss://api.fish.audio/v1/tts/live`，MessagePack 帧，`start` / `text` / `flush` / `stop` 事件。只支持 `Authorization` 请求头，**浏览器的 WebSocket 不能设请求头，无法直接用**。
- **跨域**：对 `https://api.fish.audio/v1/tts` 发 CORS 预检（OPTIONS，`Origin: https://example.com`）返回 404，没有 `Access-Control-Allow-Origin`，**页面里不能直接请求**。

因此：

- **服务器版**：server.py 加一个 `POST /api/tts` 转发，密钥放在服务器环境变量或数据目录，不进浏览器。
- **Chrome 插件**：在后台脚本或插件页面里请求，申请 `https://api.fish.audio/*` 可选主机权限后不受跨域限制。密钥只存在 `chrome.storage.local`，**不要放进会云同步的设置**。

## 实现时的注意点

- **自动播放**：浏览器要求用户先和页面互动过才能出声。沿用 `companion-voice.js` 的做法：被拒的那句跳过，等下一次点击或按键再放。
- **音频来源要同源**：`MediaElementAudioSourceNode` 接跨域音频时分析结果全是 0。现有语音和 TTS 结果都先下载成 Blob 再播放，不受影响。
- **延迟**：第一版等整段 mp3 返回再播放，短句可以接受；要边合成边说，用 `pcm` 流加 `AudioWorklet` 播放。
- **30 帧模式**：“Live2D 每秒 30 帧”开着时口型同样每秒更新 30 次，够用。
- **口型形状**：按音量只控制开合。要分 a/i/u/e/o 口型需要音素时间，Fish 只给到词级，需在浏览器里做共振峰或 MFCC 分析（类似 uLipSync），投入大、收益小，暂不考虑。

## 建议的步骤

1. 做一个通用的“声音 → 张嘴程度”模块，接到碧蓝航线 Live2D 上；顺带让现有的日语角色语音也对上口型（不需要 Fish 就能看到效果）。
2. 接 Fish：服务器版转发接口、插件请求、密钥和音色设置。
3. 可选：Spine 角色用说话动画做近似。

还没定的：角色说的话从哪里来（固定台词、手动输入，还是接大模型对话），这决定第 2 步的界面。

## 参考

- Fish Audio：[TTS 接口](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech.md)、[带时间戳的流式接口](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech-stream-with-timestamps.md)、[WebSocket 实时接口](https://docs.fish.audio/api-reference/endpoint/websocket/tts-live.md)
- Live2D 官方：[口型同步（LipSync）](https://docs.live2d.com/en/cubism-sdk-manual/lipsync/)
- 带 `speak()` 的 pixi-live2d-display 分支：[RaSan147/pixi-live2d-display](https://github.com/RaSan147/pixi-live2d-display/blob/master/README.md)
