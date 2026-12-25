# Changelog

本文件记录 dsh-plugin-media-sense 的版本变更。

## 0.3.7 · 原生凭据服务与无重启轮换

- 接入 DSH 原生 `ctx.credentials` 服务，继续沿用 `MEDIA_SENSE_OPENROUTER_KEY`、`MEDIA_SENSE_MAGPIE_KEY`、`MEDIA_SENSE_OPENAI_KEY` 和 `MEDIA_SENSE_API_KEY` 四个引用名，保留插件端点校验、按工具选模和 Responses 媒体链路。
- 每次独立调用按需解析凭据（在调用计次与账本预占之前），托管值支持无重启轮换；移除托管值后自动回退到环境层，未挂载凭据服务时继续读取进程环境。
- **设置 → 视听感知** 页面接入 `remote.credentials`，提供只写密钥保存、移除托管值及状态/来源展示；不可用时退回原有环境变量提示。切换提供商时会丢弃未保存的密钥草稿。
- 新增 `/media credentials` 子命令，仅输出引用名、`configured`、`source` 与 `writable`，不输出脱敏预览或密钥。
- Responses 返回 HTTP 401/403 时在报错中注明非敏感凭据来源（如 `file`、`env`），不做自动重试或换钥。
- 迁移提示：旧版未显式保存 `provider` 时依赖启动环境中的 `MEDIA_SENSE_API_KEY` 推断 `legacy`；移除该启动环境变量前请先显式保存 `provider: legacy`。端点、模型和内网 HTTP 授权等非密钥环境变量仍需重启宿主。

## 0.3.6 · QQ 音乐接入

- 新增 `qqmusic` 平台组：入口 `y.qq.com`，元数据与音轨域名 `y.qq.com`、`qqmusic.qq.com`。App 分享短链（`c.y.qq.com`、`c6.y.qq.com` 这类 `c` 加至多一位数字的宿主）随 `y.qq.com` 一起放行，不需要逐个添加。
- `ryqq_v2` 网页链接和经典 `/n/yqq/song/<mid>.html` 链接归一化为 yt-dlp 可识别的 `ryqq` 地址，并丢弃跟踪参数。只支持单曲。
- 手机 App 分享短链先跳到 `i.y.qq.com/v8/playsong.html`，直接从中读取 `songmid`，不再继续跟随后续跳转。
- 取不到匿名播放链接时单独报错，不再归为解析失败。VIP 曲目未登录时没有试听片段；不存在的歌曲 ID 也会得到同样的提示。
- 保存过 `mediaHosts` 的用户需手动追加 `y.qq.com`。

## 0.3.5 · 网易云音乐接入与模型切换说明

- 新增 `netease` 平台组：入口 `music.163.com`、`y.music.163.com`、`163cn.tv`，音轨 CDN `*.music.126.net`。支持 `/#/song?id=` 网页链接和 App 分享短链，只保留歌曲 ID，去掉分享者参数。只支持单曲。
- VIP 试听曲目返回 `preview_only`、`full_duration_seconds` 和说明，时长按试听片段计。版权缺失和歌曲不存在单独报错，不再归为解析失败。
- yt-dlp 的网易云歌曲接口固定使用 HTTP。元数据代理仅对 `http://music.163.com/api/` 的 GET 请求改走 HTTPS 转发，其他明文请求仍拒绝。
- Responses 返回 `incomplete` 时说明原因。输出达到 `maxOutput` 上限会提示调高或缩短选段。
- 保存过 `mediaHosts` 的用户需手动追加网易云的三个入口域名。

## 0.3.4 · 插件缓存文件治理

- dsh-im 在 `.dsh-im/inbound/` 中保留的原始附件由 dsh-im 自己管理。插件只读这些文件，不删除、不移动，也不把它们纳入自己的缓存清理范围。
- 通过宿主附件流读取的内容、网络下载中间文件和会话媒体缓存都放在系统临时目录下，目录名分别以 `media-sense-` 和 `media-sense-cache-` 开头。正常完成、会话失效和容量淘汰会清理当前进程创建的目录，缓存目录在正常进程退出时也会同步清理。
- 插件启动时只回收这两个前缀下、超过 24 小时未更新的目录，用于处理崩溃或强制终止留下的孤儿目录。新进程不会扫描 `mediaRoot`、`.dsh-im/inbound/` 或其他临时文件。

## 0.3.3 · 平台媒体跳转兼容

- 平台媒体轨道的 302 现在显示为“下载跳转”阶段，和 b23.tv 短链跳转分开，定位更准确。
- `mediaHosts` 中用户明确添加的额外域名可以作为平台媒体的跳转目标和轨道地址。默认白名单中的其他平台域名不会因此互相放行，所有目标仍逐跳执行域名、公网 IPv4、端口和 HTTPS 校验。
- 已通过平台域名校验的媒体轨道，在下载阶段可安全跟随动态第三方边缘或 PCDN 的 HTTPS 跳转。目标仍强制使用 HTTPS、默认端口、公网 IPv4 DNS pinning，并拒绝内网和 Fake-IP。入口链接、短链跳转、元数据代理、轨道起点及普通直链仍严格校验域名白名单。
- 备选镜像轨道会在失败后自动回退，并共享同一次调用的累计下载字节配额。
- 新增 PCDN 跳转回归，确认未显式放行的 `txl5.nexitech.cn` 仍会被拒绝，显式配置后可以继续下载。

## 0.3.2 · B 站短链与网络诊断

- 兼容 b23.tv 短链的 200 落地页与常见 3xx 跳转。每一跳继续校验允许的域名、公网 IPv4 和 HTTPS，不放宽 SSRF 防护。
- B 站分享链接在完成本轮原始链接授权后自动移除 buvid、mid、share_session_id、vd_source 等设备标识和分享会话参数，保留 BV 号、分 P、时间定位及未识别的业务参数。已签名的 CDN 轨道 URL 不会被重写。
- 网络失败会标注入口校验、DNS 解析、短链跳转、元数据获取或媒体下载阶段，并显示安全的目标域名和经过清洗的原因。
- 识别 198.18.0.0/15 Fake-IP 结果时，会提示 Stash、Clash 用户改用真实 DNS 或加入 Fake-IP 排除列表。
- 新增 4 项离线网络回归，覆盖分享参数清洗、Fake-IP、阶段化错误和 b23.tv 200 落地页。

## 0.3.1 · 平台元数据与 VBR 尾部修正

- 平台链接的 `media_probe` 现在沿用轨道选择器的音视频判定。yt-dlp 省略纯音频格式的 `vcodec` 时，不会再误报存在视频画面。
- `resume` / `complete` 遇到容器头时长比实际可解码 PCM 多出的不足 100 ms 尾部时，会将其视为不可单独请求的尾部并正确结束，不会反复续听同一小段。
- 新增对应的 yt-dlp 元数据和 VBR MP3 回归测试，原有 0.3.0 行为保持不变。

