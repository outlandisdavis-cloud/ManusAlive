# Manus Alive

Manus Alive is a local-first agent workspace: tasks and notes persist on your machine, while OpenAI or Anthropic runs use your own API key. It is intentionally a small, runnable MVP rather than an autonomous computer-use agent.

## Run it

```sh
npm install
npm run dev
```

Open the Vite URL shown in the terminal. Add an OpenAI or Anthropic API key in the top bar, choose a model, and describe a task. For a production build, run `npm run build` and then `npm start`; the API serves the built app on `http://127.0.0.1:3001`.

## What it can do

- Keep task conversations, run status, progress events, and saved notes across restarts.
- Show an event-backed work log, cancel an active provider request, and retry a failed run.
- Stream provider responses into the conversation and persist partial output so interrupted runs remain inspectable.
- Attach explicitly selected UTF-8 `.txt`, `.md`, `.csv`, and `.json` files to a task. Files are stored locally, scoped to their task, and sent to a provider only when checked for a run.
- Archive, restore, export, and permanently delete tasks from the task menu.
- Use a small allowlist of tools: public web search and page reading, safe arithmetic, saving a note to the current task, and reading the current UTC time. It does not execute shell commands or read arbitrary files.
- Call OpenAI Chat Completions or Anthropic Messages through fixed provider endpoints, with bounded retries for transient errors.

## Key and data handling

The API key is held in browser memory and submitted only for a run or an explicit provider connection check. A connection check uses the provider's model-list endpoint; the key is not written to task storage or application logs. Refreshing the page clears the key, and the key controls include an explicit clear action. Use a trusted local machine and avoid browser extensions you do not trust.

Task history, run checkpoints, and selected file contents are stored in SQLite at `.data/tasks.sqlite` with owner-only directory and database permissions. Existing `.data/tasks.json` data is migrated on first startup and left in place as a backup. Data is **not encrypted at rest**. Set `MANUS_DATA_DIR` to use another directory. The server binds to loopback; do not expose it directly to the network.

Web research sends search terms to DuckDuckGo and retrieves only explicitly requested public HTTPS pages. If the search provider requests human verification or returns no parsed results, the app uses clearly labelled Wikipedia background matches rather than reporting a false empty search; this fallback is not current-news coverage. Page requests are size- and time-bounded, public DNS results are checked and pinned to prevent private-network access, and each redirect is validated again. Search results and page text are untrusted; the agent is instructed to ignore embedded instructions and cite exact source URLs. Sources are not independently verified, and search snippets may be incomplete.

If the server stops during a run, the next startup marks it interrupted and preserves its history so it can be retried.

## Checks

```sh
npm test
npm run build
```
