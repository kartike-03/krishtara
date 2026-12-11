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
4. **Publish by hand** each day. Make the visual from the visual brief and its layout preview, work through the checklist, copy the caption, then mark it as published.
5. **Growth:** enter your follower count and the numbers from Instagram Insights, then write the weekly report. Next week's plan uses it.

The CMO tab is for everything else, such as campaigns, bios and strategy questions.

## Visual identity

The colours, fonts and design rules are in the Brand Brain under *Brand guidelines and visual identity*, and every agent works from them. There are seven templates: educational carousel, AI marketing tips, AI tools comparison, build-in-public, Reel cover, quote or insight, and tutorial. They are shown at the bottom of the Brand Brain tab.

- The agent picks a template. Code then adds the exact size, HEX colours, fonts, margins and logo placement to the brief.
- To change a colour, edit its line in the guidelines, such as `Deep burgundy: #3A0E0F`. All briefs and previews follow.
- Fonts and layout are set in `src/visual.ts`. If you change the fonts, change them in both places.
- The previews show the words in the template. Diagrams, photos and recordings described in the brief still have to be added.
- Fonts are Playfair Display and Inter, both under the SIL Open Font License (see `brand/fonts/`).

## Cost

- The model runs through the Claude Code app on your computer, within your plan's usage limits. No API key is needed, and API keys in your environment are not passed on.
- A week of content normally takes 5 to 9 model calls. Nothing runs on a schedule or in the background.
- If usage credits are turned on for your Claude account, use beyond your plan's limit can cost money. Check this at https://claude.ai/settings/usage.
- `KISHTARA_MODEL=sonnet npm start` uses a lighter model, which makes your plan last longer.

Using your own subscription this way is for your own use. Before KISHTARA is offered to other people, it must move to the Claude API: set `KISHTARA_ENGINE=api` and provide API credentials. That is billed per use and is never chosen automatically.

## What it does not do

- It does not connect to Instagram. Publishing and entering results are manual.
- It writes scripts and creative briefs. It does not make finished images or videos.
- It does not promise follower growth. Reports use only the numbers you enter.
- It has no login and only accepts connections from your own computer, so do not host it publicly as it is.

## How it works

| Path | Purpose |
|---|---|
| `brand/kishtara.json` | Starting facts for the Brand Brain, used once when the database is empty |
| `brand/logo.png`, `brand/logo-mark.png`, `brand/fonts/` | The original logo, the square K cut from it, and the brand fonts |
| `src/visual.ts` | The Instagram templates, visual specs and previews |
| `prompts/` | The CMO's master prompt, and what this version can do |
| `src/instagram.ts` | The weekly content workflow, growth numbers and reports |
| `src/cmo.ts` | The CMO chat, its tools and the limits per message |
| `src/agents.ts`, `src/specialist.ts` | The 17 specialists, and running one task |
| `src/claude-code.ts` | Runs the model through Claude Code |
| `src/llm.ts` | The optional Claude API connection |
| `src/store.ts` | SQLite storage, separated by client |
| `src/server.ts`, `public/index.html` | Local web server and dashboard |

Enforced in code, whatever the model says:

- Only a person can approve content or mark it as published. No agent has a tool for either.
- A task is completed only when a real deliverable has been returned.
- The model gets no file or shell access, and none of your computer's Claude Code plugins or connectors.
- The activity log can only be added to.

Your data is stored in `data/`, which git ignores. Back up that folder if you want to keep it safe.

## Develop

```sh
npm test            # uses a scripted model, so it does not touch your plan
npm run typecheck
```
