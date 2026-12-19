# 此刻 · This Moment

[English](README.md) · [在手机上使用](#在手机上使用) · [本地运行](#本地运行) · [反馈与共创](CONTRIBUTING.md#中文)

**还没打勾，也有进展。** 此刻是一款可以自己部署的时间管理工具。给项目设定每天的时间预算，做事时按任务计时，回顾时就能看见每个项目分到了多少时间。

比如，今天想写作一小时。列提纲用了 15 分钟，写开头用了 30 分钟。文章还没写完，你已经为写作留出了 **45 分钟，达到今日目标的 75%**。

<p align="center">
  <a href="docs/today-zh.png"><img src="docs/today-zh.png" width="31%" alt="今日，写作已投入 45 分钟，写开头还没打勾"></a>
  <a href="docs/hours-zh.png"><img src="docs/hours-zh.png" width="31%" alt="每日时段，可以标记短任务、长任务和休息时间"></a>
  <a href="docs/review-zh.png"><img src="docs/review-zh.png" width="31%" alt="日回顾，写作完成预算的 75%，运动完成 100%"></a>
</p>

*今日 · 每日时段 · 回顾。截图使用虚构任务和自定义时段，新账号从空白开始。*

## 从一件事开始

- **设预算。** 在「今日 → 新任务」里创建项目。同一项目下的任务共用一份每日预算。
- **排时间。** 用清单，或把一件事安排到多个小时。全天 24 小时默认自由安排。在「按时段 → 编辑时段 → 时段设置」中标记短任务、长任务和休息时间，保存后每天沿用。
- **记投入。** 休息时停表，做完再打勾。按日或按周查看时间去向，忘记计时也能补录或修正。

## 在手机上使用

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/helen-bird/this-moment)

每份部署供一个人使用。用 GitHub 和 Cloudflare 账号部署。应用名默认是 `this-moment`，也可以自己取名。设置并保管好 `THIS_MOMENT_ACCESS_CODE` 访问码，再用手机打开部署后生成的网址。iPhone 可在 Safari 中点「分享 → 添加到主屏幕」。

任务和计时数据保存在你自己的 Cloudflare 账号下。默认不开启 AI。启用后可能发送部分记录并产生费用。[查看部署步骤、数据范围和容量限制](docs/hosting.md#中文)

## 本地运行

安装 Node.js 24 和 npm，在源码目录运行

```sh
npm ci
npm run setup
npm run dev
```

打开终端显示的网址，用本机 `.dev.vars` 中的访问码登录。请勿分享或提交该文件。

[报告问题或提出用法](CONTRIBUTING.md#中文) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
