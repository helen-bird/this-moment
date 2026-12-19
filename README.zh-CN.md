# 此刻 · This Moment

**[打开此刻 ↗](https://this-moment-1fc.pages.dev/)** · [English](README.md) · [手机使用](#在手机上使用) · [私有部署](#私有部署) · [反馈与共创](CONTRIBUTING.md#中文)

无需登录或部署。记录只保存在当前浏览器或主屏幕应用里。换设备或清理网站数据前，请先到「设置」导出备份。

**还没打勾，也有进展。** 此刻是一款可以直接在本机使用、也可以自己部署的时间管理工具。给项目设定每天的时间预算，做事时按任务计时，回顾时就能看见每个项目分到了多少时间。

比如，今天想写作一小时。列提纲用了 15 分钟，写开头用了 30 分钟。文章还没写完，你已经为写作留出了 **45 分钟，达到今日目标的 75%**。

**电脑离线单文件版**　打开 [This-Moment.html](download/This-Moment.html)，点右上角的下载图标，保存后在 Chrome 中打开。无需账号或安装开发工具，第一次打开就能断网用。记录保存在浏览器里，复制网页文件不会带走记录。

<p align="center">
  <a href="docs/today-zh.png"><img src="docs/today-zh.png" width="31%" alt="今日，写作已投入 45 分钟，写开头还没打勾"></a>
  <a href="docs/hours-zh.png"><img src="docs/hours-zh.png" width="31%" alt="每日时段，可以标记短任务、长任务和休息时间"></a>
  <a href="docs/review-zh.png"><img src="docs/review-zh.png" width="31%" alt="日回顾，写作完成预算的 75%，运动完成 100%"></a>
</p>

*今日 · 每日时段 · 回顾。截图使用虚构任务和自定义时段，首次打开时没有预置记录。*

## 从一件事开始

- **设预算。** 在「今日」新建第一项任务，选择或创建项目。同一项目下的任务共用一份每日预算。
- **排时间。** 用清单，或把一件事安排到多个小时。全天 24 小时默认自由安排。在「按时段 → 编辑时段 → 时段设置」中标记短任务、长任务和休息时间，保存后每天沿用。
- **记投入。** 休息时停表，做完再打勾。按日或按周查看时间去向，忘记计时也能补录或修正。

## 在手机上使用

首次使用时，请联网[打开此刻](https://this-moment-1fc.pages.dev/)。iPhone 建议在 Safari 点「分享 → 添加到主屏幕」，再从图标开始记录。等设置页显示「可离线使用」，断网也能安排任务、计时和查看日周回顾。

浏览器与主屏幕应用的记录可能分开保存。需要迁移时，先在原来的入口点「设置 → 导出备份」，再到新入口导入。选择「从备份恢复」可预览记录数量，确认后替换当前记录。恢复后如需撤回，在「设置 → 找回上次恢复前的记录」可找回前一版，直到下次恢复。电脑单文件版和本机网页可互相导入备份。本机版没有跨设备同步、后台提醒和 AI 服务。

[开发预览](#本地运行) · [托管静态网页](docs/hosting.md#本机版网页)

## 私有部署

**私有部署版** · 用个人访问码在多台设备上查看同一份记录，可开启提醒。使用时需要联网。

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/helen-bird/this-moment)

每份部署供一个人使用。用 GitHub 和 Cloudflare 账号部署。应用名默认是 `this-moment`，也可以自己取名。设置并保管好 `THIS_MOMENT_ACCESS_CODE` 访问码，再用手机打开部署后生成的网址。iPhone 可在 Safari 中点「分享 → 添加到主屏幕」。

任务和计时数据保存在你自己的 Cloudflare 账号下。默认不开启 AI。启用后可能发送部分记录并产生费用。[查看部署步骤、数据范围和容量限制](docs/hosting.md#中文)

## 本地运行

开发者可安装 Node.js 24 和 npm，在源码目录运行以下命令，预览本机网页。

```sh
npm ci
npm run dev:local
```

打开终端显示的网址即可。要测试私有部署版，安装依赖后改用以下命令。

```sh
npm run setup
npm run dev
```

打开终端显示的网址，用本机 `.dev.vars` 中的访问码登录。请勿分享或提交该文件。

[报告问题或提出用法](CONTRIBUTING.md#中文) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
