# dsh-plugin-media-sense · 0.2.0

DSH 视听感知插件。主模型调用四个工具，在宿主机用 FFmpeg 选片，按需把选段发往支持 OpenAI Responses 媒体输入的端点。远程分析、本轮附件和自主读片分别授权，安装时均关闭。

## 安装或升级

使用 Node ≥ 24.9、DSH Web 和 FFmpeg（含 ffprobe）。以下命令以 web profile 为例。可安装本地包或从组织仓库安装，二选一。

```sh
# macOS 如未安装 FFmpeg
brew install ffmpeg
dsh plugin --profile web add "$HOME/Downloads/dsh-plugin-media-sense-0.2.0.tgz"
# 或
dsh plugin --profile web add github:lunaria-atelier/dsh-plugin-media-sense
```

升级前备份 profile 的 cordis.patch.yml。重启原 DSH 服务，打开 **设置 → 视听感知**，也可从插件详情进入。没有入口时检查 `dsh web --dump-config`、重启服务、刷新浏览器。若通过 launchd 启动，确认服务 PATH 包含 ffmpeg、ffprobe 所在目录，如 /opt/homebrew/bin。环境变量也必须由服务进程继承，仅在 SSH 终端 export 不能更改运行中的服务。

## 选一条连接

在服务环境设置对应凭据，页面选提供商，填写模型 ID。密钥不会写入插件表单或发送给主模型。切换提供商时会清空页面上的模型覆盖项，保存前可放弃修改。服务环境变化需重启 DSH。

| 提供商 | 服务环境变量 | 默认模型及端点 |
| --- | --- | --- |
| OpenRouter | `MEDIA_SENSE_OPENROUTER_KEY` | `openai/gpt-6.3-astra`，https://openrouter.ai/api/v1/responses |
| Magpie | `MEDIA_SENSE_MAGPIE_KEY` 和 `MEDIA_SENSE_MAGPIE_ENDPOINT` | 填网关实际暴露的模型或分组 ID，环境变量为完整 Responses URL |
| OpenAI | `MEDIA_SENSE_OPENAI_KEY` | `gpt-6.3-astra`，https://api.openai.com/v1/responses |
| 沿用 0.1 | `MEDIA_SENSE_API_KEY`，可选 `MEDIA_SENSE_ENDPOINT`、`MEDIA_SENSE_MODEL` | 沿用旧配置，未指定时为 OpenAI 官方端点和模型 |

未指定 provider 时，若启动环境有旧版 MEDIA_SENSE_API_KEY，将选择 legacy，否则默认 openrouter。每类媒体优先用自己的模型 ID，留空再用默认模型。只发给选定端点，不做自动重试、换站或订阅渠道判断。网关内部的分组、账号轮转和后备路由由网关控制。如只打算使用 OpenRouter，在 Magpie 中给媒体单建只含 OpenRouter 的路由并检查后备配置。

Magpie 示例（地址和模型 ID 请按实例修改）：

```sh
MEDIA_SENSE_MAGPIE_ENDPOINT=https://gateway.example.com/v1/responses
MEDIA_SENSE_MAGPIE_KEY=<专用网关密钥>
```

优先 HTTPS。允许回环 HTTP。仅 Magpie 的 RFC1918 私网 IPv4 字面地址可额外设置 `MEDIA_SENSE_ALLOW_LAN_HTTP=1` 启用明文 HTTP，此时凭据和媒体在该链路上明文传输。不自动跟随重定向。第三方网关需要保留 input_audio、input_image、video_read 等字段，仅支持 Chat Completions 的模型不能直接用。参考 [OpenRouter 客户端视频读取](https://openrouter.ai/docs/cookbook/video-understanding/read-video-frames-and-audio) 和 [OpenAI 音频输入](https://developers.openai.com/api/docs/guides/audio-understanding)。

## 第一次验证

1. 本机建立专用媒体文件夹，设置 mediaRoot 绝对路径。可执行 `mkdir -p "$HOME/MediaSense"` 并将一首自己的 Demo 放入其中。先让主模型用 media_probe 检查 demo.m4a。该工具不会向媒体 API 发请求。
2. 确认提供商、凭据和预算后，开启远程分析。在 DSH 命令栏分别运行下列命令。**每个 test 会产生 API 费用**，只发送本地生成的 1 秒素材。usage 只读本地账本。

| 命令 | 检查内容 |
| --- | --- |
| `/media test audio` | 语音模型，440 Hz 单音 |
| `/media test mixed` | 视频模型，蓝色画面与单音 |
| `/media test adaptive` | 视频模型，需额外开启自主读片，测试客户端多轮回传 |
| `/media usage` | 当日按来源、提供商、模型和计费依据汇总 |

3. 协议完成仅表示收到有效响应。请核对颜色、音调和 coverage。自主模式若只返回一种模态会提示部分覆盖。音乐模型单独设置时，请另用 music_listen 验证。若 400，检查模型权限、网关字段和请求体限制。401/403 检查所选提供商凭据。账本写入失败会在发送前阻止新调用。

## 工具与附件

| 工具 | 用途 | 示例参数 |
| --- | --- | --- |
| media_probe | 探测时长、音视频轨、默认音轨输入估价 | `{"file":"demo.m4a"}` |
| music_listen | 旋律、配器、情绪变化 | `{"file":"attachment:1","seconds":15,"focus":"副歌前发生了什么变化？"}` |
| audio_listen | 语音、环境声、视频音轨 | `{"file":"clip.mp4","seconds":10}` |
| video_watch | 均匀抽帧与同步音轨 | `{"file":"clip.mp4","start":5,"seconds":10}` |

- 本地文件用媒体目录相对路径，不接受 URL、绝对路径或越界软链接。请只开放受信任的目录，避免处理时替换文件。允许远程分析后，具备工具权限的会话可发送该目录的片段，无逐次确认。
- 启用“读取本轮 DSH 与 Discord 附件”后，按出现顺序用 attachment:1、attachment:2 引用当前轮次用户文件，无需 mediaRoot。DSH file 引用经宿主附件流读取，临时副本在调用结束后删除。Discord 适配 @xmanrui/dsh-im 5.14.1 的 discord- 来源及 dsh_im_files 清单，只读会话本地工作区 .dsh-im/inbound 下对应文件，不扫描目录、不下载链接。IM 清单来自消息文本，不是身份凭证，仅对可信会话启用。单附件最多 128 MiB。若桥接端只发链接、会话没有本地 cwd 或文件已清理，请重新发送文件和问题。宿主和 IM 的原件保留策略独立。
- start、seconds 均为秒。显式越界报错。音频统一为 24 kHz 单声道 WAV，不能用于立体声像或精确混音判断。帧时间为采样目标。coverage 记录原片采样点、请求的音轨范围和拒绝次数。图音不同长时实际音轨可能更短。
- video_watch 传 `"adaptive":true` 可使用 video_read。模型只能在虚拟选段内请求音轨、元数据和裁切画面。每次最多 4 次 HTTP 请求、每轮最多 8 个调用、最高 8 FPS，重读累计计入帧数及音频时长。无状态回放会重复产生输入成本。普通模式不依赖 storyboard，也未进行镜头检测。

## 预算与隐私

默认每日 $0.50、用户分享每次 $0.20、自主每次 $0.05，任一为 0 即阻止相应新请求。按 UTC+8 午夜换日。当前轮次有 source.kind=user 的用户消息按 shared 计，其他按 auto 计。若主动插件也模拟 user 消息，会归为 shared。测试单列 test，使用分享单次上限。均为软预算，真正的消费硬限额请在上游设置。

每次 HTTP 请求前用 SQLite 事务预留估算输入及最大输出，超额即停。收到 usage.cost 时按上游美元金额记账，否则按 usage 的输入、输出 token 估算。字段缺失或传输失败保留预留额，标为待确认，无自动对账。默认估价每百万输入 $8、输出 $40，按模型自行调整，共用一组费率。估价未精确建模缓存和多模态倍率，实际费用可能超过估算。账本位于 `$DSH_HOME/media-sense/usage.sqlite`，未设置 DSH_HOME 时使用 ~/.dsh/media-sense，可设 MEDIA_SENSE_STATE_DIR 覆盖。相同目录的 profile 共享预算。保存时间、来源类别、提供商、请求模型、金额及依据，不记录密钥和素材。

| 配置 | 默认 |
| --- | --- |
| dailyUSD / sharedUSD / autoUSD | 0.50 / 0.20 / 0.05 |
| inputRate / outputRate | 8 / 40 |
| maxAudioSeconds / maxVideoSeconds | 300 / 30 秒 |
| maxFrames / maxCallsPerTurn | 6 帧 / 2 次分析 |
| maxOutput | 每请求 768 tokens（含推理） |

自主调用未指定长度时最多 60 秒音频或 15 秒视频，自主视频至多 2 帧。指定长度仍受配置及美元预算约束。每会话最多缓存 16 条分析，30 分钟失效，缓存命中不发请求。插件不附带对话历史、人设或长期记忆，focus 可能含敏感信息，工具参数和结果可能进入会话。store:false 不保证上游零留存。

## 开发与验证

```sh
npm ci
npm test
npm pack
```

Linux / Node 24 / DSH 0.3.0-rc.4 下验证过 Web 设置、安装及探测。测试使用真实 FFmpeg、模拟 Responses 和附件样本，不需要付费凭据。尚未完成真实 OpenRouter、Magpie、Discord 和 macOS 联调。卸载用 `dsh plugin --profile web remove dsh-plugin-media-sense`，再移除相应 profile 覆盖项。
