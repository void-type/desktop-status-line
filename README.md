# desktop-status-line

A Claude Code mod that puts a compact status line under the message box in the Claude desktop app.

```
Session name  🤖 1 | #12 ✓ | 20% | $2.58 | $0.53
```

| Part | Meaning |
| --- | --- |
| Session name | Click to copy it. |
| 🤖 | Agents used, with `▶` for those running. Click for details. |
| `#12 ✓` | The branch's pull request and its checks. Click to open it. |
| `%` | Context used. Yellow from 50%, red from 75%. |
| Prices | Session cost, then the last turn's cost. |

PR status needs `gh`, installed and signed in.

## Install

In the desktop app, click **+** next to the message box, then **Plugins**, then **Add marketplace**. Enter `void-type/desktop-status-line`, then choose **Add plugin**.

From a terminal session:

```
/plugin install desktop-status-line --marketplace void-type/desktop-status-line
```

From a shell:

```
claude plugin install desktop-status-line --marketplace void-type/desktop-status-line
```

This repository is private. The PC needs a GitHub sign-in that can read it (`gh auth login`, then `gh auth setup-git`).

## Develop

Clone the repository, then point Claude Code at the clone in `.claude/settings.json`:

```json
"env": {
  "CLAUDE_CODE_PLUGIN_DIRS": "~/path/to/desktop-status-line"
}
```

Use this or the install above, not both.

```
claude plugin validate .
claude plugin test .
```
