# 公开歌单分享链接入口与边界（2026-12-14）

> 历史记录。当前双 Chrome 版的使用说明见 [README](../README.md)。

> 后续更新（2026-12-22）：本文记录的是原生客户端阶段。当前双 Chrome 版的公开歌单链接仍复用同一套官方链接解析与完整曲目校验；歌单详情已支持点击任意曲目用整张歌单替换播放队列并从该曲播放、每首歌可添加到下一首，旧的单独“播放整张”按钮已移除。当前使用与边界见 [README](../README.md) 和 [DESIGN](DESIGN.md)。

## 目标和交互

- 网页、安卓 WebView 共用 `public/index.html` / `app.js` / `share-link.js`；安卓只是 WebView 壳，不复制一套页面，也不需要重新打包。
- 入口复用现有搜索框：粘贴两家官方公开分享链接后按搜索/回车，不再新增说明段落或第二个输入页。
- 链接只在浏览器里解析成 `{platform, id}`，服务端只接收服务和数字编号，再请求固定的官方公开详情地址；**不会把用户输入当成 URL 去请求**。
- 成功打开后仍复用现有详情视图，显示完整曲目；整单播放按钮继续按平台能力禁用，不把“能看”当成“能播”。

## 允许的公开格式

只接受 HTTPS、无账号密码/端口/歧义的官方页面：

- 网易云：`music.163.com/playlist?id=`、`music.163.com/#/playlist?id=`、`music.163.com/m/playlist?id=`、`y.music.163.com/m/playlist?id=`。
- QQ：`y.qq.com/n/ryqq/playlist/<id>`、`y.qq.com/n/ryqq_v2/playlist/<id>`、`y.qq.com/n/yqq/playlist/<id>`、`i.y.qq.com/n2/m/share/details/taoge.html?id=`、`y.qq.com/n/m/detail/taoge(/index.html)?id=`。

短链、任意域名、HTTP、用户名密码、端口、未知路径、重复/不一致编号、带冲突 fragment 全部拒绝；解析失败时只提示“只支持官方歌单链接”，不请求网络。

## 完整曲目的证据

2026-12-14 19:15 用公开样本实际调用 `server/playlist.js`：

- 网易云 `8303896102`：HTTP 公开详情 `trackCount=80`、`trackIds=80`；按每批 100 个 `ids` 调公开 `song/detail`，解析出 **80/80 首**；首曲 `All My Tomorrows`，末曲 `The rarest of gems`。
- QQ `7091034030`：公开 `uniform_get_Dissinfo` 返回 `songnum=88`、`songlist` 88 首；首曲 `雾雨一夜`，末曲 `Starset`。

边界：两家公开分享页只渲染 10 行/10 个 JSON-LD 条目；**页面前十首不算完整**。本实现只从公开详情/歌曲接口补齐，且要求 `trackCount == trackIds.length == songs.length`（QQ 为 `songnum == songlist.length`），缺一个就报“曲目不完整”，不返回部分列表冒充成功。

## 隐私和拒绝

- 网易云：`playlist.privacy` 必须是数字 `0`；缺失、`null`、非 0、详情 code 非 200 或无 `playlist` 都拒绝（403/404）。
- QQ：`dirinfo.dir_show` 必须是数字 `1`；`0`/`2`/缺失都拒绝（403）；不打开标记 2 的条目。
- 缺 `trackIds`、`trackIds` 数量与 `trackCount` 不一致、歌曲详情缺项、QQ `songlist` 数量与 `songnum` 不一致、编号不一致都拒绝（502）。
- 没有 fallback：隐私拒绝只调用一个详情入口，不换用户 ID、不换另一个接口、不向用户输入地址发请求。

## 按用户编号自动列公开自建歌单：暂不上线

独立评估结论：**本轮不接入**。

- 网易云公开样本 `485543957` 的 `/api/user/playlist` 返回 260 条（259 条 `specialType:0` 自建 + 1 条 `specialType:5` 喜欢），样本里 `privacy` 全 0；但这是非官方开放平台文档的公开 HTTP 响应，不能证明任意用户逐条可见；收藏列表没有返回，不能把 260 条当“创建+收藏全量”。
- QQ 样本 `3509852917` 的 `GetPlaylistByUin` 返回 23 条（含 `dirId=201` 喜欢）；同一编号的 `fcg_user_created_diss` 返回 `code 4000 privacy`，收藏接口也返回 `4000 privacy`。如果为了“自动列”改用能返回的入口，就是把隐私拒绝换成替代查询，违反要求。
- 因此没有 UID 输入、没有自动列表、没有 `mine` 按钮行为变化；`mine` 仍提示“账号歌单不可用”。只有后续拿到官方明确、逐条可见且不依赖替代查询的公开来源，才重新评估。

## 测试

`tests/public-playlists.test.js`（9 个测试）覆盖：

- 9 种官方链接格式；17 种非法/歧义链接；
- 网易云/QQ 完整曲目排序与数量；
- 两平台隐私/隐藏拒绝且只调用一次；
- 缺 `trackIds`、缺曲目、编号不一致、缺 metadata 的拒绝；
- 非法编号不发网络请求。

命令：

```bash
node --test tests/public-playlists.test.js
npm test
```

## 仍未完成

整单交给 Windows 客户端播放、收藏/私密歌单、真实队列、账号同步、拖动进度/模式、Mac 真机、真实安卓手机和手机局域网仍按原状态未完成；本入口只解决“从官方公开分享链接看完整曲目”。
