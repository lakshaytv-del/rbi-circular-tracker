# RBI Circular Tracker

Finds the few RBI circulars that matter to an NBFC lender among the dozens issued each month.

Every morning a GitHub Action reads RBI's notification feed and listing page, scores each circular, and commits a fresh page to `site/`, which the Publish page workflow puts on GitHub Pages at https://lakshaytv-del.github.io/rbi-circular-tracker/ (turn it on once under Settings > Pages > Source: GitHub Actions). `netlify.toml` still works if you prefer Netlify.

## How scoring works

Two scores, kept side by side.

**Claude (primary).** Each new circular is scored once by Claude Haiku 5.5 against an NBFC lending profile (`config/profile.md`) and a 0–100 rubric (`config/rubric.md`), using the prompts in `prompts/`. Claude returns, as schema-checked JSON, whether the circular binds NBFCs, the profile topics it touches, a score, a one-line reason and its confidence. Action items also get an explainer: what changed, who it applies to, the effective date and actions by team, each tied to a paragraph number that must appear in the circular text, or the explainer is dropped.

**Fixed rules (floor and fallback).** Score = who it applies to × topic weight × type of change, all in `radar.mjs`:

| Step | Example |
| --- | --- |
| Who it applies to | NBFCs and all regulated entities 1.0, payment operators 0.3, banks only 0.1 |
| Topic | Digital lending and recovery 60, fair practices 55, KYC 50, AI governance 35, prudential 30, other 10 |
| Type of change | New directions 1.6, amendment 1.3, repeal or list update 0.7 |

**Final score** (`score-llm.mjs`) = Claude's score, except:

- a title on digital lending, recovery agents, fair practices, co-lending or KYC that binds NBFCs is always at least 60;
- when Claude's confidence is under 0.6, the item moves up one band, because a missed circular costs more than an extra line;
- when Claude can't be reached after one retry, the rule score is used and the email says so;
- a gap of 30 points or more between Claude and the rules is logged as a disagreement and shown on the page.

60 or more means **action needed**, 30 to 59 **for teams' attention**, 10 to 29 **indirect**.

Claude is called only for Ids missing from `data/llm-cache.json`, or when the model, the prompt version or the circular's text changes, so the same circulars are never re-scored each morning. At about 45 circulars a month this costs roughly $0.15 a month on Haiku 5.5. Each run is capped at 60 scores and 10 explainers.

## Daily email

After each refresh, `notify.mjs` emails a short summary of circulars not covered by an earlier email, sent through [Resend](https://resend.com). Quiet days get a one-line email, and a failed refresh gets a failure notice.

Set two repository secrets: `RESEND_API_KEY` and `EMAIL_TO`. `EMAIL_TO` must be the address you signed up to Resend with, because its free test sender only delivers there. Without them the email is skipped. The email links the GitHub Pages address; set the repository variable `TRACKER_URL` to link a different one. `node notify.mjs --dry-run` prints the email without sending it.

Action items in the email carry Claude's reason, what changed, the effective date and actions by team; attention items carry the reason.

## Turning on Claude scoring

Add the repository secret `ANTHROPIC_API_KEY` (a Claude API key; set a monthly spend limit on the account). Without it the job runs on the rules alone, as before. To try a different model without a code edit, set the repository variable `RADAR_MODEL` (default `claude-haiku-5-5`, in `config/radar.json`). Turning Claude on re-sends nothing: circulars already emailed stay emailed.

## Run it

```
npm ci            # install the Claude SDK
npm test          # offline checks on saved RBI pages, with Claude simulated
npm run dry-run   # the daily job on saved pages, Claude and email simulated; prints the email
node dry-run.mjs --claude   # the same with real Claude (needs ANTHROPIC_API_KEY, about $0.01)
npm run refresh   # fetch RBI now and rebuild the page
npm run build     # rebuild the page from saved data
```

Node 20 or later. The only dependency is Anthropic's official SDK.

## Limits

- Rules read titles, addressees and applicability paragraphs, so an unusual title can be mislabelled; Claude can over-read or miss one too. Read the original circular before acting.
- If RBI's site is down or its layout changes, the job fails and the last good page stays up.

Built by [Lakhshya Khurana](https://www.linkedin.com/in/lakhshyakhurana) with AI coding tools.
