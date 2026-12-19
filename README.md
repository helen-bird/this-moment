# This Moment · 此刻

**[Open This Moment ↗](https://this-moment-1fc.pages.dev/)** · [中文](README.zh-CN.md) · [Use on your phone](#use-on-your-phone) · [Deploy your own](#deploy-your-own) · [Contribute](CONTRIBUTING.md)

No sign-in or setup. Your records stay in this browser or installed app. Export a backup in Settings before switching devices or clearing site data.

**See your progress before you check off a task.** This Moment is a daily planner you can use on one device or host yourself. Set a daily budget for a project, time individual tasks, and see where your hours went.

Say you set aside an hour to write. You spend 15 minutes outlining and 30 minutes drafting. The draft is still open, and you’ve already put **45 of 60 minutes (75%)** into writing.

**Prefer a single offline file?** Open [This-Moment.html](download/This-Moment.html), click the download icon at the top right, then open the saved file in Chrome. It works offline from the first launch. No account or installation required. Your records stay in your browser. Copying the HTML file does not copy your records.

<p align="center">
  <a href="docs/today.png"><img src="docs/today.png" width="31%" alt="Today, with 45 minutes of writing logged and an unfinished draft"></a>
  <a href="docs/hours.png"><img src="docs/hours.png" width="31%" alt="Daily time blocks marked for short tasks, long tasks and rest"></a>
  <a href="docs/review.png"><img src="docs/review.png" width="31%" alt="Daily review showing 75% of the writing budget and 100% of the movement budget"></a>
</p>

*Today · Daily time blocks · Review. These screenshots use fictional tasks and custom hours. Your journal starts empty.*

## Start with one project

- **Set a budget.** Open Today and add your first task. Choose a project or create one. All tasks in that project share its daily time budget.
- **Plan your day.** Work from a list or place a task in multiple time blocks. All 24 hours start unassigned. In Time blocks → Edit plan → Customize, mark hours for short tasks, long tasks or rest. Save the plan to reuse those preferences each day.
- **Track your time.** Stop the timer for a break. Check off the task when you finish. Review daily or weekly totals and add or correct missed time.

## Use on your phone

[Open This Moment](https://this-moment-1fc.pages.dev/) on your phone while online. On iPhone, use Safari → Share → Add to Home Screen. Launch from that icon before recording your first task. When Settings shows **Ready offline**, you can plan, time tasks and review your day or week without a connection.

The browser and the Home Screen app may have separate storage. Use **Settings → Export backup** to move your records. **Restore backup** accepts local backups only and replaces the current journal after confirmation. To undo a restore, choose **Settings → Recover records from before the last restore**. Only the most recent version is kept. Local backups work across the desktop file and the hosted static site. This version has no device sync, background reminders or AI service.

[Developer preview](#run-locally) · [Host the static files](docs/hosting.md#static-site)

## Deploy your own

**Private server** · Use the same journal across devices with a personal access code. Supports optional reminders. Requires an internet connection.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/helen-bird/this-moment)

Each installation is for one person. Deploy with GitHub and Cloudflare. Keep the suggested Worker name `this-moment` or choose your own. Set a private `THIS_MOMENT_ACCESS_CODE`, then open your deployment URL on your phone. On iPhone, use Safari → Share → Add to Home Screen.

Your journal lives in your own Cloudflare account. AI is off by default. Enabling it can send records to an external service and incur charges. [Read the setup guide, privacy details and limits](docs/hosting.md).

## Run locally

With Node.js 24 and npm installed, run these commands in the project directory to try the local version.

```sh
npm ci
npm run dev:local
```

Open the address printed in the terminal. To test the private server instead, run these commands after installing dependencies.

```sh
npm run setup
npm run dev
```

Open the local URL printed in the terminal. Sign in with the code in `.dev.vars`. Never share or commit that file.

[Report a problem or share a workflow](CONTRIBUTING.md) · [MIT license](LICENSE) · [Dependency notices](THIRD_PARTY_NOTICES.md)
