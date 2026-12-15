# thatchatapp

Two-person throwaway chat. Server-side password, image paste, chat wiped when either person leaves, full backup kept on the server.

While the chat tab is open, the other person's new messages can raise a desktop notification if you click **Enable desktop alerts** (browser permission required; HTTPS or localhost). Alerts are skipped while you are already looking at the tab.

## Run locally
    npm install
    CHAT_PASSWORD=your-long-password node server.js      # Windows PowerShell: $env:CHAT_PASSWORD="..."; node server.js
Open http://localhost:3000 in two browsers.

## Share it for lab use
Quick: `cloudflared tunnel --url http://localhost:3000` (or ngrok) gives you a public https link.
Hosted: deploy to Render/Railway/Fly as a Node web service. Set env vars CHAT_PASSWORD and NODE_ENV=production.

## Backups
Each chat is saved to backup/<timestamp>-<id>/ (chat.jsonl + images/). These are never served over HTTP.
On hosts with an ephemeral disk, attach a persistent volume and set BACKUP_DIR to it.
