# Hosting This Moment

[中文](#中文) · [Back to the app guide](../README.md)

## First deployment

Use the [deploy button in the README](../README.md#use-on-your-phone) or deploy the repository yourself. This app needs Workers, static assets and a SQLite-backed Durable Object. The [Wrangler configuration](../wrangler.jsonc) includes the initial migration. Check your account’s [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) before deploying.

**Your URL.** The suggested Worker name is `this-moment`. With Cloudflare’s [default routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), your URL follows the pattern `https://this-moment.<account-subdomain>.workers.dev`. Cloudflare fills in the account subdomain. You can change the Worker name during [first-time setup](https://developers.cloudflare.com/workers/platform/deploy-buttons/). If you already have a Worker with that name in your account, choose a different name. Keep the existing name when updating a deployment.

Save 32 random letters and numbers in a password manager. Set that value as the Worker secret `THIS_MOMENT_ACCESS_CODE`. If setup skips the prompt, [add the secret](https://developers.cloudflare.com/workers/configuration/secrets/) after deployment. On iPhone, [add the site to the Home Screen](https://support.apple.com/guide/iphone/iphea86e5236/ios) and launch from the icon before turning on notifications.

To try the app locally, follow [Run locally](../README.md#run-locally). Setup preserves an existing `.dev.vars`. Wrangler keeps local data in `.wrangler/`. Your local journal and the deployed journal are separate.

For the manual path, install Node 24, run `npm ci` and `npx wrangler login`. Check the account with `npx wrangler whoami`. Choose an unused Worker name in `wrangler.jsonc` before the first deployment. Run `npm run deploy`. The shell can load, but the journal refuses access until you run `npx wrangler secret put THIS_MOMENT_ACCESS_CODE` and enter a private random value at the prompt. [Manage secrets](https://developers.cloudflare.com/workers/configuration/secrets/) separately from source code.

Open the HTTPS site, sign in, check language and timezone, create a test project, start and stop a timer, refresh and confirm your entry in Review. Test reminders on the device where you need them.

## Data and access

- One installation has **one journal**. Do not invite other people to sign in to it. Others should deploy their own copy. Application assets are public. The journal API needs a signed cookie. Records are stored server-side. This app requires a connection and offers no end-to-end encryption.
- Use 24–128 characters with no leading or trailing whitespace. Random letters and numbers are simplest. After ten failed attempts from one address in a ten-minute window, wait for that window to expire. If you lose the code, replace the Worker secret. This invalidates prior sessions while keeping journal data. A session lasts up to 30 days. Code rotation alone does not revoke existing push subscriptions.
- Optional notifications use the device’s push service. The journal generates its own signing keys. Reminders can display task names on a lock screen. Sign out on devices you retire and revoke their notification permissions. Delivery depends on the browser, network and device.
- **No AI key by default.** The charts work without one. Adding `DEEPSEEK_API_KEY` as a Worker secret enables automatic analysis for eligible scheduled reviews. Task and project names, tracked times, goals, notes, comments and previous feedback may go to DeepSeek. API charges can apply. Remove that secret to stop future requests. No deletion of already sent data is implied. The review page focuses on time charts. Scheduled results can also appear in saved data.

## Backups and updates

Export records in Settings before upgrading. Keep the JSON private. It can contain notes, comments, attachment references and day plans. It does not include the contents of attached files. The export excludes session credentials and push keys. There is **no one-click restore** or automatic transfer of local data to Cloudflare. If an old journal looks empty, verify the URL, account, Worker name and storage binding before writing anything.

Test updates locally. Keep the same deployed Worker, `JOURNAL` binding, `TimeJournal` class, migration history and object name. If you connected Git builds, check which branch deploys automatically before pushing. Recheck totals after a release.

This is personal software with finite history. The journal currently retains the latest 90 settled scheduled reviews. At 10,000 entries in the request deduplication log most new writes are blocked. An active timer can still be stopped and records exported. Export does not reset this limit. There is no automatic pruning of that log.

## 中文

[返回使用说明](../README.zh-CN.md)

**部署。** 可直接使用说明中的按钮。此应用需要 Workers、静态资源和支持 SQLite 的 Durable Object。[配置文件](../wrangler.jsonc)已含首次初始化设置。部署前查看 [Workers](https://developers.cloudflare.com/workers/platform/pricing/) 和 [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) 的用量计费。

**访问网址。** 默认应用名是 `this-moment`。按 Cloudflare 的[默认网址规则](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)，部署后的网址格式为 `https://this-moment.<账号子域名>.workers.dev`。账号子域名由 Cloudflare 自动填入。首次部署时，可以在[部署向导](https://developers.cloudflare.com/workers/platform/deploy-buttons/)里换一个应用名。如果同一账号下已存在同名应用，请另取一个名字。更新已有应用时，请沿用原名。

用密码管理器生成并保存 32 位随机字母和数字，以密钥形式填入 `THIS_MOMENT_ACCESS_CODE`。如果没有出现输入框，部署后到[密钥设置](https://developers.cloudflare.com/workers/configuration/secrets/)添加。iPhone 请先[添加到主屏幕](https://support.apple.com/guide/iphone/iphea86e5236/ios)，从图标启动后再开启通知。

按[本地运行](../README.zh-CN.md#本地运行)的步骤也能先在电脑上体验。初始化会保留已有的 `.dev.vars`。本机数据保存在 `.wrangler/`，与云端部署的数据相互独立。

手动部署时，安装 Node 24，运行 `npm ci` 和 `npx wrangler login`，用 `npx wrangler whoami` 核对账号。首次部署前在 `wrangler.jsonc` 里选一个未使用的应用名称。运行 `npm run deploy`，再运行 `npx wrangler secret put THIS_MOMENT_ACCESS_CODE`，在提示里输入随机访问码。[密钥和代码分开保存](https://developers.cloudflare.com/workers/configuration/secrets/)。未配置访问码时能打开登录页，无法访问记录。

打开 HTTPS 站点，登录并确认语言、时区。建个测试项目，开始再结束一次计时，刷新页面，去回顾核对。需要通知的话，在要用的设备上实际试一次。

**隐私。** 每份部署只有一份记录。请让别人自己部署。界面资源公开，读取个人记录需要登录。数据保存在服务端，需要联网，未提供端到端加密。访问码需为 24 至 128 位，首尾不能有空白。建议使用随机字母和数字。同一地址在 10 分钟内连续失败 10 次，要等这个窗口结束再试。忘记访问码时，在 Cloudflare 更换密钥即可保留记录并让旧登录失效。登录最长维持 30 天。

**通知。** 应用会自行生成推送密钥。开启后会使用设备的推送服务，任务名可能显示在锁屏上。更换访问码不会自动撤销推送订阅。停用设备前请退出登录并关闭通知权限。实际送达受系统、浏览器和网络影响。

**可选的 AI 分析。** 默认不配置密钥也能看统计图表。加入 `DEEPSEEK_API_KEY` 密钥后，符合条件的定时复盘会自动调用 DeepSeek，可能发送任务名、项目名、时间分配、预算、备注、评论和过往反馈，并产生 API 费用。移除密钥会停止后续调用，不会删除已发送的数据。回顾页以时间图表为主，定时生成结果也可能出现在保存的数据里。

**升级。** 先在设置里导出全部记录，私下保管。JSON 可能包含备注、评论、附件信息和时段计划，不含附件原文件、登录凭据和推送密钥。当前不支持一键导入恢复，本地记录也不会自动迁到云端。若数据看似消失，先确认网址、账号、应用名和存储绑定，暂缓写入。

先在本地试新版本，更新时保留同一个 Worker、`JOURNAL` 绑定、`TimeJournal` 类、迁移历史和对象名。如果关联了自动部署分支，推送前先检查构建设置。升级后核对记录。

**容量。** 目前保留最近 90 份已结束的定时复盘。用于防止重复操作的请求记录达到 10,000 条后，大部分新增写入会被拒绝，仍可结束已有计时和导出数据。导出不会重置这一上限，目前也没有自动清理这部分记录。
