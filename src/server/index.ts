import { connect } from "cloudflare:sockets";

const TWITCH_CLIENT_ID = "72kd34yj96880e5xzgnxncsh7ogfpl";
const IRC_HOST = "irc.chat.twitch.tv";
const IRC_PORT = 6697;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const commandPattern = /^\s*(![a-z0-9_]{1,25})(?=\s|$)/i;

function parseTags(line) {
  if (!line.startsWith("@")) return { tags: {}, rest: line };
  const split = line.indexOf(" ");
  if (split < 0) return { tags: {}, rest: line };
  const tags = {};
  for (const pair of line.slice(1, split).split(";")) {
    const equals = pair.indexOf("=");
    const key = equals < 0 ? pair : pair.slice(0, equals);
    const raw = equals < 0 ? "" : pair.slice(equals + 1);
    tags[key] = raw.replace(/\\([snr:\\])/g, (_match, escaped) => ({
      s: " ", n: "\n", r: "\r", ":": ";", "\\": "\\",
    })[escaped]);
  }
  return { tags, rest: line.slice(split + 1) };
}

function parsePrivmsg(line) {
  const { tags, rest } = parseTags(line);
  const match = /^:([^! ]+)!\S+ PRIVMSG #([a-z0-9_]+) :(.*)$/i.exec(rest);
  if (!match) return null;
  return { tags, sender: match[1].toLowerCase(), channel: match[2].toLowerCase(), text: match[3] };
}

function parseClearChat(line, username) {
  const { tags, rest } = parseTags(line);
  const match = /^:\S+ CLEARCHAT #([a-z0-9_]+)(?: :(\S+))?$/i.exec(rest);
  if (!match || !match[2] || match[2].toLowerCase() !== username.toLowerCase()) return null;
  return { channel: match[1].toLowerCase(), duration: Number(tags["ban-duration"]) || null };
}

function mentionsUser(text, username) {
  if (!username) return false;
  const escaped = username.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])@?${escaped}(?![a-z0-9_])`, "i").test(text);
}

function formatDuration(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} minutes`;
  return `${Math.ceil(seconds / 3600)} hours`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readWithTimeout(reader, timeoutMs) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Twitch IRC idle timeout; reconnecting.")), timeoutMs);
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class Chat {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.runPromise = null;
    this.status = "Starting";
    this.lastError = "";
    this.lastMessageAt = null;
    this.sentTimes = new Map();
    this.lastLiveCheck = new Map();
    this.tracker = { votes: new Map(), recentBangs: new Map() };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({
        status: this.status,
        lastMessageAt: this.lastMessageAt,
        uptimeModel: "Cloudflare Durable Object + outbound Twitch IRC TLS",
      });
    }
    if (url.pathname !== "/ensure") return new Response("Not found", { status: 404 });
    this.ensureRunning();
    return Response.json({ ok: true, status: this.status });
  }

  channels() {
    return String(this.env.CHANNELS || "").split(",")
      .map((channel) => channel.trim().toLowerCase())
      .filter((channel) => /^[a-z0-9_]{1,25}$/.test(channel));
  }

  ensureRunning() {
    if (this.runPromise) return;
    if (!this.env.TWITCH_REFRESH_TOKEN || !this.env.TWITCH_CLIENT_SECRET) {
      this.status = "Not configured";
      this.lastError = "Set TWITCH_REFRESH_TOKEN and TWITCH_CLIENT_SECRET secrets.";
      return;
    }
    this.runPromise = this.runForever().catch((error) => {
      this.lastError = String(error?.message || error);
      this.status = "Disconnected; scheduled check will retry";
      console.error("Twitch bot stopped unexpectedly", error);
    }).finally(() => {
      this.runPromise = null;
    });
  }

  async runForever() {
    while (true) {
      try {
        await this.runConnection();
        throw new Error("Twitch IRC connection closed.");
      } catch (error) {
        this.lastError = String(error?.message || error);
        this.status = "Disconnected; reconnecting";
        console.error("Twitch IRC connection error", error);
        await sleep(5000);
      }
    }
  }

  async getAuth() {
    let auth = await this.ctx.storage.get("twitchAuth");
    if (!auth) {
      if (!this.env.TWITCH_REFRESH_TOKEN || !this.env.TWITCH_CLIENT_SECRET) {
        throw new Error("Set TWITCH_REFRESH_TOKEN and TWITCH_CLIENT_SECRET secrets before starting.");
      }
      auth = { refreshToken: this.env.TWITCH_REFRESH_TOKEN, accessToken: "", expiresAt: 0 };
    }
    if (!auth.accessToken || auth.expiresAt <= Date.now() + 300_000) {
      auth = await this.refreshAuth(auth);
    }
    return auth;
  }

  async refreshAuth(auth) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: auth.refreshToken,
      client_id: TWITCH_CLIENT_ID,
      client_secret: this.env.TWITCH_CLIENT_SECRET,
    });
    const response = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const payload = await response.json();
    if (!response.ok || !payload.access_token || !payload.refresh_token) {
      throw new Error(`Twitch token refresh failed (${response.status}): ${payload.message || payload.error || "unknown error"}`);
    }
    const next = {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: Date.now() + Number(payload.expires_in || 0) * 1000,
    };
    await this.ctx.storage.put("twitchAuth", next);
    return next;
  }

  async runConnection() {
    const username = String(this.env.TWITCH_USERNAME || "").trim().toLowerCase();
    const channels = this.channels();
    if (!/^[a-z0-9_]{1,25}$/.test(username)) throw new Error("TWITCH_USERNAME is missing or invalid.");
    if (!channels.length) throw new Error("CHANNELS is empty.");

    const savedSentTimes = await this.ctx.storage.get("sentTimes");
    if (savedSentTimes && this.sentTimes.size === 0) {
      this.sentTimes = new Map(Object.entries(savedSentTimes).map(([channel, timestamp]) => [channel, Number(timestamp)]));
    }

    const auth = await this.getAuth();
    const socket = connect({ hostname: IRC_HOST, port: IRC_PORT }, { secureTransport: "on", allowHalfOpen: true });
    await socket.opened;
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    this.currentWriter = writer;
    let buffer = "";
    let joined = false;
    this.status = "Connecting to Twitch IRC";

    const send = async (line) => writer.write(encoder.encode(`${line}\r\n`));
    await send(`PASS oauth:${auth.accessToken}`);
    await send(`NICK ${username}`);
    await send("CAP REQ :twitch.tv/tags twitch.tv/commands");

    try {
      while (true) {
        const { value, done } = await readWithTimeout(reader, 8 * 60 * 1000);
        if (done) throw new Error("Twitch IRC socket ended.");
        buffer += decoder.decode(value, { stream: true });
        while (buffer.includes("\r\n")) {
          const end = buffer.indexOf("\r\n");
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (line.startsWith("PING ")) {
            await send(`PONG ${line.slice(5)}`);
            continue;
          }
          if (/Login authentication failed|Improperly formatted auth/i.test(line)) {
            throw new Error("Twitch rejected the bot login; reconnect the Twitch account.");
          }
          if (!joined && / 001 /.test(line)) {
            for (const channel of channels) await send(`JOIN #${channel}`);
            joined = true;
            this.status = `Connected; watching ${channels.length} Twitch channels`;
            this.lastError = "";
          }
          await this.handleLine(line, username, auth.accessToken);
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* socket already closed */ }
      try { await writer.close(); } catch { /* socket already closed */ }
      try { await socket.close(); } catch { /* socket already closed */ }
      this.currentWriter = null;
    }
  }

  async handleLine(line, username, accessToken) {
    const clear = parseClearChat(line, username);
    if (clear) {
      const when = new Date().toISOString();
      const who = `A moderator in #${clear.channel} (your Twitch account: ${username}; Twitch IRC does not reveal the moderator's name)`;
      if (clear.duration !== null) {
        const detail = `You were timed out in #${clear.channel} for ${formatDuration(clear.duration)}.`;
        await this.setSentTime(clear.channel, Date.now() + Math.max(clear.duration, 1) * 1000);
        await this.alert("TIMEOUT", detail, who, when);
      } else {
        await this.alert("BAN", `You were banned in #${clear.channel}.`, who, when);
      }
    }

    const message = parsePrivmsg(line);
    if (!message || !this.channels().includes(message.channel)) return;
    this.lastMessageAt = new Date().toISOString();
    const { channel, sender, text, tags } = message;
    if (sender !== username && tags["reply-parent-user-login"]?.toLowerCase() === username) {
      const preview = text.trim().replace(/\s+/g, " ").slice(0, 180);
      await this.alert("REPLY", `${sender} replied to your message in #${channel}: ${preview}`, `${sender} in #${channel}`);
    }
    if (sender !== username && mentionsUser(text, username)) {
      const preview = text.trim().replace(/\s+/g, " ").slice(0, 180);
      await this.alert("PING", `${sender} mentioned you in #${channel}: ${preview}`, `${sender} in #${channel}`);
    }

    const now = Date.now();
    if (text.trimStart().startsWith("!")) {
      const activity = this.tracker.recentBangs.get(channel) || new Map();
      activity.set(sender, now);
      this.tracker.recentBangs.set(channel, activity);
    }
    const match = commandPattern.exec(text);
    if (!match) return;
    const command = match[1].toLowerCase();
    if (command === "!giveaway" || command === "!giveaways") return;

    const channelVotes = this.tracker.votes.get(channel) || new Map();
    const votes = channelVotes.get(command) || new Map();
    votes.set(sender, now);
    channelVotes.set(command, votes);
    this.tracker.votes.set(channel, channelVotes);
    const cutoff = now - 120_000;
    for (const [voteCommand, users] of channelVotes) {
      for (const [user, seenAt] of users) if (seenAt < cutoff) users.delete(user);
      if (!users.size) channelVotes.delete(voteCommand);
    }
    const leading = [...channelVotes.entries()].sort((a, b) => b[1].size - a[1].size)[0];
    if (!leading) return;
    const [leadingCommand, voters] = leading;
    const recent = this.recentBangCount(channel, now);
    if (voters.size < 5 || recent < 3) return;

    const cooldown = Math.max(10, Math.min(86400, Number(this.env.COOLDOWN_SECONDS) || 240)) * 1000;
    if (now - (this.sentTimes.get(channel) || 0) < cooldown) return;
    if (now - (this.lastLiveCheck.get(channel) || 0) < 30_000) return;
    this.lastLiveCheck.set(channel, now);
    const currentAuth = await this.getAuth();
    if (!await this.channelIsLive(channel, currentAuth.accessToken)) return;

    const outbound = `${leadingCommand} blicksy`;
    const socket = this.currentWriter;
    if (!socket) return;
    await socket.write(encoder.encode(`PRIVMSG #${channel} :${outbound}\r\n`));
    await this.setSentTime(channel, now);
    this.tracker.votes.delete(channel);
    this.tracker.recentBangs.delete(channel);
    console.log(`Sent ${outbound} to #${channel}; voters=${voters.size}; recentBang=${recent}`);
  }

  recentBangCount(channel, now) {
    const activity = this.tracker.recentBangs.get(channel);
    if (!activity) return 0;
    for (const [user, seenAt] of activity) if (seenAt < now - 60_000) activity.delete(user);
    if (!activity.size) this.tracker.recentBangs.delete(channel);
    return activity.size;
  }

  async setSentTime(channel, timestamp) {
    this.sentTimes.set(channel, timestamp);
    await this.ctx.storage.put("sentTimes", Object.fromEntries(this.sentTimes));
  }

  async channelIsLive(channel, accessToken) {
    try {
      const response = await fetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(channel)}`, {
        headers: {
          "Client-ID": TWITCH_CLIENT_ID,
          Authorization: `Bearer ${accessToken}`,
        },
      });
      if (!response.ok) return false;
      const payload = await response.json();
      return Array.isArray(payload.data) && payload.data.length > 0;
    } catch (error) {
      console.error("Live status check failed", error);
      return false;
    }
  }

  async alert(kind, detail, who = "", when = new Date().toISOString()) {
    console.log(JSON.stringify({ kind, detail, who, when }));
    const url = this.env.DISCORD_WEBHOOK_URL;
    if (!url) return;
    let mention = String(this.env.DISCORD_MENTION || "").trim();
    if (mention && /^\d+$/.test(mention)) mention = `<@${mention}>`;
    const prefix = mention ? `${mention} ` : "";
    for (let i = 1; i <= 3; i++) {
      try {
        await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: `${prefix}🔔 Twitch alert ${i}/3 — ${kind}\nWhat happened: ${detail}\nWho: ${who || "Twitch chat"}\nWhen: ${when}`.slice(0, 2000),
            username: "Twitch Giveaway Helper",
            allowed_mentions: { parse: ["users", "roles", "everyone"] },
          }),
        });
      } catch (error) {
        console.error("Discord alert failed", error);
      }
      if (i < 3) await sleep(1000);
    }
  }
}

const dashboardHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Twitch Giveaway Helper</title>
<style>body{margin:0;background:#101018;color:#f7f5ff;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}.card{width:min(680px,calc(100% - 32px));padding:32px;border:1px solid #363344;border-radius:20px;background:#1a1924;box-sizing:border-box}h1{margin:0 0 8px;font-size:clamp(28px,6vw,42px)}p{color:#c3bfd1}.status{display:flex;align-items:center;gap:12px;margin:28px 0 18px;font-size:22px}.dot{width:12px;height:12px;border-radius:50%;background:#999}.dot.on{background:#45d483;box-shadow:0 0 16px #45d483}dl{display:grid;grid-template-columns:1fr 2fr;gap:12px;border-top:1px solid #363344;padding-top:20px}dt{color:#aaa4ba}dd{margin:0;overflow-wrap:anywhere}button{background:#8c6bff;color:white;border:0;border-radius:10px;padding:12px 18px;font-weight:700;cursor:pointer}small{color:#9e98af}</style></head>
<body><main class="card"><h1>Twitch Giveaway Helper</h1><p>Hosted by Cloudflare. This status page stays available while your PC is off.</p><div class="status"><span id="dot" class="dot"></span><strong id="status">Checking bot…</strong></div><dl><dt>Last Twitch message</dt><dd id="last">—</dd><dt>Runtime</dt><dd>Cloudflare Durable Object</dd></dl><p><button id="refresh">Refresh status</button></p><small id="updated"></small></main>
<script>async function refresh(){const status=document.getElementById('status'),dot=document.getElementById('dot');try{const r=await fetch('/health',{cache:'no-store'});if(!r.ok)throw new Error('HTTP '+r.status);const s=await r.json();status.textContent=s.status||'Unknown';dot.classList.toggle('on',String(s.status||'').startsWith('Connected'));document.getElementById('last').textContent=s.lastMessageAt?new Date(s.lastMessageAt).toLocaleString():'No message yet';document.getElementById('updated').textContent='Updated '+new Date().toLocaleTimeString()}catch(e){status.textContent='Unavailable: '+e.message;dot.classList.remove('on')}}document.getElementById('refresh').addEventListener('click',refresh);refresh();setInterval(refresh,15000);</script></body></html>`;

export default {
  async scheduled(_event, env, ctx) {
    const id = env.Chat.idFromName("single-twitch-bot");
    const stub = env.Chat.get(id);
    ctx.waitUntil(stub.fetch("https://bot.internal/ensure"));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response(dashboardHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/health") {
      const id = env.Chat.idFromName("single-twitch-bot");
      const stub = env.Chat.get(id);
      await stub.fetch("https://bot.internal/ensure");
      return stub.fetch("https://bot.internal/health");
    }
    return new Response("Not found", { status: 404 });
  },
};
