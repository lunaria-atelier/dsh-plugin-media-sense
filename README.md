# dsh-plugin-media-sense

让 DSH 的主模型按需听音乐、辨别声音、看视频。插件在本机用 FFmpeg 选片，通过 OpenAI Responses API 取得带时间信息的观察结果，由主模型组织回复。无需切换主模型。

**0.1.0 · 实验版**。默认关闭远程分析。已在 Linux、Node 24、DSH 0.3.0-rc.4 上验证安装、工具注册和本地探测。协议测试使用真实 FFmpeg 和本机模拟 HTTP 服务。尚未验证付费 Astra、第三方网关和 macOS 的端到端表现。

## 在 Mac 上试用

需要 Node ≥ 24.9、DSH Web profile、ffmpeg 和 ffprobe。以下示例使用默认的 web profile，请按实际名称替换。

```sh
brew install ffmpeg  # 已安装可跳过
mkdir -p "$HOME/MediaSense"
ffmpeg -v error -f lavfi -i sine=frequency=440 -t 2 "$HOME/MediaSense/tone.wav"
dsh plugin --profile web add github:lunaria-atelier/dsh-plugin-media-sense
```

也可以安装下载好的包，二选一。请保留本地安装源，便于 pnpm 后续重装。

```sh
dsh plugin --profile web add "$HOME/Downloads/dsh-plugin-media-sense-0.1.0.tgz"
```

在插件设置里填写 `mediaRoot`，或将以下项目合并到 web profile 的 `cordis.patch.yml` 顶层列表。若原文件仅有空数组 `[]`，用下面的列表替换它。目录填写真实绝对路径，可用 `echo "$HOME/MediaSense"` 查看。不要覆盖已有配置。

```yaml
- id: media-sense
  config:
    mediaRoot: /Users/YOUR_NAME/MediaSense
    allowRemote: false
    allowAdaptive: false
```

重启原 DSH 服务，避免同时起第二个实例。先让主模型执行以下任务。

> 只调用 media_probe 检查 tone.wav，告诉我时长和有没有音轨。

预期时长约 2 秒，has_audio 为 true，remoteEnabled 为 false。若工具不可见，先用 `dsh web --dump-config` 检查是否有 media-sense，再检查当前 Agent 预设的工具可见性。若找不到 FFmpeg，确认 **服务进程** 的 PATH 包含 Homebrew 可执行文件目录（Apple Silicon 通常是 /opt/homebrew/bin）。

## 开启听歌

1. 给运行 DSH 的服务进程设置 `MEDIA_SENSE_API_KEY`，使用有对应模型权限的 API 凭据。不要贴进聊天、仓库或共享设置。launchd 启动的服务需要在其启动环境配置，SSH 终端里的 export 不会改变已启动的服务。
2. 将上面的 `allowRemote` 设为 true，重启服务。默认发往 `https://api.openai.com/v1/responses`，模型为 `gpt-6.3-astra`。若使用网关，通过环境变量 `MEDIA_SENSE_ENDPOINT` 指定**完整** Responses URL，`MEDIA_SENSE_MODEL` 指定模型 ID。只接受 HTTPS 或回环 HTTP，不跟随重定向。先确认端点可信并支持相关字段。
3. 将自己可分享的音频复制到媒体目录，命名为 demo.m4a，然后发给主模型以下要求。

> 请用 music_listen 听 demo.m4a 的前 15 秒，描述旋律与配器变化。把时间点和不确定的地方标出来。

短于 15 秒时请修改时长。可用同一参数再调一次，缓存命中时 cached 为 true，usage.requests 为 0。若接口返回 400，先检查网关是否支持 input_audio、模型名称和请求体大小。401/403 先查 API Key 和项目权限。插件不会打印上游错误正文。调用不使用 ChatGPT 订阅额度。

## 四个工具

| 工具 | 发送内容 | 示例参数 |
| --- | --- | --- |
| media_probe | 本机探测，插件不调用外部 API | `{"file":"demo.m4a"}` |
| music_listen | 音轨，侧重旋律、情绪和配器 | `{"file":"demo.m4a","start":30,"seconds":15,"focus":"副歌前有什么变化？"}` |
| audio_listen | 语音、环境声或视频音轨 | `{"file":"clip.mp4","seconds":10}` |
| video_watch | 默认均匀抽帧及可用音轨 | `{"file":"clip.mp4","start":5,"seconds":10}` |

- file 是媒体根目录内的相对路径，支持子目录。只接受本机普通媒体文件，拒绝 URL、上级路径和越界软链接。不支持直接解析 Discord/DSH 附件 ID、流媒体、播放列表或网页链接。请使用专用、受信任的目录，避免其他进程在处理时替换文件。
- start、seconds 单位为秒。省略时从零开始，最多处理配置上限。显式越界会报错。音频转成 24 kHz 单声道 PCM WAV，适合讨论旋律和段落，不适合判断左右声像、高频细节或精确扒谱。视频时间为采样目标，实际图像受源帧率和时间戳影响。
- 工具以原片秒数返回 coverage（抽帧点、请求的音轨区间、被拒读次数）。观察仅供参考。画面和音轨长度不一致时解码结果可能短于请求区间。插件不会自动写入长期记忆。

### 自主看片（实验）

开启 allowAdaptive 后，显式传 `"adaptive":true` 给 video_watch。模型收到以选段为起点的虚拟视频引用，可请求 metadata、裁切画面和音轨。原文件留在本机。采用 store:false 和加密推理项回放，保留 compression。每次分析最多 4 次 HTTP 请求，每轮至多 8 个工具调用，采样最高 8 FPS，累计帧数不超过 maxFrames，音频累计时长不超过选段。超限返回诊断供模型调整。超出轮次后终止，不自动回退或重试。

默认均匀抽帧不依赖其他插件。当前未接入 dsh-video-storyboard 的镜头检测或字幕索引。遇到快速剪辑时，可先缩短选段再查看。

## 预算与数据边界

| 配置 | 默认 | 含义 |
| --- | ---: | --- |
| maxAudioSeconds | 300 | 听音/音乐单次秒数，最大 360 |
| maxVideoSeconds | 30 | 视频单次秒数，最大 90 |
| maxFrames | 6 | 默认均匀采样数量，或自主读取总上限，最大 16 |
| maxCallsPerTurn | 2 | 每会话每轮未命中缓存的分析次数，失败也占用 |
| maxOutput | 1200 | 每个 Responses 请求的输出 token 上限，含推理 |

远程分析启用后，能使用工具的会话可以请求目录内的文件，无逐次确认。仅放入允许发往该端点的素材。插件发送选段、必要时间信息和 focus，不自动附加历史、人设或本地路径。主模型生成的 focus 仍可能包含敏感信息。探测结果、文件相对路径及分析结论可能进入 DSH 会话。store:false 不保证网关或服务端零留存。

缓存仅在内存中，按会话、文件路径及文件状态、请求参数、模型与端点区分，最多 16 条，30 分钟后失效。重启清空。media_probe 的 estimatedAudioInputUSD 以每分钟 1200 计费 token、每百万 8 美元估算默认音频输入，不含画面、文本、输出和多轮重放。usage 累加上游返回的计数，missing 表示计数不完整。预算限制调用规模，不能保证美元硬上限。

## 开发

```sh
npm ci
npm test
npm pack
```

测试只访问本机回环地址，临时生成素材，使用假的 Key。入口 index.js 管理工具和预算，lib/media.js 管理本地解码，lib/astra.js 管理请求与客户端读片。卸载使用 `dsh plugin --profile web remove dsh-plugin-media-sense`，同时移除相应 profile 覆盖项。

下一步优先验证真实端点的音频、图音混合与客户端读片，再考虑 DSH 附件授权、分镜复用、双版本 Demo 对比和本地乐理分析。

参考 [音频理解](https://developers.openai.com/api/docs/guides/audio-understanding) · [视频理解](https://developers.openai.com/api/docs/guides/tools-video-understanding) · [模型价格](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
