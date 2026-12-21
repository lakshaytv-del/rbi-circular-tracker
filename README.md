# RBI Circular Tracker

Finds the few RBI circulars that matter to an NBFC lender among the dozens issued each month.

Every morning a GitHub Action reads RBI's notification feed and listing page, scores each circular, and commits a fresh page to `site/`, which the Publish page workflow puts on GitHub Pages at https://lakshaytv-del.github.io/rbi-circular-tracker/ (turn it on once under Settings > Pages > Source: GitHub Actions). `netlify.toml` still works if you prefer Netlify.

## How scoring works

Two scores, kept side by side.

**AI model (primary).** Each new circular is scored once by Google's Gemini 3.5 Flash-Lite, on its free tier, against an NBFC lending profile (`config/profile.md`) and a 0–100 rubric (`config/rubric.md`), using the prompts in `prompts/`. The model returns, as schema-checked JSON, whether the circular binds NBFCs, the profile topics it touches, a score, a one-line reason and its confidence. Action items also get an explainer: what changed, who it applies to, the effective date and actions by team, each tied to a paragraph number that must appear in the circular text, or the explainer is dropped.

**Fixed rules (floor and fallback).** Score = who it applies to × topic weight × type of change, all in `radar.mjs`:

| Step | Example |
| --- | --- |
| Who it applies to | NBFCs and all regulated entities 1.0, payment operators 0.3, banks only 0.1 |
| Topic | Digital lending and recovery 60, fair practices 55, KYC 50, AI governance 35, prudential 30, other 10 |
| Type of change | New directions 1.6, amendment 1.3, repeal or list update 0.7 |

**Final score** (`score-llm.mjs`) = the model's score, except:

- a title on digital lending, recovery agents, fair practices, co-lending or KYC that binds NBFCs is always at least 60;
- when the model's confidence is under 0.6, the item moves up one band, because a missed circular costs more than an extra line;
- when the model can't be reached after one retry, or the free daily quota is used up, the rule score is used and the email says so (unscored circulars are picked up on a later run);
- a gap of 30 points or more between the model and the rules is logged as a disagreement and shown on the page.

60 or more means **action needed**, 30 to 59 **for teams' attention**, 10 to 29 **indirect**.

The model is called only for Ids missing from `data/llm-cache.json`, or when the model, the prompt version or the circular's text changes, so the same circulars are never re-scored each morning. RBI issues about 45 circulars a month, well inside Gemini's free daily requests; calls are spaced 5 seconds apart for the per-minute limit. Each run is capped at 60 scores and 10 explainers.

The provider is a config choice in `config/radar.json`: `gemini` (free, the default) or `anthropic` (Claude Haiku 5.5, paid, about $0.15 a month). Google may use free-tier prompts to improve its products; the radar sends only public RBI circulars and the profile in `config/`, so keep employer or customer data out of that file.

## PDFs

Some RBI notification pages carry only a short note and a link to the PDF. When a circular's text is under 1,500 characters and it has a PDF on `rbidocs.rbi.org.in`, the daily job reads the PDF's text (`pdf.mjs`, using the `unpdf` package) and scores it on that, up to 15 PDFs a run. Each PDF is read once: after a circular is scored on its PDF, later runs keep that score. Paragraph cites are checked against the PDF's text. Scanned PDFs have no text to read, so those keep the page text.

## Daily email

After each refresh, `notify.mjs` emails a short summary of circulars not covered by an earlier email, sent through [Resend](https://resend.com). Quiet days get a one-line email, and a failed refresh gets a failure notice.

Set two repository secrets: `RESEND_API_KEY` and `EMAIL_TO`. `EMAIL_TO` must be the address you signed up to Resend with, because its free test sender only delivers there. Without them the email is skipped. The email links the GitHub Pages address; set the repository variable `TRACKER_URL` to link a different one. `node notify.mjs --dry-run` prints the email without sending it.

Action items in the email carry the model's reason, what changed, the effective date and actions by team; attention items carry the reason.

## Turning on AI scoring

Create a free Gemini API key in Google AI Studio (no card needed) and add it as the repository secret `GEMINI_API_KEY` (the name `GEMINI_API_RBI` works too). Without it the job runs on the rules alone, as before. Turning it on re-sends nothing: circulars already emailed stay emailed.

To switch provider or model without a code edit, set the repository variables `RADAR_PROVIDER` (`gemini` or `anthropic`) and `RADAR_MODEL`. Claude needs the `ANTHROPIC_API_KEY` secret.

## Explainer page on Vercel

`site/explain.html` takes a pasted circular, or an RBI Id, and shows the same score and explainer the daily job makes: what changed, who it applies to, the effective date, actions by team with their paragraph, what it replaces and open questions. Results can be copied as text or downloaded as JSON. Each item on the tracker has an **Explain** button that opens it.

The page needs `api/explain.mjs`, a Vercel function that holds the model key, so it works on the Vercel copy of the site only; the GitHub Pages copy says so. Vercel serves the whole `site/` folder, tracker included, and redeploys after each daily refresh commit.

- **Plan:** Vercel's free Hobby plan. If a free limit is ever reached, Vercel pauses the feature rather than charging, and the function uses the free Gemini key, so there is no bill.
- **Passcode:** set `EXPLAIN_PASSCODE` in Vercel. With none set, every request is refused. The page asks for it once and keeps it in that browser.
- **Daily cap:** `EXPLAIN_DAILY_CAP` (default 20) explanations a day. The count lives in each running copy of the function, so it is a brake rather than a hard limit; Gemini's free daily quota is the hard one, and it is shared with the daily job.
- **Saved answers:** an Id the morning run already scored and explained comes from `data/tracker-data.json`, with no model call.
- **PDFs:** given an Id, the function also reads the circular's PDF from RBI's document site and uses it when it says more than the page. Many directions sit only in the PDF.
- **Not built yet:** uploading your own PDF, and streamed results. Paste the text, or give the Id.

Security:

- The model key and passcode live only in Vercel's environment variables; the browser never sees the key, and nothing secret is in the repo.
- Wrong passcodes are checked in constant time, slowed by under a second each, and an address is shut out for an hour after 8 misses.
- The API takes JSON only, so a form on another site can't post to it. Model errors stay in Vercel's logs.
- The function fetches only `www.rbi.org.in` pages by numeric Id and PDFs from `rbidocs.rbi.org.in`, and refuses a redirect elsewhere.
- The explain page runs under a strict Content-Security-Policy (no inline script, connects only to its own API), every value it shows is escaped, and no site may frame it.
- Choose a long passcode: it is the only lock. The page keeps it in the browser's local storage after it works once; "Forget it" removes it.

Set up once:

1. Sign in at vercel.com with GitHub, then **Add New > Project** and import `rbi-circular-tracker`. Leave the settings as `vercel.json` sets them.
2. Before deploying, add environment variables: `EXPLAIN_PASSCODE` (any passcode you choose) and `GEMINI_API_KEY` or `GEMINI_API_RBI` (the same free key as the GitHub secret).
3. Deploy, open `https://<project>.vercel.app/explain.html` and try one of the example Ids.

If you change a variable later, redeploy for it to take effect.

## Run it

```
npm ci            # install dependencies (Anthropic's SDK, used only if you switch to Claude)
npm test          # offline checks on saved RBI pages, with the model simulated
npm run dry-run   # the daily job on saved pages, model and email simulated; prints the email
node dry-run.mjs --live     # the same with the configured model (needs GEMINI_API_KEY; about 14 free requests)
npm run refresh   # fetch RBI now and rebuild the page
npm run build     # rebuild the page from saved data
```

Node 22 (pinned in `package.json`, which Vercel and the workflow both use). Gemini is called over its REST API with no extra package.

## Limits

- Rules read titles, addressees and applicability paragraphs, so an unusual title can be mislabelled; the model can over-read or miss one too. Read the original circular before acting.
- If RBI's site is down or its layout changes, the job fails and the last good page stays up.

Built by [Lakhshya Khurana](https://www.linkedin.com/in/lakhshyakhurana) with AI coding tools.
