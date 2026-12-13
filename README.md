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
6. **Growth Intelligence:** once Windsor.ai is set up, the Instagram numbers sync by themselves each day (until then, enter them by hand). Write the weekly growth report, read it, and press *Send findings to the Strategist*. Next week's plan uses only what you sent.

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

## Instagram data through Windsor.ai

KISHTARA reads @kishtara_co's Instagram analytics through [Windsor.ai](https://windsor.ai)'s Connectors API. Access is read-only: KISHTARA never posts, comments, messages or changes anything on Instagram, and it does not use Windsor.ai's write actions.

The Windsor.ai tools inside Claude Code can't be used by the running app. KISHTARA uses Windsor.ai's own REST API (`https://connectors.windsor.ai/instagram`) with your API key, from the server only.

### Set it up (once, about 5 minutes)

1. In Windsor.ai, make sure the **Instagram** connector shows the account **kishtara_co**.
2. Open https://onboard.windsor.ai/app/data-preview and copy your **API key**.
3. Put it into `~/Krishtara/.env` yourself, on its own line: `WINDSOR_API_KEY=your-key`. If `.env` doesn't exist yet, `cp .env.example .env` first. Don't paste the key into chats, issues or commits; `.env` is never committed.
4. Run `npm start`. The terminal says `Instagram: read through Windsor.ai, synced daily.`
5. Open **Growth Intelligence** and press **Sync now**. The card shows the account, the follower count and the last successful sync, or the exact reason it failed (invalid key, no API access on your plan, the wrong account, a rate limit).

### Cost

Windsor.ai is a paid service after its trial. Its API documentation doesn't say whether API access works on the trial. If the first sync fails with an access or plan error, that's the reason. The daily sync makes about 6 requests, well inside Windsor.ai's limits of 600 a minute and 10,000 a day. It uses no Claude calls.

### How the sync works

- **Account check:** KISHTARA accepts only the account named in `INSTAGRAM_EXPECTED_USERNAME` (kishtara_co). If Windsor.ai returns another account, or a different account under the same name later, nothing is stored and the card says why.
- **Daily account insights:** each sync fetches the days not stored yet (up to 30 back) and the last 3 days again, because Windsor.ai refreshes those.
- **7- and 30-day reach and accounts engaged:** read as Windsor.ai totals, so an account isn't counted twice.
- **Posts and Reels:** the last 90 days on every sync, and the last two years once a week. Windsor.ai selects posts by publish date.
- **Follower count:** Windsor.ai gives only today's count, so KISHTARA stores one snapshot per day. The growth charts start at the first successful sync and are never back-filled or estimated.
- **Missing vs zero:** a value Windsor.ai leaves out, or sends as empty, is stored as missing and shown as "–" with a reason. A 0 it sends is shown as 0. A whole day it doesn't return is listed in the sync notes.
- **Provenance:** every stored row records that it came from Windsor.ai (`provider = 'windsor'`).

**Not available through this source:**
- Impressions and account-level profile visits: Instagram retired them. Profile visits exist per post, in the content detail.
- New followers per day, follows and unfollows, and audience demographics: Instagram provides these only above 100 followers.

### Keeping the key safe

The key is read from `.env` and used only in server-side requests. Windsor.ai accepts the key only in the URL, so KISHTARA never logs request URLs and strips the key from every error message. The key is never stored in the database, shown in the dashboard or sync history, or sent to Claude.

## Optional fallback: Meta's own Instagram API

This is used only when `WINDSOR_API_KEY` is empty, for example if you stop using Windsor.ai. It's free, but needs a Meta developer app.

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

### What happens after that (both sources)

- **Daily sync:** while KISHTARA is running, it syncs once a day in the background, through Windsor.ai or, as the fallback, Meta. After a failure it retries an hour later, up to three times a day. If the computer was off, it catches up on the next start: insights for missed days are fetched (up to 30 days back), but follower counts for days nobody saw stay empty and are shown as gaps. **Sync now** runs a sync straight away. Every run is listed under *Sync history*.
- **If syncing fails:** everything synced before stays and stays visible. After 36 hours without a successful sync, the dashboard says the numbers may be out of date.
- **Token (Meta only):** a long-lived token lasts 60 days. KISHTARA renews it about once a week, as long as it is used at least once in that time. If it expires or you remove the app in Instagram, the card says so and asks you to connect again.
- **Rate limits:** if Windsor.ai's or Meta's limit is reached, KISHTARA keeps what was already synced and waits an hour.
- **Disconnect (Meta only)** deletes the token and keeps the numbers already synced. To revoke access on Instagram's side too, go to Instagram **Settings → Apps and websites** and remove the app.

### Where the numbers come from

| Shown | Source |
|---|---|
| Followers, follower growth, projection | Daily snapshots of the follower count, stored from the first successful sync |
| Reach, views, accounts engaged, interactions, likes, comments, shares, saves, reposts, profile link taps | Account insights, one UTC day at a time. Reach and accounts engaged count each account once, so 7- and 30-day totals come from Meta; for other ranges they are labelled as a sum of daily values |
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
- Windsor.ai is paid after its trial (see above). The Meta fallback is free.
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
| `src/windsor-api.ts` | Windsor.ai's Connectors API: the primary Instagram source, read-only |
| `src/instagram-api.ts` | Meta's Instagram API (fallback): OAuth, tokens, profile, media, insights, errors and retries |
| `src/ig-sync.ts`, `src/ig-store.ts` | The daily sync (Windsor.ai or Meta), scheduler, and the Instagram tables |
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
- The Windsor.ai API key stays in `.env` and server-side requests; it's never logged, stored or shown.
- The Meta Instagram token (fallback) is encrypted in the database, bound to its account, and never sent to the dashboard, the log or any model. The OAuth `state` is single-use, expires after 10 minutes, and must come back with an HttpOnly browser cookie.

Your data is stored in `data/`, which git ignores. Back up that folder if you want to keep it safe.

## Develop

```sh
npm test            # uses a scripted model, so it does not touch your plan
npm run typecheck
```

## Reel videos (Remotion + FFmpeg, free and local)

The Visual Studio turns a Reel whose frames passed QA into a finished, playable **1080 × 1920 MP4** (30 fps, H.264, AAC), 30–45 seconds long. Nothing is published: you approve the video and post it by hand.

**How it is made**
1. **Frames → layers.** Each scene's Visual Studio frame is measured in Chrome and cut into layers: headline lines, text blocks, list items, icons, plus a still logo bar and a background plate. Every pixel comes from the frame that passed brand QA; the logo is never scaled or recoloured.
2. **Voiceover.** Each scene's narration is spoken by a free local voice: macOS `say` (Daniel, British English, by default; change it with `KISHTARA_TTS_VOICE`), or `espeak-ng` on Linux. No API, no account.
3. **Timeline.** Scenes keep the script's timing, grow if the voice needs longer, and the Reel is fitted to 30–45 seconds. If the voice is still too long, it is spoken faster, up to 220 words a minute; past that, the video is refused with the scenes to shorten.
4. **Render.** Remotion animates the layers (lines rise, items appear in order, the background drifts for parallax) with slide, fade and wipe transitions, and burns in captions that light up word by word with the narration.
5. **Audio.** FFmpeg places each scene's voice at its start, adds optional licensed music that dips under the voice, and normalises loudness.
6. **Checks.** Size, codec, frame rate, length, audio track, a full decode, audio level, captions, narration pace, and a frame from every scene on the brand background. Then the **Brand Guardian** reviews it (one Claude Code call). Only then does the video enter the approval queue.

**Using it:** Visual Studio → pick a Reel → make its frames → **Make video**. Options: voice on or off, voice, voice volume, words a minute, captions, music and its volume. You can edit one scene's narration and regenerate just that scene; the approved script itself is not changed. Downloads: MP4, captions (SRT), or a ZIP with the MP4, cover, captions, caption text and script. On the Instagram tab, **Make videos for this week's Reels** does every Reel of the week, one at a time. After a week is planned and written, this runs automatically; set `KISHTARA_AUTO_REELS=0` in `.env` to turn that off.

**Files:** `output/instagram/<date>/reel-<item>/v<n>/video/v<k>/` holds `reel.mp4`, `cover.png`, `poster.jpg`, `captions.srt`, `timeline.json` and `video.json`. Earlier MP4s of a video are kept in `history/`.

**Music:** none is included. To add a track, put the file in `brand/music/` and list it in `brand/music/music.json`:
```json
[{ "file": "calm.mp3", "title": "Calm", "artist": "Name", "license": "CC0 1.0", "source": "https://where-you-got-it", "attribution": "" }]
```
A track without a licence and source, or whose file is missing, is never offered.

**Needs:** Google Chrome, FFmpeg (`brew install ffmpeg`) and a local voice. The first video downloads Remotion's own headless browser once (about 100 MB, free).

**Licence:** Remotion is free for individuals, for-profit companies with up to 3 employees, and non-profits. A larger company needs a paid Remotion company licence.

**Tests:** `npm test` checks timing, captions, music, broken files, the full pipeline (with a scripted Brand Guardian, voice and renderer), the dashboard routes and approval. `KISHTARA_VIDEO_E2E=1 npm test` also runs a real Remotion render.

## Character Studio (Blender, free and local)

KISHTARA has two permanent 3D characters for its Reels: **Claude AI**, the orange block assistant with KISHTARA headphones, and **Human**, the young Indian entrepreneur in the burgundy blazer with the silver K pin. They are real rigged models, not pictures, so they look the same in every Reel.

- **One definition file:** `assets/characters/characters.json` holds each character's colours, size, design rules, expressions and animations. Everything else is built from it.
- **Built by script:** `assets/characters/scripts/` models, rigs and animates both characters in Blender. Nothing is hand-edited, so a rebuild gives the same characters.
- **What a build makes:** `models/claude.blend`, `models/human.blend`, `models/kishtara_duo.blend` (both in the branded studio), `models/claude.glb` and `models/human.glb`, preview renders in `previews/`, and `manifest.json` with sizes, bones, expression controls, animations and a checksum for every file.
- **References:** `assets/characters/references/` (the duo image the designs follow, plus crops of each character).
- **Backups:** each rebuild first moves the old files to `assets/characters/backups/<time>/`. Git ignores that folder.

### Use it

1. Open **Character Studio** in the dashboard. Drag to rotate, scroll to zoom, and try every expression and animation, alone or together.
2. Under **Make a Reel clip**, choose the shot (both, Claude only or Human only), each character's animation and expression, the length and the quality, then **Render clip**.
3. Watch the progress, play the clip, and download the MP4 (1080 × 1920 at final quality). Clips are saved in `output/characters/clips/<id>/clip.mp4`.

Clips cost nothing: Blender renders them on this computer, with no API and no Claude call. A preview takes about a minute; a final 4-second clip takes several minutes on an M-series Mac.

### Rebuild the characters

```sh
brew install --cask blender           # once; or set KISHTARA_BLENDER to Blender's path
npm run characters:build              # full quality, about 2–3 minutes
npm run characters:build -- --fast    # quick previews while changing a design
npm run characters:build -- human     # one character (claude | human | duo | all)
npm run characters:textures           # only if the K emblem artwork changes
```

`KISHTARA_BLENDER_E2E=1 npm test` also renders a real clip through Blender.

## Carousel posts with the characters

Posts use the same two characters as the Reels, so the page looks like one show.

- **Pose library:** `npm run characters:poses` renders 17 transparent cut-outs of Claude and the Human from the permanent 3D models (happy, excited, thinking, confused, pointing, explaining, laughing, the duo, and more) into `assets/characters/poses/` with `poses.json`. It takes about a minute, backs up the old poses first, and never changes the models.
- **On the slides:** the Visual Planner picks a pose and a short speech bubble for each slide (only words from the draft or a plain reaction), alternating the two characters and their side of the slide. The character stands on a soft brand-colour halo; Claude keeps his K plinth in duo shots.
- **Drawn visuals:** a slide can show the idea instead of listing it: a **chat** between the Human and Claude with their faces, a **phone** showing a post with its caption, or a **ladder** whose rungs are the steps. Items are rounded cards with numbered chips; icons sit in brand-colour circles.
- **Checks:** everything stays in the four brand colours and passes the same QA. If a character crowds the text, it is removed before any text is made smaller. Quick layout (no Claude call) picks poses by layout but never writes bubble text.
- **Editing:** *Edit the text* on a slide can also change its character or speech bubble, with no Claude call.

## Reel Production (Claude and Human, free and local)

An approved Reel script becomes an animated Reel with both 3D characters. Everything runs on this computer: Blender for the scenes, FFmpeg for sound and assembly, Chrome for subtitles. Nothing is ever posted; you download the MP4 and publish it yourself.

1. **Approve the script** in Approvals as usual.
2. **Plan scenes** in **Reel Production**. Each line becomes a scene with its speaker, voice, animation, expression, camera shot and move, a 3D story prop and a transition. Shots never repeat back to back.
3. **Render preview** (540 × 960, about half a second of rendering per frame), check it, then **Render final** (1080 × 1920, about 6–7 seconds per frame). Cancel at any time; finished voices and scenes are kept.
4. **Approve** the final Reel (it must pass every check), then download it.

What goes into a Reel:

- **Voices:** Claude and the Human each keep one voice across every Reel. The free Mac voices are used by default. ElevenLabs is used when you add `ELEVENLABS_API_KEY` to `.env` and choose two voices under **Change voices**; the key never leaves the server. **New take** records a line again beside the old take.
- **Lip-sync:** mouths open with the loudness of each line and close in the gaps. It is not phoneme-accurate.
- **Motion graphics:** the conversation is shown on screen, not only spoken. The **Motion Director** agent (one call through the same Claude adapter as every agent, on your plan) turns each scene's visual direction into graphics from a fixed library: kinetic headline, card, emoji drop, a prompt that types itself, a checklist that ticks off, a generic social post with a stamp, a side-by-side comparison, a list that unrolls, and a stat (only numbers in the script). Chrome draws them in the brand styles; FFmpeg animates them (drops, slides, slams, fades). Without a model, simple rules plan them. **Plan graphics again** asks the Motion Director once more.
- **Story props:** ten branded 3D props, chosen from the scene's visual direction (then its on-screen text, then the line): analytics dashboard, growth bars, funnel, blueprint, content machine, empty client chair, falling papers, phone grid, checklist and command centre. Change or remove one per scene.
- **Transitions:** a straight cut, or a 0.2-second dip through brand burgundy when a new prop arrives. The Reel fades in and out the same way.
- **Subtitles:** speaker-labelled (CLAUDE / HUMAN), keywords emphasised, inside Instagram's safe area. Small, medium or large; lower third or middle.
- **Dramatic beats:** up to four per Reel, in the pause after a line: a boom (with a camera shake), a riser into the next line, a ding when an insight lands, or a dun-dun for the punchline. The scene holds 0.6 s longer so the beat lands, the music can drop out for it, and the camera can punch in.
- **Sound effects:** pops as props and graphics arrive and a soft whoosh on each dip. Every sound is synthesised by FFmpeg (no samples, so no licences) and mixed under the voices. They can be switched off.
- **Music:** on by default with KISHTARA's own tracks (Bright, Curious, Drive), made by `node scripts/make-music.ts` from code alone, so they need no licence. Any other track must be listed with its licence in `brand/music/music.json`. Music ducks under the voices and fades in and out.
- **Quality checks:** size, 30 fps, H.264 + AAC, length, audio present and in sync, a full decode, no black frames, no clipping, lip movement in every spoken scene, the right voice for each character, subtitles, and every scene rendered. A Reel that fails a check shows why and cannot be approved.

Only what changes is redone: editing a line re-records that line and re-renders that scene; a camera, prop or animation change re-renders one scene; transitions, subtitles, music and sound effects only re-assemble the Reel. Productions are saved in `output/productions/<id>/`; earlier scene renders and voice takes stay on disk.

`KISHTARA_PRODUCTION_E2E=1 npm test` renders a real Reel through Blender.
