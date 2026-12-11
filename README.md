# KISHTARA Marketing OS

An AI marketing department. You talk to a CMO agent. It plans the work, gives tasks to 17 specialist agents, and brings anything meant for the outside world to you for approval.

## Run it

Needs Node 24 or newer.

```sh
npm install
ant auth login   # or put ANTHROPIC_API_KEY=... in a .env file
npm start        # http://localhost:4200
```

Install `ant` on a Mac with `brew install anthropics/tap/ant`. Claude API usage is billed to your Claude Console account.

Add a client, fill in its Brand Brain, then tell the CMO what marketing should achieve.

## What it does not do yet

- Nothing is connected to social media, ad, email, CRM or analytics accounts. Approved work is ready to use, and a person has to publish or send it.
- The Graphic Designer and Video Producer write briefs and scripts. They do not make images or videos.
- There is no login. The app only accepts connections from your own computer, so do not host it publicly as it is.

## How it works

| Path | Purpose |
|---|---|
| `prompts/cmo.md` | The CMO's master prompt |
| `prompts/runtime.md` | Tells the CMO what this version can and cannot do |
| `src/agents.ts` | The 17 specialists and their rules |
| `src/cmo.ts` | The CMO loop, its tools and the spending limits |
| `src/specialist.ts` | Runs one task and checks the deliverable |
| `src/store.ts` | SQLite storage, limited to one client at a time |
| `src/server.ts`, `public/index.html` | Local web server and dashboard |

These rules are enforced in code, so they do not depend on the model following its prompt:

- Publishing, ad and email work always goes to the approval queue. No agent has a tool that can approve it.
- A task is completed only when a real deliverable has been returned.
- Each client's data is stored and read separately.
- The audit log can only be added to.
- One message can start at most 25 tasks and 40 CMO steps.

Client data is stored in `data/`, which git ignores.

## Develop

```sh
npm test
npm run typecheck
```

The tests use a scripted model, so they cost nothing.
