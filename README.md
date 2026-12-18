# Vault Dashboards

A local-first dashboard for [Obsidian](https://obsidian.md): AI token usage, GitHub activity, your PC, and your home server in five interactive views. A small Rust collector writes plain JSON files on your own machine; the plugin renders them. No telemetry and no extra cloud service.

The collector runs on **Linux** (it reads `/proc` and `/sys`). The plugin also works on your other devices, where it shows the synced data. **The interface is in French.**

## Views

Open the dashboard with **Ctrl+Space** (command **Ouvrir le Hub**) and switch views with **1**–**5**:

| # | View | What it shows |
|---|------|---------------|
| 1 | **Vue d'ensemble** (overview) | Key figures from the other views, system state, AI tools over 7 days, points that need attention (low battery, full disk, stopped guest, collector not responding), next GitHub issues, most used models |
| 2 | **Usage IA** (AI usage) | Output, input and cache tokens, and replies, per day, model, tool and project. Prompts and conversations for Gemini. Filter by period and model |
| 3 | **GitHub & Retours** (GitHub and feedback) | Per account: repositories, open issues, open pull requests, issues labelled `next-session`, contributions over 12 months. Optionally, feedback documents and open tasks from your "Next" notes, with checkboxes to tick them off in the note |
| 4 | **Périphériques** (devices) | This PC only: CPU, memory, disk, temperature, GPU, screens, audio, batteries, network links, USB devices, keyboards and mice. Optional PipeWire audio controls: volume, mute and default device, through `wpctl` |
| 5 | **Serveur** (server) | Proxmox nodes, containers, VMs and storage, plus the devices of your Tailscale network |

AI usage is read from the local logs of Claude Code, Qwen Code, Gemini (Antigravity CLI) and optional extra JSONL sources (`[[extra_jsonl_sources]]` in `config.toml`). Herdr activity is shown too when its local files exist. A tool that is not installed is marked as unavailable.

## Architecture

```
┌───────────────┐  every run (2 min)     ┌──────────────────┐
│   collector   │ ─────────────────────▶ │ fast-local.json  │   this device only (.stignore)
│ (Rust binary  │                        └────────┬─────────┘
│  on a timer)  │  at most every 15 min  ┌────────┴─────────┐
│               │ ─────────────────────▶ │ slow-<host>.json │ ── synced ──▶ your other devices
└───────────────┘  only if data changed  └────────┬─────────┘
                                                  │ file events + periodic read
                                         ┌────────▼─────────┐
                                         │ Obsidian plugin  │
                                         └──────────────────┘
```

The collector writes two files into `data_dir`:

- **`fast-local.json`**: PC, devices, server and Herdr. Rewritten on every run.
- **`slow-<host>.json`**: AI usage and GitHub, one file per computer. Timer runs recompute it at most every 15 minutes and write it only when its content changed. `vault-dashboards --slow` recomputes it now.

The collector never scans your vault. Only the plugin reads notes, and only in the folders you choose in its settings.

### Privacy

- The collector, the JSON files and the plugin all run on your own devices. No analytics, no telemetry.
- Remote access is limited to the GitHub API (through `gh`) and your Proxmox node (through `ssh`, only if configured).
- **`slow-*.json` holds private data in plain text**: names of private repositories, issue and pull request titles, project folder names and AI usage. Your sync tool copies it to every device that shares the vault. Never publish these files.
- **`fast-local.json` is not excluded from sync automatically.** It holds the names of your computer, devices, server guests and Tailscale machines. With Syncthing, add this line yourself to `.stignore` at the root of the synced folder, on each device:

  ```
  fast-local.json
  ```

  With another sync tool, use its own exclusion list.

## Quick Start

Run every command from the root of this repository.

### 1. Build the collector

You need a recent stable Rust toolchain (edition 2024).

```bash
cargo build --release --locked --manifest-path collector/Cargo.toml
install -Dm755 collector/target/release/vault-dashboards ~/.local/bin/vault-dashboards
```

### 2. Configure

```bash
mkdir -p ~/.config/vault-dashboards
cp collector/config.example.toml ~/.config/vault-dashboards/config.toml
```

Edit `~/.config/vault-dashboards/config.toml`. It has four keys:

| Key | Required | Meaning |
|-----|----------|---------|
| `data_dir` | yes | Folder that receives the JSON files, inside your vault. Absolute path, or starting with `~/` |
| `pve_ssh_host` | no | SSH host or alias of a Proxmox node. Empty: the Proxmox section is off |
| `github_accounts` | no | GitHub logins to show, each logged in to `gh`. Empty: every account logged in to `gh` |
| `[[extra_jsonl_sources]]` | no | Other AI tools to count: a `name` and a `dir` of `YYYY-MM.jsonl` files. Format in `config.example.toml` |

Set the `VAULT_DASHBOARDS_CONFIG` environment variable to use another file.

Before the first run, exclude `fast-local.json` from sync (see [Privacy](#privacy)).

### 3. Run on a timer

Run the collector once by hand to check the configuration, then enable the timer:

```bash
~/.local/bin/vault-dashboards
mkdir -p ~/.config/systemd/user
cp deploy/vault-dashboards.service deploy/vault-dashboards.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now vault-dashboards.timer
```

The collector then runs every 2 minutes while your user session is active. Missed runs are not replayed.

### 4. Install the plugin

```bash
./scripts/install-plugin.sh /path/to/vault
```

The script copies `manifest.json`, `main.js` and `styles.css` into `<vault>/.obsidian/plugins/vault-dashboards/`. Run it again after a `git pull` to upgrade; your plugin settings (`data.json`) are kept.

### 5. Enable it in Obsidian

1. Settings → **Community plugins** → enable **Vault Dashboards**.
2. In the plugin settings, set **Dossier des données** to the `data_dir` folder, as a path relative to the vault (default: `dashboards/data`).
3. Press **Ctrl+Space**, or run **Ouvrir le Hub** from the command palette.

The other settings are optional: collector program, folder of "Next" notes, feedback folders, and refresh interval.

### Optional tools

Each tool feeds one part of the dashboard. Without it, that part is shown as unavailable or left out; the rest still works.

| Tool | Used for |
|------|----------|
| `gh` (logged in) | GitHub view |
| `sqlite3` | Gemini (Antigravity CLI) usage |
| `hyprctl` | Screens (Hyprland only) |
| `wpctl` | Audio list and controls (PipeWire with WirePlumber) |
| `lsusb` | USB devices |
| `nvidia-smi` | NVIDIA GPU |
| `tailscale` | Tailscale devices |
| `ssh` | Proxmox; needs a key that works without a prompt |

## Usage

These keys work while the Hub is the active tab and you are not typing in a field:

| Action | Shortcut |
|--------|----------|
| Open the dashboard (anywhere in Obsidian) | **Ctrl+Space** |
| Switch view | **1**–**5** |
| Refresh | **r**, or the refresh button (**Actualiser**) |
| Search (GitHub and server views) | **/** |

On a computer with the collector, refresh runs it. In the AI and GitHub views it also recomputes the slow file. On other devices, refresh reads the files again.

To show a summary inside a note, add a `vault-dashboard` code block with `overview`, `ai`, `github`, `devices` or `server`:

````markdown
```vault-dashboard
overview
```
````

## Troubleshooting

**The views are empty.**
Check that **Dossier des données** matches `data_dir`, then check the timer and run the collector by hand:

```bash
systemctl --user list-timers 'vault-dashboards*'
~/.local/bin/vault-dashboards --slow
journalctl --user -u vault-dashboards.service -n 50
```

**The devices and server views are empty on another device.**
This is expected: they come from `fast-local.json`, which stays on the computer that wrote it.

**The AI or GitHub data has an old date.**
The header shows the last *change*, not the last check. Press **r** in that view to recompute now.

**The plugin is not in the list.**
Run `./scripts/install-plugin.sh /path/to/vault` again (it reports a wrong vault path), then restart Obsidian.

## License

[MIT](LICENSE)
