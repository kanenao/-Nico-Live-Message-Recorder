"use strict";

const HISTORY_ENDPOINTS = [
  "https://live.nicovideo.jp/front/api/v2/user-broadcast-history",
  "https://live.nicovideo.jp/front/api/v1/user-broadcast-history"
];

function normalizeNicoUserId(value) {
  const input = String(value || "").trim();
  if (!input) throw new Error("ニコニコのユーザーIDまたはユーザーURLを入力してください。");

  const pathMatch = input.match(/^(?:https?:\/\/)?(?:www\.)?nicovideo\.jp\/user\/(\d+)(?:[/?#]|$)/i);
  const digits = pathMatch ? pathMatch[1] : (input.match(/^\d+$/) || [])[0];
  if (!digits || !/^\d{5,15}$/.test(digits)) {
    throw new Error("ユーザーIDは数字5〜15桁、またはニコニコのユーザーページURLを指定してください。");
  }
  return digits;
}

// Retain the historical userId setting key; ch/lv prefixes create disjoint namespaces.
function normalizeMonitorTargetId(value) {
  const input = String(value || "").trim();
  const channel = /^(?:ch([1-9]\d{0,14})|(?:https?:\/\/)?ch\.nicovideo\.jp\/ch([1-9]\d{0,14})(?:[/?#].*)?)$/i.exec(input);
  if (channel) return "ch" + (channel[1] || channel[2]);
  const program = /^(?:lv(\d{5,15})|(?:https?:\/\/)?live\.nicovideo\.jp\/watch\/lv(\d{5,15})(?:[/?#].*)?)$/i.exec(input);
  if (program) return "lv" + (program[1] || program[2]);
  return normalizeNicoUserId(input);
}

function monitorTargetKind(id) {
  return id.startsWith("ch") ? "channel" : id.startsWith("lv") ? "program" : "user";
}

function normalizeStoredMonitorTarget(target) {
  if (!target || typeof target !== "object") return null;
  try {
    const userId = normalizeMonitorTargetId(target.userId);
    return { userId, name: String(target.name || "").slice(0, 80), enabled: target.enabled !== false,
      lastProgramId: String(target.lastProgramId || "") };
  } catch { return null; }
}

function isUpcomingStatus(status) {
  return ["RESERVED", "SCHEDULED", "UPCOMING", "BEFORE_OPEN", "BEFORE_START", "BEFORE_RELEASE", "NOT_STARTED", "WAITING", "PREPARING", "COMING_SOON"].includes(status);
}

function isEndedStatus(status) {
  return ["ENDED", "END", "FINISHED", "CLOSED", "CANCELED", "CANCELLED", "DELETED"].includes(status);
}

function toLiveId(value) {
  const raw = String(value || "").trim();
  if (/^lv\d+$/i.test(raw)) return raw.toLowerCase();
  if (/^\d{5,}$/.test(raw)) return "lv" + raw;
  return "";
}

function normalizeMonitorDate(value) {
  if (value === null || value === undefined || value === "") return "";
  let timestamp;
  if (value instanceof Date) {
    timestamp = value.getTime();
  } else if (typeof value === "number") {
    timestamp = value;
    if (timestamp > 0 && timestamp < 1000000000000) timestamp *= 1000;
  } else {
    const raw = String(value).trim();
    if (!raw) return "";
    const isEpoch = raw.length >= 10 && raw.length <= 13 &&
      Array.from(raw).every((character) => character >= "0" && character <= "9");
    if (isEpoch) {
      timestamp = Number(raw);
      if (timestamp > 0 && timestamp < 1000000000000) timestamp *= 1000;
    } else {
      timestamp = Date.parse(raw);
    }
  }
  if (!Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function normalizeProgram(entry) {
  const program = entry && entry.program ? entry.program : entry || {};
  const idValue = entry && entry.id && typeof entry.id === "object"
    ? entry.id.value
    : (entry && entry.id) || program.id;
  const liveId = toLiveId(idValue);
  if (!liveId) return null;

  const schedule = program.schedule || entry.schedule || {};
  const status = String(schedule.status || program.status || entry.status || "").trim().toUpperCase();
  const isLive = ["ON_AIR", "ONAIR", "ON AIR", "LIVE"].includes(status) ||
    (!status && (schedule.isOnAir === true || program.isOnAir === true || entry.isOnAir === true));

  const beginTime = schedule.beginTime || schedule.begin || program.beginTime || program.beginAt || entry.beginTime || entry.beginAt || null;
  const endTime = schedule.endTime || schedule.end || program.endTime || program.endAt || entry.endTime || entry.endAt || null;
  return {
    liveId,
    title: String(program.title || entry.title || "タイトル未取得"),
    providerName: String((program.provider && program.provider.name) || (program.programProvider && program.programProvider.name) || entry.providerName || ""),
    status,
    isLive,
    isUpcoming: isUpcomingStatus(status),
    isEnded: isEndedStatus(status),
    beginTime,
    endTime,
    startedAt: normalizeMonitorDate(beginTime),
    endedAt: normalizeMonitorDate(endTime),
    isFollowerOnly: program.isFollowerOnly === true || entry.isFollowerOnly === true
  };
}

function extractUserBroadcasts(payload) {
  const root = payload && payload.data ? payload.data : payload || {};
  const list = root.programsList || root.programs || payload?.programsList || [];
  if (!Array.isArray(list)) return [];
  return list.map(normalizeProgram).filter(Boolean);
}

async function fetchUserBroadcastStatus(userId, options = {}) {
  const normalizedId = normalizeMonitorTargetId(userId);
  const kind = monitorTargetKind(normalizedId);
  if (kind === "program") throw new Error("個別番組は番組ページで確認してください。");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000);
  if (typeof fetchImpl !== "function") throw new Error("HTTP通信機能を利用できません。");

  let lastError = null;
  for (const endpoint of kind === "channel" ? [...HISTORY_ENDPOINTS].reverse() : HISTORY_ENDPOINTS) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      providerId: kind === "channel" ? normalizedId.slice(2) : normalizedId,
      providerType: kind,
      isIncludeNonPublic: "false",
      offset: "0",
      limit: "10",
      withTotalCount: "true"
    }).toString();

    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": "Nico-Live-Message-Recorder"
        },
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs)
          : undefined
      });
      if (!response || !response.ok) {
        throw new Error("ニコニコの放送履歴APIがHTTP " + (response ? response.status : "応答なし") + " を返しました。");
      }

      const payload = await response.json();
      const root = payload?.data ?? payload;
      if (!Array.isArray(root?.programsList ?? root?.programs)) throw new Error("放送履歴の形式を確認できません。");
      const broadcasts = extractUserBroadcasts(payload);
      const latest = broadcasts[0] || null;
      // Future reservations are not past broadcasts. Skip them when checking a user's current show.
      const current = broadcasts.find(program => !program.isUpcoming);
      const lives = kind === "channel" ? broadcasts.filter(program => program.isLive) : current?.isLive ? [current] : [];
      const live = lives[0] || null;
      const upcoming = broadcasts.filter(program => program.isUpcoming)
        .sort((a,b) => (Date.parse(a.startedAt)||Infinity)-(Date.parse(b.startedAt)||Infinity));
      return {
        userId: normalizedId,
        isLive: Boolean(live),
        live,
        lives,
        upcoming,
        latest,
        broadcasts,
        checkedAt: new Date().toISOString(),
        endpoint
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    (kind === "channel" ? "チャンネル " : "ユーザー ") + normalizedId + " の放送状況を確認できませんでした: " +
    (lastError && lastError.message ? lastError.message : String(lastError || "不明なエラー"))
  );
}

// A scheduled timestamp is informational only: an explicit live status is required.
async function fetchMonitorProgramStatus(value, fetchPage) {
  const liveId = normalizeMonitorTargetId(value);
  if (monitorTargetKind(liveId) !== "program") throw new Error("放送IDを指定してください。");
  const page = await fetchPage(liveId);
  if (!page || page.liveId !== liveId || page.actualLiveId && page.actualLiveId !== liveId) {
    throw new Error("番組IDを確認できませんでした。");
  }
  const program = normalizeProgram({ id: liveId, title: page.title, providerName: page.broadcasterName,
    status: page.programStatus, beginTime: page.monitorBeginAt || page.beginAt, endTime: page.endAt });
  if (!program || !(program.isLive || program.isUpcoming || program.isEnded)) {
    throw new Error("番組の放送状態を確認できませんでした。");
  }
  const broadcasterId = String(page.broadcasterId || "");
  program.broadcasterId = String(page.broadcasterType || "").toLowerCase() === "user" && /^\d{5,15}$/.test(broadcasterId) ? broadcasterId : "";
  return { userId: liveId, isLive: program.isLive, live: program.isLive ? program : null,
    lives: program.isLive ? [program] : [], latest: program, broadcasts: [program],
    upcoming: program.isUpcoming ? [program] : [], checkedAt: new Date().toISOString() };
}

const FOLLOWING_ONAIR_ENDPOINT =
  "https://live.nicovideo.jp/front/api/pages/follow/v1/programs?status=onair&offset=0";

class NotAuthenticatedError extends Error {
  constructor(status) {
    super("ニコニコのログインが必要です（フォロー中番組API: HTTP " + status + "）。");
    this.name = "NotAuthenticatedError";
    this.status = status;
  }
}

function asIdentifier(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function normalizeFollowingProgram(raw) {
  if (!raw || typeof raw !== "object") return null;
  const liveId = toLiveId(raw.id);
  if (!liveId) return null;

  const provider = raw.programProvider && typeof raw.programProvider === "object"
    ? raw.programProvider : {};
  const socialGroup = raw.socialGroup && typeof raw.socialGroup === "object"
    ? raw.socialGroup : {};
  const startedAt = normalizeMonitorDate(raw.beginAt || raw.beginTime || raw.startTime || null);
  const endedAt = normalizeMonitorDate(raw.endAt || raw.endTime || null);
  const beginAt = startedAt ? new Date(startedAt) : null;

  return {
    id: liveId,
    liveId,
    title: String(raw.title || "タイトル未取得"),
    watchPageUrl: typeof raw.watchPageUrl === "string"
      ? raw.watchPageUrl : "https://live.nicovideo.jp/watch/" + liveId,
    providerId: asIdentifier(provider.id) || "",
    providerType: String(provider.programProviderType || provider.type || raw.providerType || "").toLowerCase(),
    providerName: typeof provider.name === "string" ? provider.name : "",
    providerIcon: typeof provider.icon === "string" ? provider.icon : "",
    socialGroupId: asIdentifier(socialGroup.id) || "",
    socialGroupName: typeof socialGroup.name === "string" ? socialGroup.name : "",
    beginAt: beginAt && Number.isFinite(beginAt.getTime()) ? beginAt : null,
    startedAt,
    endedAt,
    isFollowerOnly: raw.isFollowerOnly === true
  };
}

/**
 * ログイン中アカウントがフォローしている配信者の放送中一覧を取得する。
 * 取得できない場合は呼び出し元で公開放送履歴APIへフォールバックする。
 */
async function fetchFollowingOnAirPrograms(cookieHeader, options = {}) {
  const cookie = String(cookieHeader || "").trim();
  if (!cookie) throw new NotAuthenticatedError(401);

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("HTTP通信機能を利用できません。");
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000);
  const response = await fetchImpl(FOLLOWING_ONAIR_ENDPOINT, {
    method: "GET",
    headers: {
      accept: "application/json",
      "user-agent": options.userAgent || "Nico-Live-Message-Recorder",
      cookie
    },
    redirect: "manual",
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs) : undefined
  });

  if (!response || response.status === 401 || response.status === 403 || response.status === 302) {
    throw new NotAuthenticatedError(response ? response.status : 401);
  }
  if (!response.ok) {
    throw new Error("フォロー中番組APIの取得に失敗しました（HTTP " +
      (response ? response.status : "応答なし") + "）。");
  }

  const payload = await response.json();
  const programs = payload && payload.data && Array.isArray(payload.data.programs)
    ? payload.data.programs : [];
  return programs.map(normalizeFollowingProgram).filter(Boolean);
}

function decodeHtmlText(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

/**
 * Best-effort public profile lookup. Prefer the provider name included in
 * the authenticated follow-list API; this is only a fallback for folder labels.
 */
async function fetchNicoUserName(userId, options = {}) {
  const normalizedId = normalizeNicoUserId(userId);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 8000);
  if (typeof fetchImpl !== "function") throw new Error("HTTP通信機能を利用できません。");

  const endpoints = [
    {
      url: "https://api.ce.nicovideo.jp/api/v1/user.info?user_id=" +
        encodeURIComponent(normalizedId) + "&__format=json",
      parse: async (response) => {
        const payload = await response.json();
        const user = payload && payload.nicovideo_user_response &&
          payload.nicovideo_user_response.user;
        return user && typeof user.nickname === "string" ? user.nickname.trim() : "";
      }
    },
    {
      url: "https://ext.nicovideo.jp/thumb_user/" + encodeURIComponent(normalizedId),
      parse: async (response) => {
        const html = await response.text();
                const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (!match) return "";
        const title = decodeHtmlText(match[1]);
        if (/^(?:非公開プロフィール|無効なプロフィール)/u.test(title)) return "";
        return title
          .replace(/さんのプロフィール.*$/u, "")
          .replace(/\s*[-|｜‐‑–—].*ニコニコ.*$/u, "")
          .trim();
      }
    }
  ];

  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const response = await fetchImpl(endpoint.url, {
        method: "GET",
        headers: { accept: "application/json, text/html;q=0.9", "user-agent": "Nico-Live-Message-Recorder" },
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs) : undefined
      });
      if (!response || !response.ok) {
        throw new Error("ユーザープロフィールAPIがHTTP " +
          (response ? response.status : "応答なし") + " を返しました。");
      }
      const name = await endpoint.parse(response);
      if (name && name !== "-" && name !== "非公開ユーザー" && name !== "非公開プロフィール" && name !== "無効なプロフィール") {
        return name.slice(0, 80);
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return "";
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const values = Array.from(items || []);
  if (!values.length) return [];
  if (typeof mapper !== "function") throw new TypeError("mapper must be a function");
  const limit = Math.max(1, Math.min(values.length, Math.floor(Number(concurrency) || 1)));
  const results = new Array(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index], index);
    }
  }));
  return results;
}

module.exports = {
  HISTORY_ENDPOINTS,
  mapWithConcurrency,
  FOLLOWING_ONAIR_ENDPOINT,
  NotAuthenticatedError,
  normalizeFollowingProgram,
  fetchFollowingOnAirPrograms,
  fetchNicoUserName,
  normalizeNicoUserId,
  normalizeMonitorTargetId,
  normalizeStoredMonitorTarget,
  monitorTargetKind,
  fetchMonitorProgramStatus,
  normalizeMonitorDate,
  normalizeProgram,
  extractUserBroadcasts,
  fetchUserBroadcastStatus
};
