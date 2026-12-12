# pi-trace

Zero-dependency local trace viewer for the [pi](https://pi.dev) coding agent.

Records every LLM call and tool call of a session — the exact messages the model saw, what it said, how long each step took, tokens and cost — and shows it in one page in your browser. Built for the moment you think *"why did the agent do that?"*.

![screenshot](docs/screenshot.png)

## Install

```
pi install https://github.com/JoeyAssistant/pi-trace
```

then run `/reload` in pi. No clone, no build, no npm packages. (Equivalent: `pi install git:github.com/JoeyAssistant/pi-trace`. To try it once without saving: `pi -e https://github.com/JoeyAssistant/pi-trace`.)

> Agents: you already have everything you need — run the command above, then tell the user to run `/reload`. You do not need to clone the repository or read any other file.

If `git clone` over HTTPS to github.com is slow on your network, retry: pi re-attempts a failed package install on the next start or `/reload`.

## Use

| Command | What it does |
|---|---|
| `/trace` | Open the viewer for the current session in your browser |
| `/trace show` | Print the viewer URL for the current session without opening a browser (starts the server if needed) |
| `/trace off` / `/trace on` | Stop / resume recording (persisted across sessions) |
| `/trace stop` | Stop the viewer server |

In the page: `Space` pauses/resumes auto-refresh, `R` refreshes now, hover any ⓘ for a metric definition. Click **‹ sessions** in the header to switch to another recorded session. The page polls every second while the agent is running, every 15 s when idle, and not at all while the tab is hidden.

## What you see

- **Summary cards** — wall time, LLM time, tool time, tokens in/out with cache hit rate, peak context relative to the model window, cost, errors.
- **Timeline** — one row per user turn. Lane 1: LLM calls (light = time to first token, dark = generation). Lane 2: tool calls (green = ok, red = error). Click any bar to jump to it.
- **Conversation flow** — in the order it happened: user message → thinking → response → tool calls with their results → next LLM call. Every step is expandable.
- **Context sent to the model** — the exact messages of each call, with only the messages that are new or removed since the previous call highlighted. Compaction shows up as `−N removed`; prompt changes show up as a system patch.

## Configuration

All via environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PI_TRACE` | `1` | `0` disables recording entirely |
| `PI_TRACE_DIR` | `~/.pi/traces` | Where the `.jsonl` files go |
| `PI_TRACE_PORT` | `8787` | Viewer port |
| `PI_TRACE_HOST` | `127.0.0.1` | `0.0.0.0` to allow other machines on the network |
| `PI_TRACE_TOKEN` | – | If set, every request must carry `?k=<token>` |
| `PI_TRACE_IDLE_MIN` | `30` | Auto-close the viewer server after N minutes without requests (`0` = never) |

## Privacy

Trace files contain everything the model saw: your prompts, file contents read by tools, command output. Treat `~/.pi/traces` accordingly — don't commit it, don't sync it, delete it when you no longer need it (`rm ~/.pi/traces/*.jsonl`).

The viewer server binds to localhost only and has no authentication. If you expose it with `PI_TRACE_HOST=0.0.0.0`, set `PI_TRACE_TOKEN` as well.

## How it works

Two files, no dependencies. `extensions/trace/index.ts` subscribes to pi's extension events and appends one JSON line per event; messages are deduplicated by content hash so long sessions don't grow quadratically. `/trace` starts a small static HTTP server inside the pi process and opens the page, which fetches the JSONL and renders it. The server is `unref()`'d so it never keeps pi alive, and it closes itself after 30 idle minutes.

## License

MIT
