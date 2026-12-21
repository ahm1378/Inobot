# Contributing to Inobot

Persian and English are both welcome. You can help by reporting a reproducible bug, testing Persian text or improving a workflow. For a first code change, check the [starter issues](https://github.com/ahm1378/Inobot/issues?q=is%3Aopen%20is%3Aissue%20label%3A%22good%20first%20issue%22).

## مسیر کوتاه برای مشارکت

یک مسئلهٔ کوچک انتخاب کنید. اگر در حال انجامش هستید زیر همان مسئله بنویسید تا کار تکراری نشود. مخزن را فورک کنید، یک شاخه بسازید و تغییر را با تست و یک توضیح کوتاه بفرستید. برای مسائل امنیتی از [مسیر خصوصی](SECURITY.md) استفاده کنید.

## Prepare a branch

Fork on GitHub, clone your fork and create a feature branch. Replace YOUR_USERNAME with your GitHub login.

```sh
git clone https://github.com/YOUR_USERNAME/Inobot.git
cd Inobot
git remote add upstream https://github.com/ahm1378/Inobot.git
git switch -c fix/describe-the-change
npm ci --ignore-scripts
npm run build
npm run test:quick
```

Read the [source map](docs/architecture.md). Keep a patch focused. For behavior changes, include a regression test that fails before the change. Use made-up data and a local fake service. Do not send live messages, run against production or copy a personal browser profile.

## Checks

| Command | What it exercises |
| --- | --- |
| `npm run test:quick` | Small, offline selection for every PR |
| `node --test test/price-list.test.mjs` | Example of running a single test file |
| `npm run build` | Client bundle and download packaging. Requires the system zip utility |
| `npx playwright install chromium` then `npm run check:ui` | Desktop and mobile flows against a disposable local account. Port 19868 must be free |
| `npm test` | Broader Node suite, including process, filesystem, HTTP and workspace tests |

For broader coverage, install Git, Python 3, FFmpeg and Playwright's browsers. Some tests depend on local runners, optional browser builds or benchmark artifacts. State any skips. Historical private ledgers are intentionally absent. Tests for the studio runtime can use `npm ci --prefix api/studio/runtime --ignore-scripts`. Do not add a credential to make a test pass.

When testing locale-sensitive UI, check Persian, Latin and Arabic numerals, mixed left-to-right text and narrow screens. Keep consent, workspace boundaries, revocation and duplicate-action checks intact. Include a negative case for actions that contact a service, share information or spend money.

## Send the change

1. Review `git diff` and stage only relevant files. Keep logs, secrets, generated reports and build products out of the commit.
2. Run `git diff --cached --check` and commit. Push the branch to your fork with `git push -u origin HEAD`.
3. Open a pull request against `ahm1378/Inobot:main`. Describe the user-visible result, link the issue, list the exact checks you ran and explain any limitations. For UI changes, show a sanitized before and after.
4. For new dependencies, explain the need, include the lockfile and check redistribution terms. Contributions to the original project code use the project's [MIT license](LICENSE).
