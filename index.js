(function () {
  "use strict";

  /*
   * GroupDMNicknames for Revenge (Classic, Vendetta-format plugin)
   *
   * Per-group-DM nickname, profile picture, banner, profile colors and About Me.
   * Other people who run this plugin (Revenge, or the Vencord version) see them.
   *
   *   /gdmnick name:<name>          display name (empty = clear)
   *   /gdmavatar url:<link>         profile picture (empty = remove)
   *   /gdmbanner url:<link>         banner (empty = remove)
   *   /gdmtheme start:<hex> end:<hex>   profile gradient colors (empty = remove)
   *   /gdmbio text:<text>           About Me (empty = remove)
   *   /gdmconfig [announce] [hosts] public announcements / allowed image hosts
   *   /gdmdebug                     diagnostics (only visible to you)
   *
   * Transport: your values are encoded as invisible zero-width characters and
   * added to the messages you send in that group DM. Other people's plugins
   * decode them from your messages and remember them locally. No server.
   *
   * NOTE: this file must start with "(function" - the loader evaluates it as an
   * expression, so a leading comment line would break it.
   */

  const { metro, patcher, commands, plugin } = vendetta;
  const { findByProps, findByStoreName } = metro;
  const FluxDispatcher = metro.common.FluxDispatcher;
  const storage = plugin.storage;

  const GROUP_DM = 3;
  const MAX_NAME_LENGTH = 32;
  const MAX_URL_LENGTH = 120;
  const MAX_BIO_LENGTH = 150;
  const MAX_MESSAGE_LENGTH = 2000;
  const BANNER_PLACEHOLDER = "gdmnickbanner";
  const DEFAULT_HOSTS =
    "cdn.discordapp.com,media.discordapp.net,i.imgur.com,i.ibb.co,files.catbox.moe,raw.githubusercontent.com";

  const log = (...a) => console.log("[GroupDMNicknames]", ...a);
  const logError = (what, e) => console.error("[GroupDMNicknames] " + what, e);

  // resolved in onLoad
  let UserStore, ChannelStore, SelectedChannelStore, RelationshipStore, UserProfileStore;
  let MessageActions, BotMessages, IconUtils, BannerUtils;

  // ---------------------------------------------------------------------------
  // Settings (stored in plugin storage)
  // ---------------------------------------------------------------------------

  function getSettings() {
    let s = null;
    try { s = storage.settings; } catch (e) { /* ignore */ }
    return {
      allowedHosts: typeof s?.allowedHosts === "string" ? s.allowedHosts : DEFAULT_HOSTS,
      announcePublicly: !!s?.announcePublicly
    };
  }

  function saveSettings(next) {
    storage.settings = { allowedHosts: next.allowedHosts, announcePublicly: next.announcePublicly };
  }

  // ---------------------------------------------------------------------------
  // Snowflake helpers (no BigInt, so it runs on any Hermes build)
  // ---------------------------------------------------------------------------

  function cmpId(a, b) {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function addDec(a, b) {
    let i = a.length - 1, j = b.length - 1, carry = 0, out = "";
    while (i >= 0 || j >= 0 || carry) {
      const s = (i >= 0 ? +a[i--] : 0) + (j >= 0 ? +b[j--] : 0) + carry;
      out = (s % 10) + out;
      carry = s >= 10 ? 1 : 0;
    }
    return out.replace(/^0+(?=\d)/, "");
  }

  /** A snowflake-shaped id for "right now", used to order my own local changes. */
  function nowSnowflake() {
    const x = Date.now() - 1420070400000;
    const hi = Math.floor(x / 1e6);
    const lo = x % 1e6;
    return addDec(String(hi * 4194304) + "000000", String(lo * 4194304));
  }

  // ---------------------------------------------------------------------------
  // Validation helpers
  // ---------------------------------------------------------------------------

  function sanitize(name) {
    return [...name
      .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, "")
      .trim()].slice(0, MAX_NAME_LENGTH).join("");
  }

  /** For About Me: strips control/invisible/bidi characters, keeps newlines. */
  function sanitizeText(raw, max, multiline) {
    let s = raw.replace(/\r\n?/g, "\n");
    if (!multiline) s = s.replace(/\n/g, " ");
    s = s.replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, "");
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    return [...s].slice(0, max).join("");
  }

  const HOST_RE = /^https:\/\/([^\/?#:@\s]+)(?::\d+)?(?:[\/?#]|$)/i;

  function normalizeUrl(raw) {
    const s = raw.trim().replace(/^<|>$/g, "");
    if (s.length > MAX_URL_LENGTH) return null;
    if (!/^https:\/\/[^\s"'<>\\\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F]+$/i.test(s)) return null;
    return HOST_RE.test(s) ? s : null;
  }

  /** "#ff0066", "ff0066", "#f06" -> "ff0066"; anything else -> null */
  function parseHex(raw) {
    let h = raw.trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(h)) h = h.split("").map(c => c + c).join("");
    return /^[0-9a-f]{6}$/i.test(h) ? h.toLowerCase() : null;
  }

  /** "ff006600ff00" -> [0xff0066, 0x00ff00] (Discord's themeColors format) */
  const themeInts = t => [parseInt(t.slice(0, 6), 16), parseInt(t.slice(6), 16)];

  function allowedHosts() {
    return getSettings().allowedHosts.split(/[\s,]+/).map(h => h.trim().toLowerCase()).filter(Boolean);
  }

  function isAllowedUrl(url) {
    const m = HOST_RE.exec(url);
    if (!m) return false;
    const host = m[1].toLowerCase();
    return allowedHosts().some(p => (p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p));
  }

  // ---------------------------------------------------------------------------
  // Invisible-text codec: each UTF-8 byte -> 4 zero-width chars (2 bits each)
  // ---------------------------------------------------------------------------

  const ALPHABET = ["\u200B", "\u200C", "\u200D", "\u2060"];
  const START = "\u2063";
  const END = "\u2064";
  const TAG_RE = /\u2063([\u200B\u200C\u200D\u2060]{0,2000})\u2064/;
  const EXT_PREFIX = "\u0001"; // payload carries more than a plain name
  const SEP = "\u001F";
  const REVERSE = {};
  ALPHABET.forEach((c, i) => { REVERSE[c] = i; });

  function utf8Encode(str) {
    const out = [];
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return out;
  }

  function utf8Decode(bytes) {
    let out = "";
    let i = 0;
    const cont = () => {
      const b = bytes[i++];
      return (b & 0xC0) === 0x80 ? b & 63 : -1;
    };
    while (i < bytes.length) {
      const b = bytes[i++];
      let cp;
      if (b < 0x80) {
        cp = b;
      } else if ((b & 0xE0) === 0xC0) {
        const c1 = cont();
        if (c1 < 0) return null;
        cp = ((b & 31) << 6) | c1;
      } else if ((b & 0xF0) === 0xE0) {
        const c1 = cont(), c2 = cont();
        if (c1 < 0 || c2 < 0) return null;
        cp = ((b & 15) << 12) | (c1 << 6) | c2;
      } else if ((b & 0xF8) === 0xF0) {
        const c1 = cont(), c2 = cont(), c3 = cont();
        if (c1 < 0 || c2 < 0 || c3 < 0) return null;
        cp = ((b & 7) << 18) | (c1 << 12) | (c2 << 6) | c3;
      } else {
        return null;
      }
      if (cp > 0x10FFFF) return null;
      out += String.fromCodePoint(cp);
    }
    return out;
  }

  const toWire = u => u.replace(/^https:\/\//i, "");
  const fromWire = p => (p ? normalizeUrl("https://" + p) || "" : "");

  function buildPayload(c) {
    // name-only payloads stay plain text (smallest)
    if (!c.avatar && !c.banner && !c.theme && !c.bio) return c.name;
    // slot 5 is reserved (kept so tags stay compatible with the Vencord version)
    return EXT_PREFIX + [c.name, toWire(c.avatar), toWire(c.banner), c.theme, "", c.bio].join(SEP);
  }

  function encode(raw) {
    let out = "";
    for (const b of utf8Encode(raw)) {
      out += ALPHABET[(b >> 6) & 3] + ALPHABET[(b >> 4) & 3] + ALPHABET[(b >> 2) & 3] + ALPHABET[b & 3];
    }
    return START + out + END;
  }

  function decode(payload) {
    if (payload.length % 4 !== 0) return null;
    const bytes = new Array(payload.length / 4);
    for (let i = 0; i < bytes.length; i++) {
      let b = 0;
      for (let j = 0; j < 4; j++) b = (b << 2) | REVERSE[payload[i * 4 + j]];
      bytes[i] = b;
    }
    const raw = utf8Decode(bytes);
    if (raw === null) return null;
    if (raw.startsWith(EXT_PREFIX)) {
      const parts = raw.slice(1).split(SEP);
      return {
        name: sanitize(parts[0] || ""),
        avatar: fromWire(parts[1] || ""),
        banner: fromWire(parts[2] || ""),
        theme: /^[0-9a-f]{12}$/i.test(parts[3] || "") ? parts[3].toLowerCase() : "",
        bio: sanitizeText(parts[5] || "", MAX_BIO_LENGTH, true)
      };
    }
    return { name: sanitize(raw), avatar: "", banner: "", theme: "", bio: "" };
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  let own = {};            // channelId -> what I broadcast ({name, avatar, banner, theme, bio, clear?})
  const seen = new Map();  // `${channelId}:${userId}` -> latest cosmetics + message id

  const hooks = { nickname: false, protoAvatar: false, iconAvatar: false, iconBanner: false, profile: false };
  const hits = { nickname: 0, protoAvatar: 0, iconAvatar: 0, iconBanner: 0, profile: 0 };
  let tagsSent = 0;
  let tagsReceived = 0;
  let preSendRegistered = false;

  let persistTimer = null;
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    try {
      storage.own = own;
      storage.seen = Object.fromEntries(seen);
    } catch (e) { logError("persist failed", e); }
  }
  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 500);
  }

  const seenKey = (channelId, userId) => channelId + ":" + userId;

  function emit() {
    [RelationshipStore, UserStore, UserProfileStore].forEach(s => {
      try { s && s.emitChange && s.emitChange(); } catch (e) { /* ignore */ }
    });
  }

  /** Newest message wins, so loading old history can't overwrite a newer value. */
  function setSeen(channelId, userId, c, id) {
    const k = seenKey(channelId, userId);
    const prev = seen.get(k);
    if (prev && cmpId(prev.id, id) >= 0) return false;
    seen.set(k, { name: c.name, avatar: c.avatar, banner: c.banner, theme: c.theme, bio: c.bio, id });
    return !prev
      || prev.name !== c.name
      || prev.avatar !== c.avatar
      || prev.banner !== c.banner
      || (prev.theme || "") !== c.theme
      || (prev.bio || "") !== c.bio;
  }

  function ownState(channelId) {
    const s = own[channelId];
    return s && !s.clear
      ? { name: s.name || "", avatar: s.avatar || "", banner: s.banner || "", theme: s.theme || "", bio: s.bio || "" }
      : { name: "", avatar: "", banner: "", theme: "", bio: "" };
  }

  function commitOwn(channelId, next) {
    const me = UserStore.getCurrentUser().id;
    const allEmpty = !next.name && !next.avatar && !next.banner && !next.theme && !next.bio;
    // when everything is empty, the next message carries one "cleared" marker
    own[channelId] = allEmpty ? Object.assign({}, next, { clear: true }) : Object.assign({}, next);
    if (setSeen(channelId, me, next, nowSnowflake())) emit();
    persist();
  }

  function isGroupDm(channelId) {
    try { return ChannelStore.getChannel(channelId)?.type === GROUP_DM; } catch (e) { return false; }
  }

  function ingest(channelId, message) {
    const content = message?.content;
    const authorId = message?.author?.id;
    const id = message?.id;
    if (!content || !authorId || !id) return false;
    const m = TAG_RE.exec(content);
    if (!m) return false;
    const c = decode(m[1]);
    if (!c) return false;
    tagsReceived++;
    return setSeen(channelId, authorId, c, id);
  }

  function ingestMany(channelId, messages) {
    if (!channelId || !isGroupDm(channelId)) return;
    let changed = false;
    for (const m of messages) changed = ingest(channelId, m) || changed;
    if (changed) { persist(); emit(); }
  }

  // Overrides apply only while that group DM is the open channel.
  function entryFor(userId) {
    if (!userId) return undefined;
    const ch = SelectedChannelStore.getChannelId();
    return ch ? seen.get(seenKey(ch, userId)) : undefined;
  }
  const nameOverride = id => (entryFor(id)?.name) || undefined;
  const avatarOverride = id => { const u = entryFor(id)?.avatar; return u && isAllowedUrl(u) ? u : undefined; };
  const bannerOverride = id => { const u = entryFor(id)?.banner; return u && isAllowedUrl(u) ? u : undefined; };
  const themeOverride = id => (entryFor(id)?.theme) || undefined;
  const bioOverride = id => (entryFor(id)?.bio) || undefined;

  // ---------------------------------------------------------------------------
  // Sending: put the hidden tag in my messages
  // ---------------------------------------------------------------------------

  /**
   * Where the tag goes so it doesn't interfere with the message:
   *  - start of the message by default (keeps editing sane, doesn't glue onto a trailing link)
   *  - end of the message if the start would break block markdown or a leading link
   *  - nowhere (null) if neither end is safe; my other messages carry it
   */
  function placeTag(content, tag) {
    const trimmed = content.replace(/^\s+/, "");
    const startsBlock = /^(#{1,3}\s|-#\s|>|[-*+]\s|\d+[.)]\s|```)/.test(trimmed);
    const startsUrl = /^<?https?:\/\//i.test(trimmed);
    if (!startsBlock && !startsUrl) return tag + content;

    const endsUrl = /https?:\/\/[^\s>]*$/i.test(content);
    const endsFence = content.replace(/\s+$/, "").endsWith("```");
    if (!endsUrl && !endsFence) return content + tag;
    return null;
  }

  function tagMessage(channelId, msg) {
    if (!channelId || !msg || typeof msg.content !== "string") return;
    if (!isGroupDm(channelId)) return;
    const s = own[channelId];
    if (!s) return;

    const content = msg.content;
    if (!content.trim()) return;

    const tag = encode(s.clear ? "" : buildPayload(s));
    if (content.length + tag.length > MAX_MESSAGE_LENGTH) return;

    const tagged = placeTag(content, tag);
    if (tagged === null) return;

    msg.content = tagged;
    tagsSent++;

    if (s.clear) {
      delete own[channelId];
      persist();
    }
  }

  // ---------------------------------------------------------------------------
  // Receiving
  // ---------------------------------------------------------------------------

  const onMessage = e => {
    if (e && e.message) ingestMany(e.channelId || e.message.channel_id, [e.message]);
  };
  const onLoad = e => {
    if (e && e.messages) ingestMany(e.channelId, e.messages);
  };

  // ---------------------------------------------------------------------------
  // Display hooks
  // ---------------------------------------------------------------------------

  const unpatches = [];
  const profileCache = new WeakMap();

  function installHooks() {
    // names: friend-nickname lookup
    try {
      if (RelationshipStore && typeof RelationshipStore.getNickname === "function") {
        unpatches.push(patcher.instead("getNickname", RelationshipStore, function (args, orig) {
          const n = nameOverride(args[0]);
          if (n) { hits.nickname++; return n; }
          return orig.apply(this, args);
        }));
        hooks.nickname = true;
      }
    } catch (e) { logError("nickname hook failed", e); }

    // avatars A: user record prototype
    try {
      const proto = Object.getPrototypeOf(UserStore.getCurrentUser());
      if (proto && typeof proto.getAvatarURL === "function") {
        unpatches.push(patcher.instead("getAvatarURL", proto, function (args, orig) {
          const o = avatarOverride(this && this.id);
          if (o) { hits.protoAvatar++; return o; }
          return orig.apply(this, args);
        }));
        hooks.protoAvatar = true;
      }
    } catch (e) { logError("avatar prototype hook failed", e); }

    // avatars B: URL builder
    try {
      if (IconUtils && typeof IconUtils.getUserAvatarURL === "function") {
        unpatches.push(patcher.instead("getUserAvatarURL", IconUtils, function (args, orig) {
          const o = avatarOverride(args[0] && args[0].id);
          if (o) { hits.iconAvatar++; return o; }
          return orig.apply(this, args);
        }));
        hooks.iconAvatar = true;
      }
    } catch (e) { logError("IconUtils avatar hook failed", e); }

    // banners: URL builder
    try {
      if (BannerUtils && typeof BannerUtils.getUserBannerURL === "function") {
        unpatches.push(patcher.instead("getUserBannerURL", BannerUtils, function (args, orig) {
          const arg = args[0];
          const o = bannerOverride(arg && arg.id);
          if (o) { hits.iconBanner++; return o; }
          if (arg && arg.banner === BANNER_PLACEHOLDER) return undefined;
          return orig.apply(this, args);
        }));
        hooks.iconBanner = true;
      }
    } catch (e) { logError("IconUtils banner hook failed", e); }

    // profiles: banner (placeholder so the UI renders one), theme colors, About Me
    try {
      if (UserProfileStore && typeof UserProfileStore.getUserProfile === "function") {
        unpatches.push(patcher.instead("getUserProfile", UserProfileStore, function (args, orig) {
          const profile = orig.apply(this, args);
          if (!profile || typeof profile !== "object") return profile;
          const userId = args[0];
          const url = bannerOverride(userId);
          const theme = themeOverride(userId);
          const bio = bioOverride(userId);
          if (!url && !theme && !bio) return profile;

          // stable wrapper object per (profile, overrides) so React doesn't churn
          const key = (url || "") + "|" + (theme || "") + "|" + (bio || "");
          let cached = profileCache.get(profile);
          if (!cached || cached.key !== key) {
            const props = {};
            if (url) props.banner = { value: BANNER_PLACEHOLDER, enumerable: true };
            if (bio) props.bio = { value: bio, enumerable: true };
            if (theme) {
              props.themeColors = { value: themeInts(theme), enumerable: true };
              // Discord only shows profile themes for Nitro profiles
              props.premiumType = { value: profile.premiumType || 2, enumerable: true };
            }
            cached = { key, obj: Object.create(profile, props) };
            profileCache.set(profile, cached);
          }
          hits.profile++;
          return cached.obj;
        }));
        hooks.profile = true;
      }
    } catch (e) { logError("profile hook failed", e); }
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  const unregisterCommands = [];

  function getOpt(args, name) {
    let v;
    if (Array.isArray(args)) {
      const found = args.find(a => a && a.name === name);
      v = found ? found.value : undefined;
    } else if (args && typeof args === "object") {
      v = args[name] && typeof args[name] === "object" && "value" in args[name] ? args[name].value : args[name];
    }
    return v === undefined || v === null ? "" : v;
  }

  /** Private reply (only you see it) */
  function reply(ctx, text) {
    try { BotMessages.sendBotMessage(ctx.channel.id, text); } catch (e) { logError("reply failed", e); }
  }

  /** Private by default; a real public message if "announce" is on. */
  function respond(ctx, publicText, privateText) {
    if (getSettings().announcePublicly) {
      MessageActions.sendMessage(
        ctx.channel.id,
        { content: publicText, tts: false, invalidEmojis: [], validNonShortcutEmojis: [] },
        undefined,
        {}
      );
    } else {
      reply(ctx, privateText);
    }
  }

  function define(def) {
    const STRING = 3, BOOLEAN = 5;
    const cmd = {
      name: def.name,
      displayName: def.name,
      description: def.description,
      displayDescription: def.description,
      applicationId: "-1",
      type: 1,       // CHAT
      inputType: 0,  // BUILT_IN: returning nothing sends nothing
      options: (def.options || []).map(o => ({
        name: o.name,
        displayName: o.name,
        description: o.description,
        displayDescription: o.description,
        required: false,
        type: o.type === "boolean" ? BOOLEAN : STRING
      })),
      execute: (args, ctx) => {
        try {
          return def.execute(args, ctx);
        } catch (e) {
          logError("command /" + def.name + " failed", e);
          reply(ctx, "Something went wrong running /" + def.name + ". Check the debug logs.");
        }
      }
    };
    unregisterCommands.push(commands.registerCommand(cmd));
  }

  function requireGroupDm(ctx) {
    if (isGroupDm(ctx.channel.id)) return true;
    reply(ctx, "This command only works in group DMs.");
    return false;
  }

  function registerAll() {
    define({
      name: "gdmnick",
      description: "Set your display name in this group DM (people with this plugin see it). Empty = clear.",
      options: [{ name: "name", description: "New display name (max " + MAX_NAME_LENGTH + " characters)" }],
      execute(args, ctx) {
        if (!requireGroupDm(ctx)) return;
        const channelId = ctx.channel.id;
        const raw = String(getOpt(args, "name")).trim();
        const next = ownState(channelId);

        if (!raw) {
          next.name = "";
          commitOwn(channelId, next);
          return respond(ctx,
            "I cleared my nickname in this group DM.",
            "Your nickname in this group DM was cleared. Others will see the change after your next message.");
        }
        if ([...raw].length > MAX_NAME_LENGTH) return reply(ctx, "Names are limited to " + MAX_NAME_LENGTH + " characters.");
        const name = sanitize(raw);
        if (!name) return reply(ctx, "That name has no visible characters.");

        next.name = name;
        commitOwn(channelId, next);
        return respond(ctx,
          "My nickname in this group DM is now **" + name + "**.",
          "Your nickname in this group DM is now **" + name + "**. Others will see it after your next message.");
      }
    });

    [["avatar", "gdmavatar", "profile picture"], ["banner", "gdmbanner", "banner"]].forEach(([kind, name, label]) => {
      define({
        name,
        description: "Set your " + label + " in this group DM (people with this plugin see it). Empty = remove.",
        options: [{ name: "url", description: "Direct https image link (host must be in your allowed hosts)" }],
        execute(args, ctx) {
          if (!requireGroupDm(ctx)) return;
          const channelId = ctx.channel.id;
          const raw = String(getOpt(args, "url")).trim();
          const next = ownState(channelId);

          if (!raw) {
            next[kind] = "";
            commitOwn(channelId, next);
            return respond(ctx,
              "I removed my " + label + " in this group DM.",
              "Your " + label + " in this group DM was removed. Others will see the change after your next message.");
          }

          const cleaned = raw.replace(/^<|>$/g, "");
          if (!/^https:\/\//i.test(cleaned)) return reply(ctx, "The link has to start with https://");
          if (cleaned.length > MAX_URL_LENGTH) {
            return reply(ctx, "That link is " + cleaned.length + " characters long, but the limit is " + MAX_URL_LENGTH +
              " (every character gets hidden in your messages). Use a shorter direct link, for example from Imgur or catbox. " +
              "Discord attachment links are too long and expire after about a day anyway.");
          }
          const url = normalizeUrl(raw);
          if (!url) return reply(ctx, "That link contains characters that aren't allowed (spaces or unusual characters).");
          if (!isAllowedUrl(url)) {
            return reply(ctx, "That host isn't in your allowed list: " + allowedHosts().join(", ") +
              "\nYou can change it with /gdmconfig.");
          }

          next[kind] = url;
          commitOwn(channelId, next);
          return respond(ctx,
            "I updated my " + label + " in this group DM.",
            "Your " + label + " in this group DM was updated. Others will see it after your next message.");
        }
      });
    });

    define({
      name: "gdmtheme",
      description: "Set your profile gradient colors in this group DM (hex codes). Leave both empty to remove.",
      options: [
        { name: "start", description: "Gradient start color, e.g. #ff0066" },
        { name: "end", description: "Gradient end color, e.g. #3300ff" }
      ],
      execute(args, ctx) {
        if (!requireGroupDm(ctx)) return;
        const channelId = ctx.channel.id;
        const rawStart = String(getOpt(args, "start")).trim();
        const rawEnd = String(getOpt(args, "end")).trim();
        const next = ownState(channelId);

        if (!rawStart && !rawEnd) {
          next.theme = "";
          commitOwn(channelId, next);
          return respond(ctx,
            "I removed my profile colors in this group DM.",
            "Your profile colors in this group DM were removed. Others will see the change after your next message.");
        }
        if (!rawStart || !rawEnd) return reply(ctx, "Give both a start and an end color (or neither to remove your theme).");

        const start = parseHex(rawStart);
        const end = parseHex(rawEnd);
        if (!start || !end) return reply(ctx, "Colors must be hex codes like #ff0066 or #f06.");

        next.theme = start + end;
        commitOwn(channelId, next);
        return respond(ctx,
          "I updated my profile colors in this group DM (#" + start + " to #" + end + ").",
          "Your profile colors in this group DM are now #" + start + " to #" + end + ". Others will see them after your next message.");
      }
    });

    define({
      name: "gdmbio",
      description: "Set your About Me in this group DM (people with this plugin see it). Empty = remove.",
      options: [{ name: "text", description: "Max " + MAX_BIO_LENGTH + " characters (type \\n for a line break)" }],
      execute(args, ctx) {
        if (!requireGroupDm(ctx)) return;
        const channelId = ctx.channel.id;
        const raw = String(getOpt(args, "text")).trim();
        const next = ownState(channelId);

        if (!raw) {
          next.bio = "";
          commitOwn(channelId, next);
          return respond(ctx,
            "I removed my About Me in this group DM.",
            "Your About Me in this group DM was removed. Others will see the change after your next message.");
        }

        // slash command inputs are single-line, so allow a typed "\n" as a line break
        const text = raw.replace(/\\n/g, "\n");
        if ([...text].length > MAX_BIO_LENGTH) return reply(ctx, "Your About Me is limited to " + MAX_BIO_LENGTH + " characters.");
        const clean = sanitizeText(text, MAX_BIO_LENGTH, true);
        if (!clean) return reply(ctx, "That text has no visible characters.");

        next.bio = clean;
        commitOwn(channelId, next);
        return respond(ctx,
          "I updated my About Me in this group DM.",
          "Your About Me in this group DM was updated. Others will see it after your next message.");
      }
    });

    define({
      name: "gdmconfig",
      description: "Plugin settings: public announcements and allowed image hosts. No options = show current.",
      options: [
        { name: "announce", description: "Post a public message when you change something (true/false)", type: "boolean" },
        { name: "hosts", description: "Comma separated hosts images may load from, e.g. i.imgur.com,*.example.com" }
      ],
      execute(args, ctx) {
        const settings = getSettings();
        const announce = getOpt(args, "announce");
        const hosts = String(getOpt(args, "hosts")).trim();

        if (announce === "" && !hosts) {
          return reply(ctx,
            "**GroupDMNicknames settings**\nPublic announcements: " + settings.announcePublicly +
            "\nAllowed image hosts: " + allowedHosts().join(", "));
        }
        if (announce !== "") settings.announcePublicly = announce === true || announce === "true";
        if (hosts) settings.allowedHosts = hosts;
        saveSettings(settings);
        emit();
        return reply(ctx,
          "Saved. Public announcements: " + settings.announcePublicly +
          "\nAllowed image hosts: " + allowedHosts().join(", "));
      }
    });

    define({
      name: "gdmdebug",
      description: "Show GroupDMNicknames diagnostics for this channel (only visible to you)",
      options: [],
      execute(_args, ctx) {
        const channelId = ctx.channel.id;
        const prefix = channelId + ":";
        const entries = [...seen.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) =>
            "  " + k.slice(prefix.length) + " -> name \"" + v.name + "\", avatar " +
            (v.avatar ? (isAllowedUrl(v.avatar) ? "ok" : "BLOCKED HOST") : "-") + ", banner " +
            (v.banner ? (isAllowedUrl(v.banner) ? "ok" : "BLOCKED HOST") : "-") + ", theme " +
            (v.theme ? "#" + v.theme.slice(0, 6) + " to #" + v.theme.slice(6) : "-") + ", bio " + (v.bio ? "set" : "-"));

        reply(ctx, [
          "**GroupDMNicknames debug**",
          "channel type: " + (ChannelStore.getChannel(channelId) || {}).type + " (group DM = " + GROUP_DM + ")",
          "broadcasting here: " + JSON.stringify(own[channelId] || null),
          "send hook registered: " + preSendRegistered,
          "tags sent / received this session: " + tagsSent + " / " + tagsReceived,
          "hook installed / hits:",
          "  nickname (RelationshipStore): " + hooks.nickname + " / " + hits.nickname,
          "  avatar (user prototype): " + hooks.protoAvatar + " / " + hits.protoAvatar,
          "  avatar (icon utils): " + hooks.iconAvatar + " / " + hits.iconAvatar,
          "  banner (icon utils): " + hooks.iconBanner + " / " + hits.iconBanner,
          "  banner / theme / bio (profile store): " + hooks.profile + " / " + hits.profile,
          "allowed hosts: " + allowedHosts().join(", "),
          "known cosmetics in this channel:",
          entries.length ? entries.join("\n") : "  (none)"
        ].join("\n"));
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  function loadState() {
    own = {};
    seen.clear();
    try {
      const storedOwn = storage.own || {};
      Object.keys(storedOwn).forEach(ch => {
        const v = storedOwn[ch];
        if (!v || typeof v !== "object") return;
        const entry = {
          name: v.name || "", avatar: v.avatar || "", banner: v.banner || "", theme: v.theme || "", bio: v.bio || ""
        };
        const empty = !entry.name && !entry.avatar && !entry.banner && !entry.theme && !entry.bio;
        own[ch] = Object.assign(entry, { clear: !!v.clear || empty });
      });
      const storedSeen = storage.seen || {};
      Object.keys(storedSeen).forEach(k => {
        const v = storedSeen[k];
        if (v && v.id) {
          seen.set(k, {
            name: v.name || "", avatar: v.avatar || "", banner: v.banner || "",
            theme: v.theme || "", bio: v.bio || "", id: String(v.id)
          });
        }
      });
    } catch (e) { logError("loading saved data failed", e); }
  }

  function onLoadPlugin() {
    UserStore = findByStoreName("UserStore");
    ChannelStore = findByStoreName("ChannelStore");
    SelectedChannelStore = findByStoreName("SelectedChannelStore");
    RelationshipStore = findByStoreName("RelationshipStore");
    UserProfileStore = findByStoreName("UserProfileStore");
    MessageActions = findByProps("sendMessage", "editMessage");
    BotMessages = findByProps("sendBotMessage");
    IconUtils = findByProps("getUserAvatarURL");
    BannerUtils = findByProps("getUserBannerURL");

    loadState();

    FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
    FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
    FluxDispatcher.subscribe("LOAD_MESSAGES_SUCCESS", onLoad);
    FluxDispatcher.subscribe("LOAD_MESSAGES_AROUND_SUCCESS", onLoad);

    // sending: plain messages and messages with attachments
    try {
      unpatches.push(patcher.before("sendMessage", MessageActions, args => { tagMessage(args[0], args[1]); }));
      preSendRegistered = true;
    } catch (e) { logError("could not hook sendMessage; nicknames will not be sent", e); }

    try {
      const Uploader = findByProps("uploadLocalFiles");
      if (Uploader) {
        unpatches.push(patcher.before("uploadLocalFiles", Uploader, args => {
          const a = args[0] || {};
          tagMessage(a.channelId || (a.channel && a.channel.id), a.parsedMessage);
        }));
      }
    } catch (e) { logError("could not hook uploadLocalFiles", e); }

    installHooks();
    registerAll();
    emit();
    log("loaded", { preSendRegistered, hooks });
  }

  function onUnloadPlugin() {
    try {
      FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
      FluxDispatcher.unsubscribe("MESSAGE_UPDATE", onMessage);
      FluxDispatcher.unsubscribe("LOAD_MESSAGES_SUCCESS", onLoad);
      FluxDispatcher.unsubscribe("LOAD_MESSAGES_AROUND_SUCCESS", onLoad);
    } catch (e) { /* ignore */ }

    unpatches.splice(0).forEach(un => { try { un(); } catch (e) { /* ignore */ } });
    unregisterCommands.splice(0).forEach(un => { try { un(); } catch (e) { /* ignore */ } });

    if (persistTimer) persistNow();
    hooks.nickname = hooks.protoAvatar = hooks.iconAvatar = hooks.iconBanner = hooks.profile = false;
    preSendRegistered = false;
    emit();
  }

  return { onLoad: onLoadPlugin, onUnload: onUnloadPlugin };
})()
