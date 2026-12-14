# Agent Council

A desktop app where several AI agents plan, argue, check each other's work and get tasks done, all running locally on your PC through Ollama. Nothing leaves your machine except the web searches and pages the agents choose to open.

## Three ways the agents work

| Mode | Who takes part | Good for |
|---|---|---|
| **Team** | Planner splits the job → Researcher / Coder / Writer / Analyst each do a step → Reviewer checks → Planner writes the final answer | Multi-part jobs: "research X, compare it, save a report" |
| **Debate** | Advocate, Skeptic, Pragmatist (and Outsider) argue over 1–4 rounds → Judge decides | Decisions and "should we…?" questions |
| **Review loop** | Maker does the task → Critic finds problems → Maker fixes them, until the Critic says APPROVED | Getting one piece of work right: code, a letter, a spreadsheet script |

Follow-up messages remember the last 3 tasks in the session. **New session** clears that.

## What the agents can do

- **Read / write files**, only inside the workspace folder you choose (they can't get out of it)
- **Search the web** (DuckDuckGo, no key needed) and **open web pages**
- **Run code** (Python, JavaScript, Bash) in the workspace. A window shows you the code and you click **Run it** or **Don't run**, unless you turn on "Run code without asking"

Each tool can be switched off in the left panel.

## Setup (Linux, Windows or macOS)

1. **Install Ollama**: https://ollama.com/download
   Linux: `curl -fsSL https://ollama.com/install.sh | sh`
2. **Download a model that can use tools.** For a 16 GB graphics card (RTX 5060 Ti 16GB):
   ```
   ollama pull qwen3:14b      # best all-rounder at this size, supports tools
   ollama pull qwen3:8b       # faster, for workers if you want speed
   ```
   Other models with tool support work too, such as `llama3.1:8b` or `mistral-small`. Models without tool support can still debate, but can't use files, search or code.
3. **Install Node.js 20 or newer**: https://nodejs.org
4. In this folder:
   ```
   npm install
   npm start
   ```
5. In the app: pick a **Lead model**, click **Choose folder** for the workspace (make a new empty folder, e.g. `~/agent-workspace`), type a task, press Enter.

## Tips

- **Same model for lead and workers is fastest on one GPU.** Two different 14B models won't both fit in 16 GB, so Ollama keeps swapping them in and out.
- **Context size** (Advanced) defaults to 16,384 tokens. Raise it for long documents if your VRAM allows; lower it if runs are slow.
- **Better search:** DuckDuckGo sometimes blocks automated searches. If results come back empty, run your own SearXNG (`docker run -d -p 8888:8080 searxng/searxng`, then turn on JSON output in its settings) and put `http://localhost:8888` in Advanced → SearXNG URL.
- **Thinking models** (qwen3, deepseek-r1): tick "Show model thinking" to watch them reason. It's slower.
- **Save transcript** writes the whole conversation, tool calls included, to a Markdown file.

## Safety

- File tools refuse any path outside the workspace, including through symlinks.
- Code runs as your user account, in the workspace folder, with a time limit (30 s by default). Code could still touch other files on your PC if it tried, so read it before clicking **Run it**, and keep "Run code without asking" off unless the workspace is a throwaway folder.
- Web pages the agents read can contain text trying to steer them. Treat answers that came from the web like any web content.

## Project layout

```
main.js              Electron main process: window, settings, runs tasks
preload.js           Safe bridge between the window and main process
src/ollama.js        Streaming client for Ollama's /api/chat
src/tools.js         File, web and code tools + workspace sandbox
src/agent.js         One agent: think → call tools → read results → answer
src/orchestrator.js  Team, Debate and Review loop modes
renderer/            The interface (HTML, CSS, JS)
test/mock-run.js     Runs all three modes against a fake Ollama (npm test)
```

## Ideas for later

- Add your own specialist roles in `SPECIALISTS` in `src/orchestrator.js` (e.g. an "imports" agent with a prompt about shipping and customs)
- Run independent steps in parallel if you have the VRAM for two models
- Package as an installer with `electron-builder`
