# RBI Circular Tracker

Finds the few RBI circulars that matter to an NBFC lender among the dozens issued each month, and says why. A [backtest on 30 past circulars](#backtest-does-the-scoring-work) measures how well it sorts them.

Every morning a GitHub Action reads RBI's notification feed and listing page, scores each circular, and commits a fresh page to `site/`, which the Publish page workflow puts on GitHub Pages at https://lakshaytv-del.github.io/rbi-circular-tracker/ (turn it on once under Settings > Pages > Source: GitHub Actions). `netlify.toml` still works if you prefer Netlify.

## How scoring works

Two scores, kept side by side.

**AI model (primary).** Each new circular is scored once by Google's Gemini 3.5 Flash, on its free tier, against an NBFC lending profile (`config/profile.md`) and a 0–100 rubric (`config/rubric.md`), using the prompts in `prompts/`. The model returns, as schema-checked JSON, whether the circular binds NBFCs, the profile topics it touches, a score, a one-line reason and its confidence. Action items also get an explainer: what changed, who it applies to, the effective date and actions by team, each tied to a paragraph number that must appear in the circular text, or the explainer is dropped.

**Fixed rules (floor and fallback).** Score = who it applies to × topic weight × type of change, all in `radar.mjs`:

| Step | Example |
| --- | --- |
| Who it applies to | NBFCs and all regulated entities 1.0, payment operators 0.3, banks only 0.1. Read from the addressee, then the title, then the Applicability paragraph, then any duty the text puts on "the RE" or NBFCs |
| Topic | Digital lending and recovery 60, fair practices 55, KYC 50, AI governance 35, prudential 30, other 10 |
| Type of change | New directions 1.6, amendment 1.3, repeal or list update 0.7 |

**Final score** (`score-llm.mjs`) = the model's score, except:

- a title on digital lending, recovery agents, fair practices, co-lending or KYC that binds NBFCs is always at least 60, and so is any circular that binds NBFCs on a highest or high profile topic named in its title;
- when the model's confidence is under 0.6, the item moves up one band, because a missed circular costs more than an extra line;
- when the model can't be reached after one retry, or the free daily quota is used up, the rule score is used and the email says so (unscored circulars are picked up on a later run);
- a gap of 30 points or more between the model and the rules is logged as a disagreement and shown on the page.

60 or more means **action needed**, 30 to 59 **for teams' attention**, 10 to 29 **indirect**.

The model is called only for Ids missing from `data/llm-cache.json`, or when the model, the prompt version or the circular's text changes, so the same circulars are never re-scored each morning. RBI issues about 45 circulars a month, well inside Gemini's free daily requests; calls are spaced 5 seconds apart for the per-minute limit. Each run is capped at 60 scores and 10 explainers.

The provider is a config choice in `config/radar.json`: `gemini` (free, the default) or `anthropic` (Claude Haiku 5.5, paid, about $0.15 a month). Google may use free-tier prompts to improve its products; the radar sends only public RBI circulars and the profile in `config/`, so keep employer or customer data out of that file.

## Backtest: does the scoring work?

A quiet month shows no Action items, so the proof is a backtest on 30 past circulars with a known answer: 10 that this NBFC profile must act on (digital lending, default loss guarantee, recovery agents, penal charges, floating-rate resets, Key Facts Statement, co-lending, pre-payment charges, NBFC conduct rules, a KYC amendment) and 20 it need not (bank-only, payment operators, FEMA, money markets, sanctions-list refreshes, and a bank-only KYC amendment). The answer key is `config/backtest-set.json`. **The labels were proposed by Claude from the profile and rubric, and still need a human check.** One profile decision settles the payment circulars Gemini flagged: the lender issues no cards and runs no payment system, and uses NACH and UPI only to collect EMIs and disburse loans (decided 27 Dec 2026, now in `config/profile.md`), so card and payment-system directions are not Action.

Targets from the build spec: **recall 100%** (every must-act circular reaches Action) and **precision 80% or more** (Action items that are right).

**Results.** The first run, on 26 Dec 2026, used the fixed rules only and showed them missing 7 of the 10. The rules were then fixed (below), and because that fix was made after looking at the 30, it was also tested on a **holdout set** of 67 other circulars (11 must act, 56 must not, `config/holdout-set.json`) that played no part in the fix:

| Rules | The 30 (used to find the fix) | Holdout, 67 circulars never used for the fix |
| --- | --- | --- |
| Before the fix | Recall 30% (3 of 10), precision 100% | Recall 55% (6 of 11), precision 100% |
| After the fix | Recall 100% (10 of 10), precision 100% | Recall 73% (8 of 11), precision 100% |
| Gemini 3.5 Flash-Lite with the rules as floor | Recall 100% (10 of 10), precision 83% (2 false alarms); the same band in all 3 runs for all 30 | Recall 73% (8 of 11), precision 73% (3 false alarms) |

The holdout is the honest number: the fixed rules catch about three in four must-act circulars and raise no false alarms in the 76 must-not ones across both sets, but still miss some.

What the first run showed, and what changed in `radar.mjs`:

- **Who it applies to.** Recovery agents, co-lending, pre-payment charges and a KYC amendment put duties on "the RE" or "REs" in the text without an addressee line, and the Key Facts Statement lists NBFCs under the date with no "Madam / Sir" line. The rules found no addressee and fell back to "banks only" (× 0.1). Now, when the addressee, the title and the Applicability paragraph name no one, a duty in the text on regulated entities or NBFCs ("the RE shall", "NBFCs should") counts as binding NBFCs, and addressees listed under the date are read even with no salutation.
- **Topic weight.** Penal charges and floating-rate resets bound NBFCs but scored 55, just under Action. Now a circular that binds NBFCs on one of the profile's highest or high topics (digital lending, collections and recovery, fair practices, co-lending), named in its title, is Action, as the rubric says (60–89). Two topic phrases were added: "Key Facts Statement" and pre-payment, foreclosure and floating-rate reset charges.
- **No false alarms**, before or after. The sanctions-list refreshes and the AI guidance land in "for teams' attention".

**Gemini, 26 Dec 2026** (gemini-3.5-flash-lite on the free tier, combined with the rules as the daily job does it; 30 circulars scored 3 times and the holdout once, 157 calls). Gemini caught nothing the fixed rules missed: on the holdout it scored the same three circulars 45, "for teams' attention". It also raised five false alarms the rules didn't, all on circulars that bind NBFCs only at the edge of the profile: two payment directions that bind card and payment participants (NBFCs among them), the sector-wide AI guidance, the payment systems miscellaneous directions and an NBFC credit risk management amendment. Some of those labels are arguable. By the spec's rule (any must-act circular missed means a larger model), Flash-Lite falls short on the holdout; a larger model is a config change (`RADAR_MODEL`).

**Batching, 26 Dec 2026.** Scoring 10 circulars in one call cuts the 97 calls to 10 (`scoreBatchSize`, or the `batch` input of the Backtest workflow). On Flash-Lite the headline numbers held: recall 100% on the 30 and 73% on the holdout, precision 83% and 80%. But 5 of the 97 circulars landed on the other side of Action than when scored one at a time. One was a housing finance recovery circular scored 90, next to the NBFC recovery circular in the same call, which looks like one circular's text leaking into another's score. Scored one at a time, Flash-Lite gave the same band in all 3 runs. So batching stays off for the daily job, which scores only a few circulars a day anyway; it is there for backtests that would not otherwise fit in a free daily limit. Both runs are saved in `data/runs/`.

**Flash against Flash-Lite, 27 Dec 2026.** Both models scored the same 16 circulars once, one call per circular, with the profile as decided on 27 Dec (no cards or payments): the holdout's 11 must-act circulars and the 5 must-not circulars Flash-Lite raised as false alarms on 26 Dec (`config/focus-set.json`).

| Model, with the rules as floor | Must-act caught (of 11) | False alarms (of 5) |
| --- | --- | --- |
| Gemini 3.5 Flash-Lite | 8 | 0 |
| Gemini 3.5 Flash | 9 | 0 |

Flash also caught the default loss guarantee change (scored 92), which the rules and Flash-Lite miss. Both models still score the two KYC instructions 50 to 55, "for teams' attention". The new profile is what cleared Flash-Lite's false alarms: on 26 Dec, under the old profile, it raised 3 of these 5. Since Flash caught more with no more false alarms, daily scoring now uses Flash (`config/radar.json`). Flash has a much lower free daily limit than Flash-Lite, so on a busy day the oldest new circulars keep their rule scores until a later run. A model change also re-scores every circular in the tracker's window once, so the first day or two after the switch show more rule scores. Both runs are in `data/runs/` and on the [backtest page](https://lakshaytv-del.github.io/rbi-circular-tracker/backtest.html).

Still missed on the holdout: two KYC instructions for all regulated entities whose title says "KYC" rather than "Know Your Customer" or that never say whom they bind (the scope sits in the parent Master Direction), and a change to how NBFCs treat default loss guarantees that sits under a prudential title. Fixing those by tuning on the holdout would spoil it as a test, so they were left for a larger model, or for a new holdout. Flash caught the default loss guarantee change; the two KYC instructions are still missed.

This is why the model is the primary scorer and the rules are only a floor: the rules are precise but miss circulars that state their scope in unusual ways. The backtest is the gate for the model too: if it misses any must-act circular, scoring moves to a larger model (a config change, `RADAR_MODEL`).

Every circular in the 30, with the band the fixed rules give it now (✗ = wrong side of Action):

| Id | Circular | Answer key | Rules |
| --- | --- | --- | --- |
| [12848](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12848&Mode=0) | Reserve Bank of India (Digital Lending) Directions, 2025 | Action | 96 Action (hard rule) |
| [12514](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12514&Mode=0) | Guidelines on Default Loss Guarantee (DLG) in Digital Lending | Action | 60 Action (hard rule) |
| [12378](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12378&Mode=0) | Outsourcing of Financial Services - Responsibilities of regulated entities employing Recovery Agents | Action | 60 Action (hard rule) |
| [12527](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12527&Mode=0) | Fair Lending Practice - Penal Charges in Loan Accounts | Action | 60 Action (hard rule) |
| [12529](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12529&Mode=0) | Reset of Floating Interest Rate on Equated Monthly Instalments (EMI) based Personal Loans ( | Action | 60 Action (hard rule) |
| [12663](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12663&Mode=0) | Key Facts Statement (KFS) for Loans & Advances | Action | 60 Action (hard rule) |
| [12888](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12888&Mode=0) | Reserve Bank of India (Co-Lending Arrangements) Directions, 2025 | Action | 80 Action (hard rule) |
| [12878](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12878&Mode=0) | Reserve Bank of India (Pre-payment Charges on Loans) Directions, 2025 | Action | 88 Action (hard rule) |
| [12942](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12942&Mode=0) | Reserve Bank of India (Non-Banking Financial Companies – Responsible Business Conduct) Directions, 2025 (Updated as on July 1, 2026) | Action | 88 Action (hard rule) |
| [12866](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12866&Mode=0) | Reserve Bank of India (Know Your Customer (KYC)) (Amendment) Directions, 2025 | Action | 65 Action (hard rule) |
| [13808](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13808&Mode=0) | Reserve Bank of India (Payment Systems – Miscellaneous) Directions, 2026 | Not Action | 2 None |
| [13806](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13806&Mode=0) | Reserve Bank of India (Payment Systems – Operational Governance) Directions, 2026 | Not Action | 2 None |
| [13805](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13805&Mode=0) | Reserve Bank of India (Asset Reconstruction Companies) Second Amendment Directions, 2026 | Not Action | 4 None |
| [13802](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13802&Mode=0) | Reserve Bank of India (Rural Co-operative Banks - Governance) Second Amendment Directions, 2026 | Not Action | 1 None |
| [13795](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13795&Mode=0) | Reserve Bank of India (Commercial Banks - Governance) Second Amendment Directions, 2026 | Not Action | 1 None |
| [13794](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13794&Mode=0) | Reserve Bank of India (Secondary Market Transactions in Government Securities) Directions, 2026 | Not Action | 2 None |
| [13787](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13787&Mode=0) | Reserve Bank of India (Commercial Banks - Branch Authorisation) Amendment Directions, 2026 | Not Action | 1 None |
| [13786](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13786&Mode=0) | Swap Facility for FCNR (B) Deposits | Not Action | 1 None |
| [13782](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13782&Mode=0) | Guidance on Responsible Adoption of Artificial Intelligence (RAAI Guidance) in the Financial Sector, 2026 | Not Action | 35 Attention |
| [13781](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13781&Mode=0) | Re-organisation of districts in the NCT of Delhi - Lead Bank responsibility - North East district | Not Action | 1 None |
| [13780](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13780&Mode=0) | Foreign Exchange Management (Debt Instruments) (Fifth Amendment) Regulations, 2026 | Not Action | 1 None |
| [13777](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13777&Mode=0) | Penal Interest on shortfall in CRR and SLR requirements - Change in Bank Rate | Not Action | 1 None |
| [13775](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13775&Mode=0) | Liquidity Adjustment Facility- Change in rates | Not Action | 1 None |
| [13774](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13774&Mode=0) | Reserve Bank of India (Universal Banks – Licensing) Amendment Guidelines, 2026 | Not Action | 1 None |
| [13769](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13769&Mode=0) | Reserve Bank of India (Call, Notice and Term Money Markets) Directions, 2026 | Not Action | 2 None |
| [13763](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13763&Mode=0) | Reserve Bank of India (Commercial Banks - Know Your Customer) Second Amendment Directions, 2026 | Not Action | 7 None |
| [13762](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13762&Mode=0) | Reserve Bank of India (White Label ATM Operators) Directions, 2026 | Not Action | 2 None |
| [13761](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13761&Mode=0) | Reserve Bank of India (Cash Withdrawal Transactions through Automated Teller Machines and Point of Sale Terminals) Directions, 2026 | Not Action | 12 Indirect |
| [13758](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13758&Mode=0) | Implementation of Section 51A of UAPA, 1967: Updates to UNSC’s 1267/ 1989 ISIL (Da'esh) & Al-Qaida Sanctions List: Amendment of 01 Entry | Not Action | 35 Attention |
| [13757](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=13757&Mode=0) | Implementation of Section 51A of UAPA, 1967: Updates to UNSC’s 1267/ 1989 ISIL (Da'esh) & Al-Qaida Sanctions List: Amendment of 81 entries | Not Action | 35 Attention |

The same results are on the [backtest page](https://lakshaytv-del.github.io/rbi-circular-tracker/backtest.html), linked from the tracker.

**Run it again**

1. `node backtest-fetch.mjs` saves each labelled circular's text from RBI's site to `data/backtest-circulars.json`, once, and checks its title against the answer key so a mistyped Id is caught. (`--refresh` fetches them all again.)
2. `node backtest.mjs --runs 3` scores them offline (set `RADAR_BATCH=10` to score 10 circulars per call): the rules always, and the configured model when its key is set, combined exactly as the daily job does it (hard-rule floor, low-confidence bump). Three runs check that the model gives the same band each time; that is 90 free requests. It writes `data/backtest-results.json` and `site/backtest.html`.
3. In GitHub: **Actions > Backtest > Run workflow** does both with the repository's secrets and commits the results. It also runs on any pull request that changes the backtest.

To change a label, edit `config/backtest-set.json` (or `config/holdout-set.json`) and run it again. `--set holdout` runs the holdout; its results are in `data/holdout-results.json`.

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
node backtest-fetch.mjs     # save the 30 labelled circulars' text from RBI (needs RBI's site)
npm run backtest  # score them and measure recall and precision (model too, if its key is set)
node dry-run.mjs --live     # the same with the configured model (needs GEMINI_API_KEY; about 14 free requests)
npm run refresh   # fetch RBI now and rebuild the page
npm run build     # rebuild the page from saved data
```

Node 22 (pinned in `package.json`, which Vercel and the workflow both use). Gemini is called over its REST API with no extra package.

## What I'd do in v2

- **A fresh holdout** for every round of rule changes, since this one has now been looked at; and a look at the three circulars the fixed rules still miss.
- **Grow the answer key** to 100 circulars labelled by two people, and report where they disagree.
- **Check explainer accuracy** on 10 Action items by hand: effective date and actions against the PDF (the spec's last metric).
- **Press releases feed**, to catch draft directions before they are final.
- **Master Directions page**, so consolidated rules are searchable, and questions across all past circulars.
- **More profiles** (bank, payments company, housing finance company): `config/profile.md` is already the only thing to swap.
- **PDF upload** and streamed results on the explainer page.

## Limits

- Rules read titles, addressees and applicability paragraphs, so an unusual title can be mislabelled; the model can over-read or miss one too. Read the original circular before acting.
- If RBI's site is down or its layout changes, the job fails and the last good page stays up.

Built by [Lakhshya Khurana](https://www.linkedin.com/in/lakhshyakhurana) with AI coding tools.
