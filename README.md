# Agent Council

A desktop app where several AI agents plan, argue, check each other's work and get tasks done. They run on free cloud GPUs first (NVIDIA Build, Google Gemini, Groq, OpenRouter, Cerebras), switch to the next service when one hits its free limit, and fall back to your own GPU through Ollama when the cloud is used up. Tick **🔒 Private** for any task that must stay on your PC.

## Ways the agents work

| Mode | Who takes part | Good for |
|---|---|---|
| **Auto** (default) | The front-desk **Assistant** (fast model) reads all your instructions. Easy task: it answers itself. Hard task: it escalates to Deep, Team, Debate or Review, which run on the **strongest model available** | Everyday use |
| **Direct** | One Assistant on a fast model, every tool | Quick questions and follow-ups |
| **Deep** | One Expert on the strongest model available | Hard reasoning, analysis, long writing |
| **Team** | Planner splits the job → Researcher / Coder / Writer / Analyst each do a step → Reviewer checks → Planner writes the final answer | Multi-part jobs: "research X, compare it, save a report" |
| **Debate** | Advocate, Skeptic, Pragmatist (and Outsider) argue over 1–4 rounds → Judge decides | Decisions and "should we…?" questions |
| **Review loop** | Maker does the task → Critic finds problems → Maker fixes them, until the Critic says APPROVED | Getting one piece of work right: code, a letter, a spreadsheet script |

Follow-up messages remember the last 3 tasks in the session. **New session** clears that (long-term memory stays).

## The brain

Open it with the **🧠 Brain** button. Everything is stored as plain JSON in the app's data folder (**Open brain folder** shows where), on your PC only.

| Part | What it does | How it fills up |
|---|---|---|
| **Long-term memory** | Facts, preferences and a log of past tasks, kept between sessions | After each task the **Memory Keeper** saves what's worth knowing next time. Agents can also use the `remember` tool, and you can add, edit or delete anything |
| **Knowledge base** | Your own documents (PDF, Word, Excel, CSV, text, HTML), split into parts and indexed for search | **+ Add documents**. Agents search it with `search_knowledge`, and the best-matching passages are handed to them automatically |
| **Lessons** | Rules the agents follow on similar tasks | Rate a final answer 👍 or 👎 and say what to change; the **Coach** turns it into lessons. You can add your own too |

Before each task the brain recalls the relevant memories, lessons and document passages and gives them to every agent. The chat shows what it recalled ("🧠 Brain recalled…"), and what it saved afterwards.

**Search model.** Meaning-based search uses a small embedding model:
```
ollama pull nomic-embed-text
```
It's about 270 MB and runs alongside your main model. Without it the brain falls back to keyword search, which still works but misses rewordings ("lamb shipping cost" won't find "mutton freight rate"). If you change the search model, click **Re-index everything**.

If the brain recalls too much or too little, the score limits are in `src/brain/index.js` (search for `minSem`).

## What the agents can do

- **Read / write files**, only inside the workspace folder you choose (they can't get out of it)
- **Search the web** (DuckDuckGo, no key needed) and **open web pages**
- **Run code** (Python, JavaScript, Bash) in the workspace. A window shows you the code and you click **Run it** or **Don't run**, unless you turn on "Run code without asking"

Each tool can be switched off in the left panel.

## Where the thinking happens: cloud GPUs first, then your PC

Every agent asks for either a **fast** model (easy work, the front-desk Assistant, memory upkeep) or a **power** model (escalated work). The left panel lists the order they're tried in.

1. **Cloud services, top to bottom.** For power work the strongest cloud model goes first.
2. When a service answers "rate limited", "daily limit reached", "out of credits", errors or doesn't reply within 60 seconds, it **cools down** (from 1 minute to a few hours, depending on the reason) and the next one takes over mid-task. The agent's card shows the switch.
3. When every cloud option is cooling down or missing a key, **this PC's** Ollama models are used.

**Setting up the free services** (☁ Manage cloud GPUs): click **Get a free key**, sign up, paste the key, **Save key**. The app loads that service's models and suggests a fast and a power model; change them if you like, then **Test**. Use ↑ ↓ to change the order. Keys are encrypted with your operating system's keychain.

| Service | Runs on | Free allowance (changes often, check their site) |
|---|---|---|
| NVIDIA Build | NVIDIA DGX Cloud GPUs | Free API access to many open models, rate-limited |
| Google Gemini | Google's servers | Daily limits per model; free-tier data may be used by Google to improve its products |
| Groq | Groq LPU chips | Per-minute and per-day limits per model |
| OpenRouter | Various providers | Only `:free` models are listed, so nothing is charged |
| Cerebras | Cerebras chips | Daily allowance |
| **Claude (Anthropic)** | Anthropic | **Paid** per use with prepaid Claude Console credits; daily spending cap built in (see below) |
| Custom | Anything OpenAI-compatible | e.g. a rented GPU server or another PC running Ollama (`http://IP:11434/v1`) |

**Claude.** Claude is set up out of the box with **Opus 5.5** as its power model (strength 10) and **Haiku 5.5** as its fast model. Because it has the top strength, **hard tasks go to Claude first**; easy tasks and the brain's upkeep use the free services first, since Claude is last in the list. To switch it on: create a key at platform.claude.com (API keys), add credits in the Claude Console, paste the key in ☁ Manage cloud GPUs. API use is billed separately from a Claude.ai subscription.

- **Daily spending cap** (default US$2): when the estimated spend for the day reaches it, Claude pauses until the next day (UTC) and the free services take over. The estimate uses token counts and Anthropic's published prices; check the Claude Console for actual billing. One request can go slightly past the cap.
- Spend today and this month show in the left panel, in the Claude card, and on each agent that used Claude.
- For the very hardest work you can pick **claude-fable-5-2** as the power model (about twice Opus's price).

**Why not Google Colab?** Colab's free tier doesn't allow running a model there as a server for another app (its rules ban remote proxies and bypassing the notebook to use a separate interface), and such sessions get shut down. The services above are designed for exactly this use.

**Privacy.** With cloud services on, your task text and any memories and document passages the agents use are sent to them. Tick **🔒 Private (this PC only)** next to Run for anything sensitive; the brain's upkeep for that task stays local too. The brain's search model (`nomic-embed-text`) always runs on your PC.

## Setup (Linux, Windows or macOS)

1. **Install Ollama**: https://ollama.com/download
   Linux: `curl -fsSL https://ollama.com/install.sh | sh`
2. **Download a model that can use tools.** For a 16 GB graphics card (RTX 5060 Ti 16GB):
   ```
   ollama pull qwen3:14b      # best all-rounder at this size, supports tools
   ollama pull qwen3:8b       # for 8 GB graphics cards (e.g. RTX 5060), or faster workers
   ollama pull nomic-embed-text   # the brain's search model
   ```
   Other models with tool support work too, such as `llama3.1:8b` or `mistral-small`. Models without tool support can still debate, but can't use files, search or code.
3. **Install Node.js 20 or newer**: https://nodejs.org
4. In this folder:
   ```
   npm install
   npm start
   ```
5. In the app: add at least one free cloud key (☁ Manage cloud GPUs), pick this PC's **Power model** as the fallback, click **Choose folder** for the workspace (make a new empty folder, e.g. `~/agent-workspace`), type a task, press Enter.

## Tips

- **On this PC, use one model for both power and fast** ("Same as power model") unless you have VRAM to spare; switching models costs seconds each time.
- **Strength (1–10)** next to each cloud model decides which is "strongest" for escalated work. It's guessed from the model name; set it yourself if the guess is off.
- **↻** next to Manage cloud GPUs clears all cool-downs, e.g. after a daily limit resets.
- **Context size** (Advanced) defaults to 16,384 tokens. Raise it for long documents if your VRAM allows; lower it if runs are slow.
- **Better search:** DuckDuckGo sometimes blocks automated searches. If results come back empty, run your own SearXNG (`docker run -d -p 8888:8080 searxng/searxng`, then turn on JSON output in its settings) and put `http://localhost:8888` in Advanced → SearXNG URL.
- **Thinking models** (qwen3, deepseek-r1): tick "Show model thinking" to watch them reason. It's slower.
- **Save transcript** writes the whole conversation, tool calls included, to a Markdown file.

## Safety

- File tools refuse any path outside the workspace, including through symlinks.
- Code runs as your user account, in the workspace folder, with a time limit (30 s by default). Code could still touch other files on your PC if it tried, so read it before clicking **Run it**, and keep "Run code without asking" off unless the workspace is a throwaway folder.
- Web pages the agents read can contain text trying to steer them. Treat answers that came from the web like any web content.
- The Memory Keeper only saves what the model decides is worth keeping. Check the Memories tab now and then and delete anything wrong: a wrong memory gets repeated in every later task.
- Documents you add are copied into the brain as text. Delete a document there to remove it from the agents' reach.

## Project layout

```
main.js              Electron main process: window, settings, runs tasks
preload.js           Safe bridge between the window and main process
src/ollama.js        Streaming client for Ollama's /api/chat (this PC)
src/providers/       Cloud services: presets, OpenAI-format client, native Claude client, and the Router (order, cool-downs, fail-over, spending caps)
src/tools.js         File, web and code tools + workspace sandbox
src/agent.js         One agent: think → call tools → read results → answer
src/orchestrator.js  Auto (Assistant + escalation), Direct, Deep, Team, Debate and Review loop
src/brain/index.js   Memory, knowledge base, lessons, Memory Keeper and Coach
src/brain/embed.js   Embedding search + keyword fallback
src/brain/extract.js Reading PDF, Word, Excel and text files
renderer/            The interface (HTML, CSS, JS)
test/mock-run.js     Runs every mode, the brain and cloud fail-over against fake servers (npm test)
```

## Ideas for later

- Add your own specialist roles in `SPECIALISTS` in `src/orchestrator.js` (e.g. an "imports" agent with a prompt about shipping and customs)
- Run independent steps in parallel if you have the VRAM for two models
- Package as an installer with `electron-builder`
