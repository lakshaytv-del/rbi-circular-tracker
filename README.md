# RBI Circular Tracker

Finds the few RBI circulars that matter to an NBFC lender among the dozens issued each month.

Every morning a GitHub Action reads RBI's notification feed and listing page, scores each circular, and commits a fresh page to `site/`, which Netlify publishes.

## How scoring works

Score = who it applies to × topic weight × type of change. No AI model is involved, so every label can be traced to a rule in `radar.mjs`.

| Step | Example |
| --- | --- |
| Who it applies to | NBFCs and all regulated entities 1.0, payment operators 0.3, banks only 0.1 |
| Topic | Digital lending and recovery 60, fair practices 55, KYC 50, AI governance 35, prudential 30, other 10 |
| Type of change | New directions 1.6, amendment 1.3, repeal or list update 0.7 |

60 or more means **action needed**, 30 to 59 **for teams' attention**, 10 to 29 **indirect**. Titles on digital lending, recovery agents, fair practices, co-lending or KYC that bind NBFCs are always flagged for action.

## Daily email

After each refresh, `notify.mjs` emails a short summary of circulars not covered by an earlier email, sent through [Resend](https://resend.com). Quiet days get a one-line email, and a failed refresh gets a failure notice.

Set two repository secrets: `RESEND_API_KEY` and `EMAIL_TO`. Without them the email is skipped. Optionally set the repository variable `TRACKER_URL` to link the published page. `node notify.mjs --dry-run` prints the email without sending it.

## Run it

```
npm test          # checks on saved RBI pages
npm run refresh   # fetch RBI now and rebuild the page
npm run build     # rebuild the page from saved data
```

Node 20 or later, no dependencies.

## Limits

- Rules read titles, addressees and applicability paragraphs, so an unusual title can be mislabelled. Read the original circular before acting.
- If RBI's site is down or its layout changes, the job fails and the last good page stays up.

Built by [Lakhshya Khurana](https://www.linkedin.com/in/lakhshyakhurana) with AI coding tools.
