---
name: x-use
description: Browserless X (Twitter) CLI and SDK for AI agents. Use to read timelines, search, fetch tweets by URL, check notifications on demand, and publish tweets/threads/replies without Chrome or Puppeteer.
---

# x-use (Agent X Use)

Fast, browserless X (Twitter) automation over pure HTTPS (`api.x.com` + `x.com` GraphQL) with a built-in **safety circuit breaker** and **persistent rate limiter**.

## Authentication & Cookie Security

Provide one of:
- **Encrypted vault (Recommended):**
  ```bash
  export X_USE_KEY="your-strong-passphrase"
  xuse setup --cookies ./cookies.json --encrypt
  # Delete plaintext ./cookies.json afterward; vault is stored at ~/.x-use/cookies.vault (0600)
  ```
- **Plaintext cookies file (owner-only `chmod 600`):** `X_COOKIES_PATH=/path/to/cookies.json` or `--cookies`
- **Direct tokens:** `X_AUTH_TOKEN` + `X_CT0` environment variables

Optional proxy:
- `X_PROXY_URL=socks5h://127.0.0.1:10808` (or `--proxy <url>`)

## Safety Circuit Breaker & Rate Limiter (Mandatory)

- **Persistent Rate Limiter (`~/.x-use/rate_limit.json`):** Every request is logged on disk (`0600`) with an incrementing `eventId` and ISO timestamp.
  - Window caps: max **50 reads / 15m** (`3–6s` jittered gap), max **15 writes / 60m** (`15–30s` jittered gap).
  - If given multiple tasks (e.g., 10 tasks), **execute them discretely with delays**, never in a parallel burst.
  - In `--json` or non-TTY mode, `--strict` is active by default so pacing gaps exit with code **4** and `{"ok":false,"halt":false,"pacingWait":true,"waitSeconds":N}` instead of blocking. If you receive `pacingWait: true`, wait `waitSeconds` seconds and retry the exact same command **once at most**.
  - Thread duration note: `xuse thread` spaces writes by 15–30s internally to complete the confirmed thread cleanly, so multi-tweet threads can take a few minutes (allow a higher command timeout instead of assuming it hung).
  - Check remaining budget anytime with `xuse limits --json`.
- **Safety Circuit Breaker (`~/.x-use/circuit_breaker.json`):** Trips immediately on `401`/`403`/`429` or account-restriction GraphQL errors, or after **2 consecutive errors**, blocking all further requests.
- **Exit Codes & Agent Halt Rule:**
  - `0` = success, `1` = general error, `2` = rate-limit quota exhausted (`halt: true`), `3` = circuit breaker tripped (`halt: true`), `4` = short pacing wait (`halt: false`, `pacingWait: true`).
  - If `--json` returns `"halt": true` (`"circuitBreakerTripped": true` or `"rateLimitExceeded": true`), you MUST **STOP immediately**, NEVER retry or bypass, and report the exact `error` (and `retryAfterSeconds` if present) to the user.
  - **NEVER** inspect, edit, or delete `~/.x-use/` state files by hand. Resetting the breaker is done only through the CLI, and an agent may do it only with the user's explicit order/approval for that reset, via `xuse reset-breaker --yes --reason "<why>"` — never silently, never speculatively, and only after the cause is fixed and verified (e.g. the tunnel is back up). The reset is recorded in the breaker state (`lastReset: { at, by: "agent --yes", reason }`). Without `--yes`, non-TTY/`--json` resets are still refused. The same agent path exists for rate limits: an agent may reset them only with the user's explicit order/approval for that reset, via `xuse reset-limits --yes --reason "<why>"` — never silently, never speculatively, and only after the cause is fixed and verified. That reset is recorded in the rate-limit state (`lastReset: { at, by: "agent --yes", reason }`) and shown by `xuse limits`.
  - **Write Confirmation Rule:** Read operations are safe for autonomous execution; write operations (`tweet`, `reply`, `thread`, `like`, `retweet`, `delete`, `update-profile`, `avatar`, `banner`, `dm`) MUST only be executed with explicit user confirmation.
  ```bash
  xuse limits --json
  xuse breaker --json
  ```

## Security & Privacy

- **Explicit Credentials Only:** `x-use` never scans or reads browser profile directories. It only uses credentials explicitly supplied by the user (`--cookies`, `X_COOKIES_PATH`, `X_AUTH_TOKEN`+`X_CT0`, or the local `AES-256-GCM` vault `~/.x-use/cookies.vault` unlocked by `X_USE_KEY`).
- **Security Model Note:** The encrypted vault protects cookies at rest on disk against external readers, not against an agent running in the same environment where `X_USE_KEY` is already exported.
- **Strict Destination Isolation:** Credentials are only sent to `x.com` and `api.x.com` and are never logged or included in `--json` outputs.
- **No Background Polling:** Notification checks (`xuse badges`, `xuse notifications`) are strictly on-demand; no background timer loops are started.
- **Unofficial API Risk:** `x-use` uses X's unofficial web/GraphQL API; excessive or automated usage may still trigger X account restrictions.

## Agent CLI Commands (Always pass `--json`)

### Read & Discovery (`api.x.com` `x-web` GraphQL)
```bash
# Verify session & proxy
xuse check --json

# Fetch public profile metadata
xuse profile <username> --json

# Search tweets
xuse search "query" 20 --json

# Fetch user's original tweets or reposts
xuse tweets <username> 20 --json
xuse reposts <username> 20 --json

# Read a single tweet by full URL or numeric ID (extracts text, author, stats, links)
xuse read https://x.com/user/status/1234567890 --json

# Fetch a whole thread: the post, the chain it replies to, and all replies under it (oldest first)
xuse conversation https://x.com/user/status/1234567890 --json
xuse conversation 1234567890 50 --json

# Fetch Home timeline (TL) or Explore feed
xuse home 20 --json
xuse explore 20 --json

# Search autocomplete suggestions
xuse suggest "keyword" --json
```

### On-Demand Notifications (No Timer Polling)
```bash
# Check ~100B unread counter before querying full notifications
xuse badges --json

# Fetch notifications only when unread > 0
xuse notifications 20 --json
```

### Write Actions (Require explicit user confirmation; never auto-retried)
```bash
xuse tweet "Hello from x-use" --json
xuse reply <tweet_id> "Reply text" --json
xuse thread ./thread.json --json
xuse like <tweet_id> --json
xuse retweet <tweet_id> --json
xuse delete <tweet_id> --json
```

### Profile Editing (Require explicit user confirmation; never auto-retried)
```bash
# Change display name, bio, location and/or website. Only the fields you
# pass are changed; the rest stay as they are. An explicitly empty
# --bio / --location / --url clears that field.
xuse update-profile --name "میوز فارسی" --bio "New bio" --json
xuse update-profile --location "Tehran" --json

# Change profile photo / banner from a local image file.
xuse avatar ./photo.jpg --json
xuse banner ./banner.jpg --json
```
How it works: profile edits use X's 1.1 REST endpoints on the web client's own `x.com/i/api/1.1/` path (`account/update_profile.json`, `account/update_profile_image.json`, `account/update_profile_banner.json`) with the same cookie session as tweets — no GraphQL mutation, no queryId to go stale, no OAuth. Each command is one POST, so it counts toward the 15 writes / 60 min budget and the 15–30 s write pacing like any other write. A network drop mid-write is ambiguous exactly like a tweet: verify on X before repeating.
Limits (enforced before any request, so a bad value never spends write budget): name ≤ 50 chars (non-empty); bio ≤ 160 chars and no `<`, `>` or `&` (X rejects them with error code 120); location ≤ 30 chars; website ≤ 100 chars. Avatar: `.jpg` `.jpeg` `.png` `.gif` under 700 KB (X scales images wider than 400 px down; animated GIFs become a static first frame). Banner: `.jpg` `.jpeg` `.png` `.gif` under 5 MB (1500x500 recommended). The banner endpoint answers 200 with an empty body on success.

### Direct Messages
```bash
# Read the DM inbox (conversations with participants + latest message, newest first)
xuse dms [n] --json

# Send a direct message (recipient: screen name with/without @, or numeric user id)
xuse dm <username> "Hello" --json
```
How it works: DMs use X's 1.1 DM endpoints on the web client's own `x.com/i/api/1.1/` path (`dm/inbox_initial_state.json` for reads, `dm/new2.json` for sends) with the same cookie session as tweets — no GraphQL mutation, no queryId to go stale. Sending is one POST, so it counts toward the 15 writes / 60 min budget and the 15–30 s write pacing like any other write, and is never auto-retried. `dm` resolves a screen name to a user id, reuses the existing 1:1 conversation when one exists, and otherwise creates it via `recipient_ids`. DM text is limited to 10000 chars (enforced before any request). Note: X only allows DMs to users who follow you or have open DMs; a refusal comes back as an API error.

### Media Upload (No post until you attach it to a tweet)
```bash
# Upload only — prints mediaId, type, category; nothing is posted
xuse upload ./photo.jpg --json

# Attach media to a tweet/reply (repeat --media, max 4 files)
xuse tweet "Caption here" --media ./photo.jpg --media ./clip.mp4 --json
xuse reply <tweet_id> "Reply text" --media ./photo.jpg --json

# Two-step flow (avoids the pacing gap between upload and post — one-shot
# --media uploads and posts ~3s apart, which trips the 15–30s pacing guard):
xuse upload ./photo.jpg --json   # prints mediaId, nothing is posted
# wait 15–30s, then attach the already-uploaded id (repeatable, max 4 total with --media):
xuse tweet "Caption here" --media-id <mediaId> --json
xuse reply <tweet_id> "Reply text" --media-id <mediaId> --json

# Quote a tweet (added 2026-12-07): --quote <tweetId> attaches the quoted
# tweet via CreateTweet `attachment_url`. The `attachment: {quote_tweet_id}`
# shape is silently ignored by the endpoint — do not use it. Works with
# --media-id for photos:
xuse tweet "Comment here" --quote <tweetId> --media-id <mediaId> --json
```
Limits: images ≤ 5 MB (`.jpg .jpeg .png .webp`), GIFs ≤ 15 MB, videos ≤ 512 MB (`.mp4 .mov`). Each upload step counts as a write (15 / 60 min budget, 15–30 s pacing), so a large video can exhaust the write budget mid-upload — nothing is published in that case; retry the upload later. Uploaded media that is never attached simply expires.
