# KISHTARA Marketing OS

An AI marketing department, currently used for one brand: KISHTARA itself. The first goal is to grow its Instagram page organically to 10,000-15,000 relevant followers.

## Run it

Needs Node 24 or newer, and [Claude Code](https://code.claude.com/docs) signed in with your own Claude subscription.

```sh
npm install
npm start        # http://localhost:4200
```

The sidebar shows which model connection is in use. If it says Claude Code is not signed in, run `claude`, then `/login`.

## The weekly routine

1. **Brand Brain:** fill in at least the audience, positioning, content pillars and brand voice. Planning will not start without them. Pillars are written one per line as `Name: 30%` and must add up to 100%. Keep *Development progress* true and current, because build-in-public content uses only those facts.
2. **Instagram:** press *Plan and write the week*. Each slot gets its pillar from your percentages. Topics are checked for relevance before anything is written. Then 7 posts and 7 Reels are written and checked against the brand. If a whole week is off, discard it with a reason, and the next plan takes that into account.
3. **Approve or reject** each item. Rejected items are rewritten with your note when you press *Continue this week*. Facts only you know appear as `{{like this}}` and must be filled in before you can approve.
4. **Visual Studio:** pick a post or Reel from the queue and press *Generate visuals*. You get finished PNGs: carousel slides at 1080 × 1350 or 1080 × 1080, or for a Reel a 1080 × 1920 cover and storyboard frames. Check each slide, regenerate or edit any you don't like, then approve or reject the set.
5. **Publish by hand** each day. Download the approved visuals as a ZIP, work through the checklist, copy the caption, then mark it as published.
6. **Growth Intelligence:** once Instagram is connected, the numbers sync by themselves each day (until then, enter them by hand). Write the weekly growth report, read it, and press *Send findings to the Strategist*. Next week's plan uses only what you sent.

The CMO tab is for everything else, such as campaigns, bios and strategy questions.

## Visual identity

The colours, fonts and design rules are in the Brand Brain under *Brand guidelines and visual identity*, and every agent works from them. There are seven templates: educational carousel, AI marketing tips, AI tools comparison, build-in-public, Reel cover, quote or insight, and tutorial. They are shown at the bottom of the Brand Brain tab.

- The agent picks a template. Code then adds the exact size, HEX colours, fonts, margins and logo placement to the brief.
- To change a colour, edit its line in the guidelines, such as `Deep burgundy: #3A0E0F`. All briefs and previews follow.
- Fonts and layout are set in `src/visual.ts`. If you change the fonts, change them in both places.
- The previews show the words in the template. Diagrams, photos and recordings described in the brief still have to be added.
- Fonts are Playfair Display and Inter, both under the SIL Open Font License (see `brand/fonts/`).

## Visual Studio

The pipeline: approved draft → Visual Planner → slide plan → branded templates → PNG → automatic QA → preview → your approval → export.

- **Visual Planner** (one Claude call per set, through Claude Code) reads the draft and picks a layout, background, headline, short text, icon and emphasis for each slide. It may only shorten and split the draft's own words. Numbers that are not in the draft are replaced with the draft's own text. *Quick layout* builds the plan from the draft by code, with no Claude call.
- **Layouts:** cover, explanation, comparison, steps, framework, checklist, quote, statistic and CTA. They are written in HTML and CSS in `src/slides.ts`, with the Brand Brain's HEX colours, Playfair Display and Inter, and the unchanged logo file.
- **Rendering** uses the Google Chrome already on this computer, in headless mode. No packages, image APIs or services are added. For another Chrome or Chromium, set `KISHTARA_CHROME=/path/to/chrome`.
- **QA** runs on every slide: text overflow and clipping, minimum font size, fonts that did not load, symbols the fonts lack, contrast, colours that are not brand colours (in the page and in the PNG's pixels), a missing or stretched logo, wrong dimensions, empty slides and too much text. Code fixes what it can: it swaps symbols, reduces text to 88% at most, or changes the background. The Visual Planner then gets one call to shorten whatever still fails. A slide that still fails is shown with the reasons, and the set cannot be approved until you regenerate or edit it.
- **Regenerate** redoes one slide (one Claude call). **Edit the text** re-renders it straight away (no Claude call). Earlier versions of a slide are kept in `history/`.
- **Approval** is yours alone. No agent has a tool for it. If the draft changes after the visuals are made, approval is blocked until you generate them again. Approving publishes nothing.

Files are saved locally, and git ignores them:

```
output/instagram/2026-12-14/post-item_…/v1/
  carousel/slide-01.png …    (Reels: reel/cover.png, reel/scene-01.png …)
  preview/                   smaller copies for the dashboard
  history/                   earlier versions of regenerated or edited slides
  metadata.json              draft link, status, QA results, regeneration history
```

The ZIP also contains `caption.txt`, and for Reels `storyboard.txt` (seconds, on-screen text, voiceover and visual direction for each scene). `metadata.json` has an empty `video` field, kept for video rendering later.

## Connect Instagram

KISHTARA reads @kishtara_co's numbers through Meta's official **Instagram API with Instagram Login**. Access is read-only. It asks for two permissions only, `instagram_business_basic` (profile, follower count, media) and `instagram_business_manage_insights` (insights), and it cannot post, comment or send messages. There is no password login and no scraping. The Meta app is free.

### 1. Create the Meta app (once, about 15 minutes)

1. Go to https://developers.facebook.com/apps, sign in, and choose **Create app**. If asked for a use case, pick the one for managing messaging and content on Instagram; if asked for an app type, pick **Business**. Name it something like *KISHTARA Marketing OS*.
2. In the app dashboard, add the **Instagram** product, then open **Instagram → API setup with Instagram login**.
3. Under **Set up Instagram business login**, open **Business login settings**:
   - **OAuth redirect URIs:** add exactly `https://localhost:4443/auth/instagram/callback`
   - **Deauthorize callback URL** and **Data deletion request URL:** Meta asks for these. KISHTARA has no public server, so use the same address for now. They only matter once the app is used by other people.
   - Save.
4. On the same page, copy the **Instagram app ID** and **Instagram app secret**. Use these, not the Facebook app ID.
5. Open **App roles → Roles → Instagram testers** and add `kishtara_co`. Then accept the invitation in Instagram: **Settings → Apps and websites → Tester invites**. While the app is in development mode, only accounts you add as testers can connect, which is all KISHTARA needs. No App Review is needed for your own account.
6. Make sure @kishtara_co is a professional account (Business or Creator) in the Instagram app.

### 2. Set up KISHTARA (once)

```sh
cp .env.example .env          # then put the app ID and secret into .env
npm run instagram:key         # adds KISHTARA_TOKEN_KEY to .env (this key encrypts the token)
npm run instagram:cert        # creates a local HTTPS certificate in data/tls/
npm start
```

The terminal should show `Instagram sign-in callback: https://localhost:4443/auth/instagram/callback`. `.env` and `data/` are never committed. Keep a private copy of `KISHTARA_TOKEN_KEY`: without it the stored token can't be read, and you would have to connect again.

### 3. Connect

1. Open **Growth Intelligence** and press **Connect Instagram**.
2. Sign in to Instagram as **@kishtara_co** and allow both permissions.
3. Instagram sends you back to `https://localhost:4443`. The first time, the browser warns about the certificate because KISHTARA made it itself. Choose to continue to localhost. The page then shows the result and returns to the dashboard.
4. The first sync starts at once: profile, follower count, up to 30 days of account insights, media and media insights. The follower history starts today. Instagram's API does not give past follower counts, and KISHTARA does not estimate them.

If something goes wrong, the reason is shown on the Instagram card (wrong account, permissions refused, expired link, and so on). Press Connect again to retry.

### What happens after that

- **Daily sync:** while KISHTARA is running, it syncs once a day in the background. After a failure it retries an hour later, up to three times a day. If the computer was off, it catches up on the next start: insights for missed days are fetched (up to 30 days back), but follower counts for days nobody saw stay empty and are shown as gaps. **Sync now** runs a sync straight away. Every run is listed under *Sync history*.
- **Token:** a long-lived token lasts 60 days. KISHTARA renews it about once a week, as long as it is used at least once in that time. If it expires or you remove the app in Instagram, the card says so and asks you to connect again.
- **Rate limits:** if Meta's limit is reached, KISHTARA keeps what was already synced and waits an hour.
- **Disconnect** deletes the token and keeps the numbers already synced. To revoke access on Instagram's side too, go to Instagram **Settings → Apps and websites** and remove the app.

### Where the numbers come from

| Shown | Source |
|---|---|
| Followers, follower growth, projection | Daily snapshots of `followers_count`, stored from the first connection |
| Reach, views, accounts engaged, interactions, likes, comments, shares, saves | Account insights, one UTC day at a time. Reach and accounts engaged count each account once, so 7- and 30-day totals come from Meta; for other ranges they are labelled as a sum of daily values |
| Engagement rate | Calculated: interactions ÷ accounts reached |
| Content table | Media insights (lifetime totals at the last sync). Reels add average watch time |
| Normalised score | Percentile among your own content of save rate 30%, share rate 30%, engagement rate 20%, follow rate 10% and Reel watch time 10%. Parts Instagram doesn't give are left out and the rest scaled up. Only for content reaching 30+ accounts, once 3 such pieces exist |
| Absolute score | Average percentile of reach and views. Kept separate so big reach alone doesn't count as "best" |
| Experiments | A winner needs 5+ measured pieces per variant and Welch's t-test p < 0.05. Otherwise the result says there is no winner yet |

Instagram's data can arrive up to 48 hours late, and metrics Instagram doesn't provide for the account are shown as unavailable, never as 0. Follower demographics and follows/unfollows need 100+ followers, so they are not used yet.

### Weekly growth report and the Strategist

The Growth Intelligence Agent (one Claude call through your subscription) writes the report from the calculated facts only. It never sees tokens or secrets. Any number it writes that isn't in the data is flagged at the top of the report. The report keeps observed numbers, calculated numbers, AI hypotheses and recommendations in separate sections. You can preview, save and export it (Markdown). Only **Send findings to the Strategist** passes it on. Recommendations the agent marks as major (positioning, pillars, audience, voice, visual identity) reach the Strategist only if you tick them. Neither agent can change the Brand Brain.

## Cost

- The model runs through the Claude Code app on your computer, within your plan's usage limits. No API key is needed, and API keys in your environment are not passed on.
- A week of content normally takes 5 to 9 model calls. A weekly growth report takes 1. No model runs on a schedule; only the Instagram data sync runs daily, and it uses no Claude calls.
- The Meta app and the Instagram API are free. There are no other paid services.
- If usage credits are turned on for your Claude account, use beyond your plan's limit can cost money. Check this at https://claude.ai/settings/usage.
- `KISHTARA_MODEL=sonnet npm start` uses a lighter model, which makes your plan last longer.

Using your own subscription this way is for your own use. Before KISHTARA is offered to other people, it must move to the Claude API: set `KISHTARA_ENGINE=api` and provide API credentials. That is billed per use and is never chosen automatically.

## What it does not do

- It never posts to Instagram. Publishing stays manual, and the Instagram connection is read-only.
- It makes finished carousel images, Reel covers and storyboard frames, but no videos. Reels still have to be filmed and edited.
- It does not promise follower growth. Reports use only real numbers from Instagram or from you.
- It has no login and only accepts connections from your own computer, so do not host it publicly as it is.

## How it works

| Path | Purpose |
|---|---|
| `brand/kishtara.json` | Starting facts for the Brand Brain, used once when the database is empty |
| `brand/logo.png`, `brand/logo-mark.png`, `brand/fonts/` | The original logo, the square K cut from it, and the brand fonts |
| `src/visual.ts` | The Instagram templates, visual specs and previews |
| `src/studio.ts` | The Visual Studio pipeline: planning, rendering, QA, regeneration, approval, ZIP |
| `src/slides.ts`, `src/visual-qa.ts` | The slide layouts, and the automatic visual checks |
| `src/render.ts`, `src/png.ts`, `src/zip.ts` | Headless Chrome rendering, PNG checks and ZIP export, with no extra packages |
| `prompts/` | The CMO's master prompt, and what this version can do |
| `src/instagram.ts` | The weekly content workflow |
| `src/instagram-api.ts` | Meta's Instagram API: OAuth, tokens, profile, media, insights, errors and retries |
| `src/ig-sync.ts`, `src/ig-store.ts` | Connecting, the daily sync and scheduler, and the Instagram tables |
| `src/growth.ts` | Growth calculations, scoring, experiments, the weekly report and the Strategist feedback |
| `src/secrets.ts` | AES-256-GCM encryption of the stored Instagram token |
| `src/cmo.ts` | The CMO chat, its tools and the limits per message |
| `src/agents.ts`, `src/specialist.ts` | The 17 specialists, the Visual Planner, the Growth Intelligence Agent, and running one task |
| `src/claude-code.ts` | Runs the model through Claude Code |
| `src/llm.ts` | The optional Claude API connection |
| `src/store.ts` | SQLite storage, separated by client |
| `src/server.ts`, `public/index.html` | Local web server and dashboard |

Enforced in code, whatever the model says:

- Only a person can approve content or mark it as published. No agent has a tool for either.
- A task is completed only when a real deliverable has been returned.
- The model gets no file or shell access, and none of your computer's Claude Code plugins or connectors.
- The activity log can only be added to.
- The Instagram token is encrypted in the database, bound to its account, and never sent to the dashboard, the log or any model. The OAuth `state` is single-use, expires after 10 minutes, and must come back with an HttpOnly browser cookie.

Your data is stored in `data/`, which git ignores. Back up that folder if you want to keep it safe.

## Develop

```sh
npm test            # uses a scripted model, so it does not touch your plan
npm run typecheck
```
