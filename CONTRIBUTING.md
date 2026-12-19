# Bring a day that didn’t fit · 参与共创

If you got stuck, [report the step](https://github.com/helen-bird/this-moment/issues/new?template=problem.yml). For a different way of working, [describe one day](https://github.com/helen-bird/this-moment/issues/new?template=workflow.yml). English and Chinese are both welcome.

“I rehearse for the same concert in two short sessions. I want to know how much of that time went to a single piece.” That gives us something specific to design around. Include the smallest change that would help. For larger changes, discuss the use case first.

**Issues are public.** Use made-up names and times. Never attach a journal export, login code, cookie, notification endpoint, API key, private URL or personal screenshot. For sensitive security problems use GitHub’s private vulnerability reporting option if enabled. If unavailable, request a private channel without posting details.

For a code change, start from a clean checkout. Run `npm ci`. Use `npm run dev:local` for the static app or `npm run setup` and `npm run dev` for the private server. Try the changed flow at phone width. Check both languages and add a focused regression test for logic changes. Run `npm run check`, `npm test`, `npm run build:local` and `npm run build`. Run `npm run build:portable` after changing browser assets. Verify the download with `npm run build:portable -- --check`. Describe what you verified and what you couldn’t test. Use fictional data. Contributions use the project’s MIT license.

## 中文

卡在哪一步，可以[报一个使用问题](https://github.com/helen-bird/this-moment/issues/new?template=problem.yml)。想一起设计更复杂的用法，可以[描述一天里的具体场景](https://github.com/helen-bird/this-moment/issues/new?template=workflow.yml)。比如「我每天分两次练琴，想知道一首曲子累计练了多久」。中英文都可以。比较大的改动，建议先讨论场景。

公开讨论请换成虚构的名字和时间。不要上传导出记录、访问码、登录凭据、通知地址、API 密钥、个人网址或含有私人信息的截图。涉及安全问题时，请优先使用 GitHub 的私密漏洞报告。如果入口未开启，只提出需要私下联系，不要公开细节。

提交代码前，在手机宽度下走一遍改动流程，检查中英文。涉及逻辑时补上相应的回归测试。运行 `npm run check`、`npm test`、`npm run build:local` 和 `npm run build`。本机网页有改动时，运行 `npm run build:portable` 更新单文件，用 `npm run build:portable -- --check` 核对。在改动说明里写清楚测过什么、还有什么没测。贡献遵循本项目的 MIT 许可。
