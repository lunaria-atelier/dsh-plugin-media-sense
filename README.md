# dsh-plugin-media-sense · 0.3.6

DSH 视听感知插件。主模型调用四个工具，在宿主机用 FFmpeg 选片，按需把选段发往支持 OpenAI Responses 媒体输入的端点。远程分析、本轮附件和自主读片分别授权，安装时均关闭。

版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 0.3.0 · 链接分享与续听

原有四个工具、路由与 API Key 继续使用。升级后，**网络获取默认关闭，已授权附件会在本机暂存以便续听**。[Issue #2 实测反馈](https://github.com/lunaria-atelier/dsh-plugin-media-sense/issues/2#issuecomment-7864588420) 中的 Discord 清单原始相对路径已可直接传入。插件会精确核验本轮清单，无需设置 mediaRoot。跨轮请用返回的 `media_id`。

### 给用户

1. 只听 Discord 上传的歌曲，开启「读取本轮 DSH 与 dsh-im 附件」和「允许发送选段到所选端点」即可。
2. 要分享平台链接，在 Mac 上安装 `brew install yt-dlp`。确认启动 DSH 的服务 PATH 能找到 yt-dlp、ffmpeg、ffprobe。打开「设置 → 视听感知 → 网络与续听 → 获取用户本轮分享的链接」。只接收用户分享时保持「允许主动联网获取媒体」关闭。
3. 发送公开链接或附件，附上一句「听听这首歌」。默认一次最多 300 秒。下一轮说「接着听」即可让模型用上次返回的 ID 继续。想一次多听几段，可以明确说「请分段听完」。实际工具选择由主模型决定。

### 给模型与插件开发者

| 意图 | 工具和入参 |
| --- | --- |
| 先看时长 | media_probe `{"file":"https://www.bilibili.com/video/BV…"}` |
| 听一段 | music_listen `{"file":"attachment:1","focus":"听听配器"}` |
| 续听 | music_listen `{"file":"ms_…","resume":true}` |
| 完整收听 | audio_listen 或 music_listen `{"file":"ms_…","complete":true}` |
| 回放第 83 秒开始的 15 秒 | music_listen `{"file":"ms_…","start":83,"seconds":15}` |
| 继续看下一段 | video_watch `{"file":"ms_…","resume":true}` |

将示例中的链接和 ID 换成真实值。只有收到完整收听要求才使用 complete，不和 start、seconds 组合。它从首个空白区间开始，每段分别计费，最多处理本轮剩余次数，部分成功会带回进度及停止原因。普通调用超时 120 秒，完整收听 300 秒。主动回合不能使用 complete。预算不足时不要自动重试。

- 音频进度按成功提交并得到有效观察的解码区间合并。八分钟音频默认先听 0–300 秒，返回 `remaining_seconds:180`、`next_start:300`，续听后 `covered_audio:[[0,480]]`。可用 media_probe 查询 audio_progress。重复同参数命中缓存不再请求。相邻续段可携带同工具、同模型和端点上一段观察的末尾 600 字。
- 视频按抽样窗口 `sampled_windows` 续看。实际采样时间见 `coverage.frames`，实际音轨区间见 `covered_audio`。即使 `sampling_complete` 为真，视频也只抽取了部分帧，不能宣称逐帧看完。
- `media_id` 只在同一活动会话和预设中使用。默认从创建起 30 分钟有效，最多保留 128 份，容量不足时先回收最早的空闲项。跨轮获取附件必须用 ID，原始路径或 attachment:N 只引用本轮消息。用户和主动回合分别重新校验权限。关闭会话、重启服务、修改来源权限、目录或缓存限制会使相应 ID 失效。
- 附件和下载文件复制到系统临时目录下的私有目录。退出和过期时清理，插件启动时会回收超过 24 小时的插件孤儿目录。本地媒体库文件按原路径检查是否变化。没有持久化播放记录，也不写入记忆服务。

### 网络边界

- 入口白名单按域名精确匹配，默认包括 B 站、b23.tv、YouTube、youtu.be、SoundCloud、网易云音乐和 QQ 音乐的常用域名。保存过 `mediaHosts` 的旧配置不会自动追加新域名，使用网易云请补上 `music.163.com,y.music.163.com,163cn.tv`，使用 QQ 音乐请补上 `y.qq.com`。QQ 音乐的分享短链宿主（`c6.y.qq.com` 等）随 `y.qq.com` 一起放行，是精确匹配的唯一例外。其他 HTTP(S) 文件直链要添加源站和可能的重定向域名。普通用户回合只接受本轮消息实际包含的完整链接。自动获取有单独开关和域名限制。
- 平台链接使用 yt-dlp 提取公开元信息，媒体传输由插件控制。media_probe 对平台只解析元信息，对直链需要下载后探测。听歌优先取独立音轨，看视频优先使用带音轨的文件或在本地合并分离音视频。下载所选完整文件或轨道后再截取片段，选段时长不等于下载量。最多同时执行两个网络任务。
- 限默认端口、公网 IPv4、最多五次直链重定向。直链逐跳检查并绑定已核验的地址，HTTPS 不降级。平台提取通过回环 CONNECT 代理限制 HTTPS 目的域和地址，允许平台配套的 API 和 CDN 域名，也允许用户在 `mediaHosts` 中显式添加的额外域名。已通过平台域名校验的媒体轨道在下载阶段若返回 3xx 跳转至动态第三方边缘/PCDN 节点，允许继续访问公网 HTTPS CDN 目标（仍强制 HTTPS、默认端口、公网 IPv4 DNS pinning 与防内网/Fake-IP，入口链接、短链跳转、元数据代理、轨道起点及普通直链仍严格校验域名白名单）；备选镜像轨道回退时共享同一次调用的累计下载字节配额。仅下载直接可读的 HTTP(S) 轨道，不加载个人 yt-dlp 配置、插件或浏览器 Cookie。直播、合集、DRM、仅提供分片清单、需要登录或地区受限的内容可能不可用。不要分享含私人凭据的链接，工具参数会进入会话。
- 网易云只支持单曲链接（含 `163cn.tv` 分享短链），不登录、不读 Cookie。VIP 曲目通常只能取得试听片段，结果带 `preview_only`，时间轴从片段开头计。版权缺失的曲目会报无可播放链接。yt-dlp 的歌曲接口写死为 HTTP，元数据代理只把发往 `music.163.com/api/` 的 GET 改走 HTTPS。音轨仍按平台返回的地址下载，目前是 HTTP。
- QQ 音乐只支持单曲链接（含 App 分享短链、`ryqq_v2` 和经典 `/n/yqq/song/` 网页链接），不登录、不读 Cookie。需要登录或绿钻 VIP 的曲目没有试听片段，会直接报无匿名播放链接；版权或地区限制、无效的歌曲 ID 也报同样的提示。
- 若代理 DNS 返回 198.18.0.0/15 等保留地址，插件会拒绝访问。请为相关域名提供真实公网 DNS 解析。访问本地 Magpie 的配置与媒体下载权限相互独立。

## 0.2.2 兼容性说明

0.2.2 修复 [Issue #2 的复核项](https://github.com/lunaria-atelier/dsh-plugin-media-sense/issues/2#issuecomment-7860861081)。现有工具名、提供商、密钥和预算配置继续生效。

- DSH 0.2.2-rc.5 在用户消息写入会话前就筛选工具。插件收到 `agent/inbox/claimed` 时只记录本轮起点，使已授权的工具在第一步可见。即使关闭主动探测，普通用户仍能直接要求听音频或看视频。执行时重新检查已写入的消息，未写入的内容不能授权上传或提供附件。
- 空白会话切换预设后，工具可见性、实际调用和 `/media` 命令都按当前选择判断。优先读取 `presetForSession`，缺失时依次查询已挂载的预设和创建记录。配置排除列表后，无法识别预设或读取预设出错时拒绝访问。
- 标记为 `form: notice` 的消息不提供附件，也不会把自动回合变成用户分享。与用户消息混在同一轮时只取用户消息中的附件。
- **附件权限范围扩大**。若之前已开启本轮附件，升级后同一开关也适用于 QQ、Telegram 等已列出的 dsh-im 渠道。只在可信会话中开启。新安装仍默认关闭。

## 权限与兼容性

从 0.2.0 升级时，若在用无人值守听歌，需要重新明确授权。

- **设置 → 视听感知 → 主动唤醒权限**。定时、心跳及来源不明的轮次默认只允许本地探测。分别打开听音乐、听语音和环境声、看视频即可按需授权。远程分析总开关和预算仍然生效。自主读片是 video_read 的采样方式，与主动回合权限相互独立。
- **会话隔离**。默认禁用子代理。排除列表填写真实的预设 ID，用逗号或空格分隔，按完整 ID 匹配。列表非空时，缺少预设 ID 的会话也会被拒绝。禁用范围包括四个工具和 /media 命令。普通分叉会话不会仅因存在 parentSession 就被认作子代理。
- 关闭远程分析时卸载三个付费工具。DSH 0.2.2-rc.5 按步骤进行 when 筛选，0.3.0-rc.4 按 Agent 作用域屏蔽被排除的预设与子代理。0.3 中单次主动唤醒仍可能看见远程工具的声明，调用时会先检查权限，拒绝后不探测文件、不访问上游。更改本插件配置会取消在途工作，不清空既有缓存。已发出的请求仍可能产生费用。
- 0.2 宿主优先使用 eventAt 按当前轮次读取，0.3 使用 readEvents。dsh-im 清单优先按当前工作目录解析，服务不可用时回退到会话头目录。附件开关保持独立，远程调用默认不授权。没有覆盖把定时任务伪装成普通 user 输入的上游插件。
- 同轮同会话、同素材、同参数和同路由的并发分析共享一次任务和额度，跟随者返回 coalesced=true，usage 仅计算其新增请求。失败后可在剩余预算内重试。不同会话不共享。视频读片任务仍可能产生多轮 HTTP 请求。
- 探测时长支持容器到音视频流的回退；平均帧率未知时尝试 r_frame_rate。帧率仍未知时仅禁用自主读片。无法确定有效时长的媒体仍会明确报错。PTC 数值和字符约束在执行期校验。

| 选项 | 默认值 |
| --- | --- |
| skipSubagents / excludePresets | true / 空字符串 |
| proactiveProbe | true |
| proactiveMusic / proactiveAudio / proactiveVideo | false / false / false |

## 安装或升级

使用 Node ≥ 24.9、DSH Web 和 FFmpeg（含 ffprobe）。以下命令以 web profile 为例。可安装本地包或从组织仓库安装，二选一。

```sh
# macOS 如未安装 FFmpeg
brew install ffmpeg
dsh plugin --profile web add "$HOME/Downloads/dsh-plugin-media-sense-0.3.6.tgz"
# 或
dsh plugin --profile web add github:lunaria-atelier/dsh-plugin-media-sense
```

升级前备份 profile 的 cordis.patch.yml。重启原 DSH 服务，打开 **设置 → 视听感知**，也可从插件详情进入。没有入口时检查 `dsh web --dump-config`、重启服务、刷新浏览器。若通过 launchd 启动，确认服务 PATH 包含 ffmpeg、ffprobe 所在目录，如 /opt/homebrew/bin。环境变量也必须由服务进程继承，仅在 SSH 终端 export 不能更改运行中的服务。

## 选一条连接

在 **设置 → 视听感知** 中选择提供商并填写模型 ID。在 DSH 0.2.2-rc.5 及以上宿主中，API 密钥可直接通过设置页写入 DSH 原生凭据服务（`$DSH_HOME/.credentials.yaml`），**保存后下一次独立调用即生效，无需重启**。密钥采用只写方式，不会写入插件配置、发送给主模型或回显在日志与报错中。切换提供商时会清空页面上的模型覆盖项及未保存的密钥草稿。

凭据按引用名解析，优先级为：**凭据库托管值（`file`） > 启动环境（`env`） > 项目 `.env`（`project-env`） > 用户 `.env`（`user-env`）**。移除托管值后会回退到环境层；托管值无效时返回 HTTP 401/403 并注明凭据来源，不会静默切换到另一把密钥。未挂载凭据服务的宿主继续读取进程环境变量。

| 提供商 | 凭据引用名（环境变量名） | 默认模型及端点 |
| --- | --- | --- |
| OpenRouter | `MEDIA_SENSE_OPENROUTER_KEY` | `openai/gpt-6.3-astra`，https://openrouter.ai/api/v1/responses |
| Magpie | `MEDIA_SENSE_MAGPIE_KEY`（另需环境 `MEDIA_SENSE_MAGPIE_ENDPOINT`） | 填网关实际暴露的模型或分组 ID，环境变量为完整 Responses URL |
| OpenAI | `MEDIA_SENSE_OPENAI_KEY` | `gpt-6.3-astra`，https://api.openai.com/v1/responses |
| 沿用 0.1 | `MEDIA_SENSE_API_KEY`（可选环境 `MEDIA_SENSE_ENDPOINT`、`MEDIA_SENSE_MODEL`） | 沿用旧配置，未指定时为 OpenAI 官方端点和模型 |

未指定 provider 时，若启动环境有旧版 `MEDIA_SENSE_API_KEY`，将选择 `legacy`，否则默认 `openrouter`。**将旧版密钥迁入凭据库并删除启动环境变量前，请先在设置页显式保存 `provider: legacy`。** `MEDIA_SENSE_MAGPIE_ENDPOINT`、`MEDIA_SENSE_ALLOW_LAN_HTTP`、`MEDIA_SENSE_ENDPOINT`、`MEDIA_SENSE_MODEL` 等非密钥配置仍从宿主进程环境读取，修改后需重启；凭据服务的环境层也是启动快照，只有托管值支持无重启轮换。解析粒度为单次工具调用（同一调用内的 `complete` 分段与 `adaptive` 多轮回传沿用同一把密钥）。每类媒体优先用自己的模型 ID，留空再用默认模型。只发给选定端点，不做自动重试、换站或订阅渠道判断。网关内部的分组、账号轮转和后备路由由网关控制。如只打算使用 OpenRouter，在 Magpie 中给媒体单建只含 OpenRouter 的路由并检查后备配置。

### 换用其他模型

插件只说 Responses 协议，换模型通常只改配置：`musicModel` 等填端点实际提供的模型 ID。OpenRouter 可直接填第三方模型 ID。[MiMo 官方 API 提供 Responses 端点](https://mimo.mi.com/docs/en-US/api/chat/responses-post)，可借用 magpie 提供商直连：`MEDIA_SENSE_MAGPIE_ENDPOINT=https://api.xiaomimimo.com/v1/responses`，`MEDIA_SENSE_MAGPIE_KEY` 填 MiMo 密钥。账本里这类调用记为 magpie。以上依据各家文档，尚未用真实密钥验证。

换模型后请同时调整 `inputRate`、`outputRate`（估价和预算拦截共用这组费率）。`maxOutput` 包含推理 tokens，默认开启思考的模型容易用满，出现截断报错时调高或缩短选段。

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
| `/media credentials` | 当前提供商凭据引用名、配置状态、来源（`file`/`env`/`project-env`/`user-env`/`none`）和可写状态，不输出密钥或预览 |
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

- 本地文件用媒体目录相对路径，不接受绝对路径或越界软链接。网络链接走独立入口。请只开放受信任的目录，避免处理时替换文件。允许远程分析后，具备工具权限的会话可发送该目录的片段，无逐次确认。
- 启用“读取本轮 DSH 与 dsh-im 附件”后，按出现顺序用 `attachment:1`、`attachment:2` 引用当前轮次用户文件，无需 mediaRoot。DSH file 引用经宿主附件流读取，读取后由会话缓存管理副本。单附件最多 128 MiB。
- 按 @xmanrui/dsh-im 5.14.1 的 `rpcId` 前缀识别 `discord-`、`qq-`、`telegram-`、`weixin-`、`feishu-`、`slack-`、`matrix-`、`dingtalk-`、`wecom-`、`wecomapp-`、`whatsapp-`、`imessage-`、`email-`。桥接端须在消息末尾提供 `<dsh_im_files>` 清单并保留本地文件。能识别前缀不代表该渠道会暂存所有格式。
- IM 清单来自消息文本，仅用于定位文件，无法验证发送者身份。插件只读取当前工作区 `.dsh-im/inbound/` 下符合暂存命名规则的路径，拒绝软链接，不扫描目录、不下载链接。桥接端只发链接、会话没有本地 cwd 或文件已清理时，请重新发送文件和问题。宿主和 IM 的原件保留策略独立。
- start、seconds 均为秒。显式越界报错。音频统一为 24 kHz 单声道 WAV，不能用于立体声像或精确混音判断。帧时间为采样目标。coverage 记录原片采样点、请求的音轨范围和拒绝次数。图音不同长时实际音轨可能更短。
- video_watch 传 `"adaptive":true` 可使用 video_read。模型只能在虚拟选段内请求音轨、元数据和裁切画面。每次最多 4 次 HTTP 请求、每轮最多 8 个调用、最高 8 FPS，重读累计计入帧数及音频时长。无状态回放会重复产生输入成本。普通模式不依赖 storyboard，也未进行镜头检测。

## 预算与隐私

默认每日 $0.50、用户分享每次 $0.20、自主每次 $0.05，任一为 0 即阻止相应新请求。按 UTC+8 午夜换日。当前轮次有 `source.kind=user` 且 `source.form` 非 `notice` 的消息按 shared 计，其他按 auto 计。若主动插件完全模拟普通用户输入，仍会归为 shared。测试单列 test，使用分享单次上限。均为软预算，真正的消费硬限额请在上游设置。

每份媒体另有累计软预算 mediaUSD，按当前 ID 汇总预留与结算，失效后重建 ID 会重新计算。ID 或链接变化不会清空每日账本。下载流量不计入模型预算。每次模型 HTTP 请求前用 SQLite 事务预留估算输入及最大输出，超额即停。收到 usage.cost 时按上游美元金额记账，否则按 usage 的输入、输出 token 估算。字段缺失或传输失败保留预留额，标为待确认，无自动对账。默认估价每百万输入 $8、输出 $40，按模型自行调整，共用一组费率。估价未精确建模缓存和多模态倍率，实际费用可能超过估算。账本位于 `$DSH_HOME/media-sense/usage.sqlite`，未设置 DSH_HOME 时使用 ~/.dsh/media-sense，可设 MEDIA_SENSE_STATE_DIR 覆盖。相同目录的 profile 共享预算。保存时间、来源类别、提供商、请求模型、金额及依据，不记录密钥和素材。

| 配置 | 默认 |
| --- | --- |
| allowNetwork / proactiveNetwork | false / false |
| maxDownloadMiB / maxCacheMiB / maxCacheMinutes | 128 / 512 / 30 |
| mediaUSD | 0.20 |
| dailyUSD / sharedUSD / autoUSD | 0.50 / 0.20 / 0.05 |
| inputRate / outputRate | 8 / 40 |
| maxAudioSeconds / maxVideoSeconds | 300 / 30 秒 |
| maxFrames / maxCallsPerTurn | 6 帧 / 2 次分析 |
| maxOutput | 每请求 768 tokens（含推理） |

自主调用未指定长度时最多 60 秒音频或 15 秒视频，自主视频至多 2 帧。指定长度仍受配置及美元预算约束。每个媒体 ID 最多缓存 16 条分析，随 ID 失效，缓存命中不发请求。插件不附带对话历史、人设或长期记忆，focus 可能含敏感信息，工具参数和结果可能进入会话。store:false 不保证上游零留存。

## 开发与验证

```sh
npm ci
npm test
npm pack
```

可额外执行 `node test/host-check.mjs <宿主依赖目录>`，目录需能解析对应版本的 @deepseek-ai/dsh-tools 和 @deepseek-ai/dsh-session。用实际宿主校验器检查四个工具的输入和输出，旧版本使用原生 Session，新版仅导出接口时使用异步事件样本。

用实际宿主运行 Agent 回归测试时，将两个版本的 DSH 分别安装到独立的 npm 目录。下例在仓库根目录执行。

```sh
npm install --prefix ../dsh02 @deepseek-ai/dsh@0.2.2-rc.5
npm install --prefix ../dsh03 @deepseek-ai/dsh@0.3.0-rc.4
node test/agent-loop.mjs ../dsh02
node test/agent-loop.mjs ../dsh02 --no-proactive-probe
node test/agent-loop.mjs ../dsh03
```

测试启动临时 Web profile，使用本地模型适配器、合成音频和回环 Responses 服务。检查真实首步请求头、同轮工具稳定性、用户与主动回合、模拟 Discord / QQ 清单、预设切换及命令权限。退出后清理临时目录。

Linux / Node 24 / DSH 0.2.2-rc.5 与 0.3.0-rc.4 下验证过安装、本地探测、Web 设置保存及远程开关动态注册。测试使用真实 FFmpeg、模拟 Responses 和附件样本，不需要付费凭据。0.3.4 的 51 项测试覆盖模拟传输、提取器样本、b23.tv 200/302 跳转、参数清洗、Fake-IP、阶段化网络错误、显式 CDN 放行和插件临时目录回收，尚未完成真实平台链接与 macOS 的端到端验证。卸载用 `dsh plugin --profile web remove dsh-plugin-media-sense`，再移除相应 profile 覆盖项。
