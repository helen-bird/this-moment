"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const t = (source, ...values) => globalThis.ThisMomentI18n?.t(source, ...values)
    ?? source.replace(/\{(\d+)\}/g, (match, index) => index < values.length ? String(values[index] ?? "") : match);
  if (document.documentElement?.dataset?.local === "true" && !globalThis.ThisMomentLocal) {
    // Never fall back to a remote login or write if the static bundle is missing.
    $("initial-connection-message").textContent = "本机版未加载，请联网后刷新。 / Reconnect and reload to open the local app.";
    $("initial-connection-actions").hidden = false;
    $("retry-initial-state").hidden = true;
    $("reload-page").addEventListener("click", () => location.reload());
    return;
  }
  const APP_VERSION = "0.12.8";
  const DAY = 86_400_000;
  const calendar = globalThis.ThisMomentCalendar;
  const accountTimezone = (snapshot = state) => snapshot?.settings?.timezone || calendar.DEFAULT_TIMEZONE;
  const languageTag = () => globalThis.ThisMomentI18n?.getLanguage() === "en" ? "en" : "zh-CN";
  const dayAfter = (day, amount) => calendar.addCalendarDays(day, amount);
  const startOfLocalDate = (day, timezone = accountTimezone()) => calendar.calendarDateStart(day, timezone);
  const weekdayOf = (day) => calendar.calendarWeekday(day);
  const dateOnCalendar = (day) => new Intl.DateTimeFormat(languageTag(), { timeZone: "UTC", month: "long", day: "numeric" }).format(calendar.calendarDateValue(day));
  const localizedDate = (day) => languageTag() === "en" && Number.isFinite(calendar.calendarDateValue(day))
    ? new Intl.DateTimeFormat("en", { timeZone: "UTC", dateStyle: "medium" }).format(calendar.calendarDateValue(day)) : day;
  const PENDING_KEY = "this-moment:pending:v1";
  const INSIGHT_KEY = "this-moment:insight-pending:v1";
  const LEGACY_REVIEW_KEY = "this-moment:review-legacy-pending:v1";
  const COMPLETION_KEY = "this-moment:completion-pending:v1";
  const TASK_DRAFT_KEY = "this-moment:task-drafts:v1";
  const PUSH_SETUP_HINT_KEY = "this-moment:task-reminder-notification:v1";
  const seenPushSetupHints = new Set();
  let state = null;
  let serverOffset = 0;
  let busy = false;
  let pendingMutation = null;
  const isOffline = () => !globalThis.ThisMomentLocal && !navigator.onLine;
  let connected = !isOffline();
  let authenticationReady = false;
  let activePanel = "today";
  let serviceWorker = null;
  let serviceWorkerSetup = null;
  let ownSubscription = null;
  let pendingReminderPushScope = null;
  let feedbackTimeout;
  let fetching = false;
  let connectionManual = false;
  let lastConnectionInfo = null;
  let taskFilter = "all";
  let taskDateFilter = "all", taskFilterDate = "";
  let taskProjectFilter = "";
  let taskLimit = 50;
  let editingTaskId = null;
  let taskScheduleDirty = false;
  let editingProjectId = null;
  let editingProjectBaseline = null;
  let projectTaskDraft = null, selectedTaskProjectId = "";
  let historyLimit = 50;
  let settingsDirty = false;
  let reviewKind = "day";
  let reviewDate = "";
  let analytics = null;
  let reviewBundle = null;
  let reviewDateExplicit = false;
  let reviewReadError = "";
  const reviewBundles = new Map();
  let reviewLoadingKey = "";
  let observingLegacyReview = false;
  let legacyReviewRequests = [];
  let analyticsLoading = false;
  let analyticsSequence = 0;
  let analyticsFetchedAt = 0;
  let libraryView = "tasks";
  let renderedDay = "";
  let celebrationTimeout;
  let celebrationCompletion = null, celebrationReturnFocus = null, celebrationInteracting = false;
  let completionRequests = {};
  const completingTasks = new Set();
  const privateCacheKeys = [PENDING_KEY, INSIGHT_KEY, LEGACY_REVIEW_KEY, COMPLETION_KEY, TASK_DRAFT_KEY];

  function loadLegacyStorage() {
    const previousInsight = readStorage(INSIGHT_KEY);
    const isLegacyReview = item => item?.path === "/api/insights" && ["day", "week"].includes(item.body?.kind) && typeof item.body?.requestId === "string";
    const savedReviews = readStorage(LEGACY_REVIEW_KEY);
    legacyReviewRequests = Array.isArray(savedReviews) ? savedReviews.filter(isLegacyReview) : [];
    if (isLegacyReview(previousInsight)) {
      if (!legacyReviewRequests.some(item => item.body.requestId === previousInsight.body.requestId)) legacyReviewRequests.push(previousInsight);
      writeStorage(LEGACY_REVIEW_KEY, legacyReviewRequests);
      writeStorage(INSIGHT_KEY, null);
    }
    const savedCompletions = readStorage(COMPLETION_KEY);
    completionRequests = savedCompletions && typeof savedCompletions === "object" && !Array.isArray(savedCompletions) ? savedCompletions : {};
    for (const [id, request] of Object.entries(completionRequests)) {
      if (request?.body?.taskId !== id || typeof request?.body?.requestId !== "string") delete completionRequests[id];
    }
    const savedMutation = readStorage(PENDING_KEY);
    const recoverable = new Set([
      "/api/start", "/api/stop", "/api/day-plan", "/api/settings", "/api/push/subscribe",
      "/api/sessions/add", "/api/sessions/update", "/api/projects", "/api/projects/update",
      "/api/tasks", "/api/tasks/update", "/api/tasks/delete", "/api/tasks/restore", "/api/tasks/reopen",
      "/api/tasks/reschedule", "/api/tasks/reschedule/undo",
      ...["add", "update", "delete", "restore"].map(action => "/api/tasks/comments/" + action)
    ]);
    if (recoverable.has(savedMutation?.path) && savedMutation.body?.requestId && !savedMutation.body.token) pendingMutation = savedMutation;
    else if (savedMutation) writeStorage(PENDING_KEY, null);
  }
  // Only tab-local drafts and unconfirmed operations are persisted. Never
  // render a saved copy of the private journal before the server authenticates.
  const storageScope = () => authenticationReady ? "owner" : null;
  function readStorage(key) {
    if (!authenticationReady) return null;
    if (globalThis.ThisMomentLocal) key = globalThis.ThisMomentLocal.key(key);
    try { return JSON.parse(sessionStorage.getItem(key) || "null"); } catch { return null; }
  }
  function writeStorage(key, value) {
    if (!authenticationReady && value !== null) return;
    try {
      if (globalThis.ThisMomentLocal) key = globalThis.ThisMomentLocal.key(key);
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch { /* Storage may be unavailable; the live timer still uses server timestamps. */ }
  }
  function clearPrivateCache() {
    for (const key of privateCacheKeys) writeStorage(key, null);
    if (typeof dismissCelebration === "function") dismissCelebration({ restoreFocus: false });
    clearTaskDraftSession();
    state = null;
    todayView = "list"; planDraft = null; planSelection = null;
    pendingMutation = null;
    completionRequests = {};
    completingTasks.clear();
    legacyReviewRequests = [];
    analyticsSequence++;
    analytics = null;
    reviewBundle = null;
    reviewBundles.clear();
    taskProjectFilter = "";
    ownSubscription = null;
    pendingReminderPushScope = null;
    authenticationReady = false;
    $("app-view").hidden = true;
    $("feedback").hidden = true;
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  }
  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const now = () => Date.now() + serverOffset;
  const localDate = (timestamp = now(), timezone = accountTimezone()) => calendar.dateKey(timestamp, timezone);
  const dayStart = (timestamp, timezone = accountTimezone()) => startOfLocalDate(localDate(timestamp, timezone), timezone);
  const dayEnd = (timestamp, timezone = accountTimezone()) => startOfLocalDate(dayAfter(localDate(timestamp, timezone), 1), timezone);
  const activeSession = () => state?.sessions.find((session) => session.id === state.activeSessionId) || null;
  const taskFor = (id) => state?.tasks.find((task) => task.id === id);
  const timeOf = (timestamp, timezone = accountTimezone()) => new Intl.DateTimeFormat(languageTag(), { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(timestamp);
  const dateOf = (timestamp, weekday = false, timezone = accountTimezone()) => new Intl.DateTimeFormat(languageTag(), { timeZone: timezone, month: "long", day: "numeric", ...(weekday ? { weekday: "long" } : {}) }).format(timestamp);
  function durationText(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    if (total < 60) return t("{0} 秒", total);
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return t("{0} 分钟", minutes);
    return t("{0} 小时{1}", Math.floor(minutes / 60), minutes % 60 ? t(" {0} 分钟", minutes % 60) : "");
  }
  function quotaDuration(seconds) {
    const whole = Math.floor(seconds), tail = whole % 60;
    return whole < 60 || !tail ? durationText(whole) : t("{0} {1} 秒", durationText(whole), tail);
  }
  function budgetCardDuration(seconds, precise = false) {
    const whole = Math.max(0, Math.floor(seconds)), minutes = Math.floor(whole / 60);
    if (precise && whole % 60) return minutes ? t("{0}分{1}秒", minutes, whole % 60) : t("{0} 秒", whole);
    return t("{0} 分", minutes);
  }
  function clockText(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    return { hours: String(Math.floor(total / 3600)).padStart(2, "0"), minutes: String(Math.floor(total / 60) % 60).padStart(2, "0"), seconds: String(total % 60).padStart(2, "0") };
  }
  function dailySeconds(taskId, timestamp = now()) {
    if (!state) return 0;
    const start = dayStart(timestamp), boundary = dayEnd(timestamp);
    return state.sessions.reduce((sum, session) => {
      if (taskId && session.taskId !== taskId) return sum;
      const end = Math.min(session.end ?? timestamp, boundary, timestamp);
      return sum + Math.max(0, end - Math.max(session.start, start)) / 1000;
    }, 0);
  }
  function feedback(message, isError = false) {
    clearTimeout(feedbackTimeout);
    $("feedback").textContent = message;
    $("feedback").classList.toggle("warning", isError);
    $("feedback").hidden = false;
    if (typeof showSecondaryFeedback === "function") showSecondaryFeedback(message, isError);
    feedbackTimeout = setTimeout(() => { $("feedback").hidden = true; }, isError ? 12_000 : 6000);
  }
  function showLogin() {
    $("loading-view").hidden = true;
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    if ($("open-settings")) $("open-settings").hidden = true;
    authenticationReady = false;
    if (state) {
      state = null;
      for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    }
  }
  function showApp() {
    $("loading-view").hidden = true;
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    if ($("open-settings")) $("open-settings").hidden = false;
  }
  function connectionError(kind, message, status = 0, ray = null) {
    const error = new Error(message);
    error.kind = kind;
    error.status = Number.isInteger(status) ? status : 0;
    error.cfRay = typeof ray === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(ray) ? ray : null;
    return error;
  }
  function uncertainOutcome(error) {
    return error.inProgress || (!error.definitive && (error.kind === "network" || error.kind === "timeout" || !error.status || error.status >= 500 || (error.kind === "bad-response" && error.status < 400)));
  }
  function needsAccessSetup(error) {
    return !globalThis.ThisMomentLocal && error.status === 503 && error.code === "access-code-setup";
  }
  function showAccessSetup() {
    // Only the owner can set the secret. The public page never accepts a new code.
    authenticationReady = true;
    $("login-view").hidden = true;
    $("access-code").value = "";
    $("loading-view").hidden = false;
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    $("initial-connection-message").innerHTML = `<span class="access-setup">
      <strong>${escape(t("请先设置有效的访问码"))}</strong>
      <span>${escape(t("在 Cloudflare 打开此 Worker 的 Settings → Variables and Secrets。新增或修改以下 Secret。"))}</span>
      <code>THIS_MOMENT_ACCESS_CODE</code>
      <span>${escape(t("用密码管理器生成并保存 32 位随机字母和数字，填入后点 Deploy，再回来重新连接。"))}</span>
      ${local ? `<span>${escape(t("本地开发时，在 .dev.vars 中设置同名访问码，然后重启开发服务。"))}</span>` : ""}
    </span>`;
    $("initial-connection-actions").hidden = false;
    $("initial-connection-details").hidden = true;
  }
  function connectionFailureMessage(error) {
    if (error.kind === "local") return error.message;
    if (needsAccessSetup(error)) return t("访问码配置无效，请在 Cloudflare 更新此 Worker 的访问码。");
    if (error.kind === "timeout") return t("连接等待超时，请重新连接，或重新加载页面。");
    if (error.kind === "network") return navigator.onLine === false ? t("当前离线，请联网后重新连接。") : t("没有连上服务，请检查网络后重试。");
    if (error.status >= 500) return t("服务暂不可用（HTTP {0}），请稍后重试。", error.status);
    if (error.kind === "bad-response") return t("没有读到有效记录，请重新加载页面后重试。");
    if (error.kind === "render") return t("页面加载遇到问题，请重新加载页面。");
    if (error.status) return t("连接未完成（HTTP {0}），请稍后重试。", error.status);
    return t("暂时无法打开记录，请重新连接或重新加载页面。");
  }
  function rememberConnectionFailure(error) {
    const allowed = ["timeout", "network", "http", "bad-response", "render"];
    lastConnectionInfo = { version: APP_VERSION, type: allowed.includes(error.kind) ? error.kind : "unknown",
      status: Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : null,
      ray: typeof error.cfRay === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(error.cfRay) ? error.cfRay : null,
      time: new Date().toISOString() };
    const fields = [[t("应用版本"), lastConnectionInfo.version], [t("错误类型"), lastConnectionInfo.type], [t("HTTP 状态"), lastConnectionInfo.status ?? t("未收到")], ...(lastConnectionInfo.ray ? [["CF-Ray", lastConnectionInfo.ray]] : []), [t("时间"), lastConnectionInfo.time]];
    const markup = fields.map(([label, value]) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join("");
    for (const id of ["initial-connection-info", "connection-info"]) $(id).innerHTML = markup;
    $("initial-connection-details").hidden = false;
    $("connection-details").hidden = false;
  }
  function renderStateConnecting(attempt = 1) {
    const message = attempt > 1 ? t("连接还没成功，正在再试一次…") : t("正在连接…");
    if (!state) {
      $("loading-view").hidden = false;
      $("initial-connection-message").textContent = message;
      $("initial-connection-actions").hidden = !connectionManual && !lastConnectionInfo;
      $("retry-initial-state").disabled = true;
      $("retry-initial-state").textContent = t("正在连接…");
    } else {
      renderConnection();
      if (connectionManual && !pendingMutation) $("connection-message").textContent = message;
    }
  }
  function reloadPage() { window.location.reload(); }
  function ensureConnectionUI() {
    // A service worker can briefly serve the previous HTML with this script.
    // Add only the new recovery controls; never reset application storage.
    const initialIds = ["initial-connection-message", "initial-connection-actions", "retry-initial-state", "reload-page", "initial-connection-details", "initial-connection-info"];
    const loading = $("loading-view");
    if (loading && initialIds.some((id) => !$(id))) {
      loading.classList.add("connection-recovery-view");
      loading.innerHTML = `<p id="initial-connection-message">${t("正在打开今天的记录…")}</p><div id="initial-connection-actions" class="connection-actions" hidden><button id="retry-initial-state" class="button primary" type="button">${t("重新连接")}</button><button id="reload-page" class="text-button" type="button">${t("重新加载页面")}</button></div><details id="initial-connection-details" class="connection-details" hidden><summary>${t("连接信息")}</summary><dl id="initial-connection-info"></dl></details>`;
    }
    const banner = $("connection-banner");
    if (banner && !$("reload-app")) banner.insertAdjacentHTML("beforeend", `<button id="reload-app" class="text-button" type="button">${t("重新加载页面")}</button>`);
    if (banner && !$("connection-details")) banner.insertAdjacentHTML("beforeend", `<details id="connection-details" class="connection-details" hidden><summary>${t("连接信息")}</summary><dl id="connection-info"></dl></details>`);
    else if ($("connection-details") && !$("connection-info")) $("connection-details").insertAdjacentHTML("beforeend", '<dl id="connection-info"></dl>');
  }
  async function api(path, body) {
    if (globalThis.ThisMomentLocal) {
      try { return await globalThis.ThisMomentLocal.request(path, body); }
      catch (error) {
        if (error.status === 409 && body && error.code) adoptState(await api("/api/state"));
        throw error;
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), path === "/api/insights" ? 65_000 : path === "/api/tasks/complete" ? 45_000 : 15_000);
    try {
      let response;
      try {
        response = await fetch(path, {
          method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch {
        throw connectionError(controller.signal.aborted ? "timeout" : "network", controller.signal.aborted ? t("连接等待超时。") : t("没有连上服务。"));
      }
      const ray = response.headers.get("cf-ray");
      // Authentication is authoritative even when an intermediary returns HTML.
      if (response.status === 401) {
        showLogin();
        const error = connectionError("http", t("登录已失效，请重新输入访问码。"), 401, ray);
        error.definitive = true;
        throw error;
      }
      let result;
      try { result = await response.json(); }
      catch {
        throw connectionError(controller.signal.aborted ? "timeout" : "bad-response", controller.signal.aborted ? t("读取记录超时。") : t("服务器返回了无法读取的结果，请稍后重试确认。"), response.status, ray);
      }
      if (!response.ok) {
        const detail = typeof result?.error === "string" ? result.error : result?.error?.message || result?.message;
        const error = connectionError("http", detail ? t(detail) : t("请求未完成（{0}）", response.status), response.status, ray);
        error.definitive = result?.definitive === true;
        error.inProgress = result?.inProgress === true;
        error.code = result?.code;
        if (response.status !== 401 && Array.isArray(result?.state?.tasks) && Array.isArray(result?.state?.sessions)) adoptState(result.state);
        throw error;
      }
      if (path === "/api/state" && body === undefined && (!result || !Array.isArray(result.tasks) || !Array.isArray(result.sessions) || !Number.isFinite(result.serverNow)))
        throw connectionError("bad-response", t("记录格式无法读取，请重新连接。"), response.status, ray);
      return result;
    } finally { clearTimeout(timeout); }
  }
  function adoptState(nextState) {
    if (!authenticationReady) return;
    if (!nextState || !Array.isArray(nextState.tasks) || !Array.isArray(nextState.sessions)) throw connectionError("bad-response", t("记录格式无法读取，请重新连接。"));
    if (state && Number.isFinite(nextState.revision) && nextState.revision < state.revision) return;
    if (!state && globalThis.ThisMomentLocal) loadLegacyStorage();
    const previousZone = state && accountTimezone(state);
    const zoneChanged = previousZone && previousZone !== accountTimezone(nextState);
    state = nextState;
    serverOffset = nextState.serverNow - Date.now();
    if (zoneChanged) {
      reviewDateExplicit = false;
      reviewDate = localDate();
      $("review-date").value = reviewDate;
      reviewBundles.clear();
      resetReviewPeriod();
    }
    if (nextState.settings?.language) globalThis.ThisMomentI18n?.setLanguage(nextState.settings.language);
    for (const [id, request] of Object.entries(completionRequests)) {
      if (state.checkins?.some((entry) => entry.taskId === id && entry.day === request.day && !entry.undoneAt)) delete completionRequests[id];
    }
    writeStorage(COMPLETION_KEY, completionRequests);
    connected = true;
    showApp();
    try { render(); } catch { throw connectionError("render", t("页面加载遇到问题，请重新加载页面。")); }
    if ($("app-recovery-version")) $("app-recovery-version").hidden = true;
    if (activePanel === "review" && !analyticsLoading) loadAnalytics();
    observeLegacyReview();
  }
  async function loadState({ quiet = false, manual = false, afterSignIn = false } = {}) {
    if (!authenticationReady) return false;
    if (fetching) {
      if (manual) { connectionManual = true; renderStateConnecting(); }
      return false;
    }
    fetching = true;
    connectionManual = manual;
    renderStateConnecting();
    try {
      // This read may retry transport failures. Writes never retry an unknown
      // outcome with a changed payload; timer rebasing requires explicit rejection.
      let result;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try { result = await api("/api/state"); break; }
        catch (error) {
          const retryable = error.kind === "network" || error.kind === "timeout" || error.status >= 500;
          if (attempt === 2 || !retryable || needsAccessSetup(error)) throw error;
          renderStateConnecting(2);
          await new Promise((resolve) => setTimeout(resolve, 700));
        }
      }
      if (!authenticationReady) return false;
      adoptState(result);
      overdueStateReady = true;
      overdueConfirmedDay = localDate();
      if (typeof loadMorningReview === "function") void loadMorningReview();
      queueMicrotask(maybePromptOverdue);
      lastConnectionInfo = null;
      $("initial-connection-details").hidden = true;
      $("connection-details").hidden = true;
      if (connectionManual) feedback(t("已重新连接，记录已更新。"));
      return true;
    } catch (error) {
      connected = false;
      if (error.status === 401) {
        if (afterSignIn) $("login-error").textContent = t("访问码正确，但登录状态未保留。请允许此网站使用 Cookie 后再试。");
        return false;
      }
      if (!state && needsAccessSetup(error)) {
        showAccessSetup();
        return false;
      }
      if (!globalThis.ThisMomentLocal) rememberConnectionFailure(error);
      const message = connectionFailureMessage(error);
      if (state) {
        renderConnection();
        renderControls();
        if (!quiet || connectionManual) feedback(t("{0} 已保存的开始时间仍用于计时。", message), true);
      } else {
        $("initial-connection-message").textContent = message;
        $("initial-connection-actions").hidden = false;
        $("loading-view").hidden = false;
      }
      return false;
    } finally {
      fetching = false;
      connectionManual = false;
      $("retry-initial-state").disabled = false;
      $("retry-initial-state").textContent = t("重新连接");
      renderConnection();
    }
  }
  async function mutate(path, body, successMessage) {
    if (busy || pendingMutation) return false;
    if (isOffline() || !connected) {
      feedback(globalThis.ThisMomentLocal ? t("无法读取本机记录，请重新加载。") : t("请先联网并重新连接，确认最新记录后再操作。离线时不会记录开始或结束。"), true);
      return false;
    }
    pendingMutation = { path, body: { ...body, requestId: crypto.randomUUID() }, successMessage,
      ...(["/api/start", "/api/stop"].includes(path) ? { timerIntent: timerIntent(path, body) } : {}),
      ...(path === "/api/stop" && state?.activeSessionId ? { stopReceiptSessionId: state.activeSessionId } : {}) };
    if (typeof attachTaskDraftSubmission === "function") attachTaskDraftSubmission(pendingMutation);
    writeStorage(PENDING_KEY, pendingMutation);
    return sendPendingMutation();
  }
  function timerIntent(path, body) {
    if (!state) return null;
    if (path === "/api/stop") {
      const session = state.sessions.find(row => row.id === state.activeSessionId);
      return session && session.end === null ? JSON.stringify(session) : null;
    }
    if (path === "/api/start" && !state.activeSessionId) {
      const task = state.tasks.find(row => row.id === body.taskId);
      return task ? JSON.stringify({ day: localDate(), task, sessions: state.sessions,
        checkins: (state.checkins || []).filter(row => row.taskId === task.id) }) : null;
    }
    return null;
  }
  async function sendPendingMutation() {
    if (!pendingMutation || busy) return false;
    if (isOffline()) { renderConnection(); return false; }
    busy = true;
    renderControls();
    const request = pendingMutation;
    const reminderScope = ["/api/tasks", "/api/tasks/update"].includes(request.path) && Number.isInteger(request.body.reminderMinutes)
      ? storageScope() : null;
    try {
      let result;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { result = await api(request.path, request.body); break; }
        catch (error) {
          // Only an explicit pre-write revision rejection permits rebasing. The
          // authoritative response must still describe the exact original intent.
          // Lost responses always keep the same UUID AND unchanged payload.
          if (attempt !== 0 || error.status !== 409 || !error.definitive
            || error.code !== "timer-revision-conflict" || !request.timerIntent
            || !Number.isInteger(state?.revision) || state.revision <= request.body.expectedRevision
            || timerIntent(request.path, request.body) !== request.timerIntent) throw error;
          request.body = { ...request.body, expectedRevision: state.revision };
          writeStorage(PENDING_KEY, request);
        }
      }
      pendingMutation = null;
      writeStorage(PENDING_KEY, null);
      if (result?.tasks && result?.sessions) adoptState(result);
      else await loadState({ quiet: true });
      if (typeof reconcileTaskDraftSubmission === "function") reconcileTaskDraftSubmission(request, result);
      const acknowledged = request.path === "/api/stop" && typeof request.stopReceiptSessionId === "string"
        && typeof showEffortReceipt === "function" && showEffortReceipt(request.stopReceiptSessionId);
      const dateAcknowledged = typeof acknowledgeReschedule === "function" && acknowledgeReschedule(request);
      if (!acknowledged && !dateAcknowledged && request.successMessage) feedback(request.successMessage);
      if (reminderScope !== null) {
        pendingReminderPushScope = reminderScope;
        // Let the original save handler finish closing the editor. This also
        // covers a save confirmed later through "Retry confirmation".
        setTimeout(maybeOfferReminderNotifications, 0);
      }
      return true;
    } catch (error) {
      // A lost response can follow a successful server write. Retrying retains both
      // the original request ID and revision so the server can deduplicate it.
      const uncertain = uncertainOutcome(error);
      if (!uncertain) {
        pendingMutation = null;
        writeStorage(PENDING_KEY, null);
      }
      if (error.status !== 401) {
        await loadState({ quiet: true });
        const message = uncertain
          ? t("还没有确认这次操作的结果。请点“重试确认”，会使用同一个请求，不会新建重复操作。")
          : error.status === 409 && !error.inProgress
            ? error.message
            : error.message;
        feedback(message, true);
      }
      return false;
    } finally {
      busy = false;
      renderConnection();
      renderControls();
    }
  }
  function renderConnection() {
    const offline = isOffline();
    const needsConnection = offline || !connected;
    $("connection-banner").hidden = !pendingMutation && !needsConnection && !(fetching && connectionManual);
    $("retry-mutation").hidden = !pendingMutation;
    $("retry-mutation").disabled = offline || busy;
    $("retry-state").hidden = !!pendingMutation || (!needsConnection && !(fetching && connectionManual));
    $("retry-state").disabled = offline || fetching;
    $("retry-state").textContent = fetching ? t("正在连接…") : t("重新连接");
    $("connection-message").textContent = pendingMutation
      ? t("上次操作的结果尚未确认。确认前，暂时无法进行新的操作。")
      : fetching && connectionManual
        ? t("正在连接…")
        : offline
        ? t("当前离线：可查看已读取的记录，开始或结束计时需要联网。")
        : t("连接暂时中断：正在显示上次读取的记录，请重新连接后再操作。");
    if (globalThis.ThisMomentLocal && !connected) $("connection-message").textContent = t("无法读取本机记录，请重新加载。");
    if (typeof renderSecondaryConnection === "function") renderSecondaryConnection();
  }
  function renderControls() {
    const disabled = busy || !!pendingMutation || isOffline() || !connected || !state;
    $("stop-timer").disabled = disabled || completingTasks.has(activeSession()?.taskId);
    $("stop-timer").textContent = busy && pendingMutation?.path === "/api/stop" ? t("正在保存…") : t("结束计时");
    $("active-timer-card").setAttribute("aria-busy", String(busy && pendingMutation?.path === "/api/stop" || completingTasks.has(activeSession()?.taskId)));
    $("complete-current-task").textContent = completingTasks.has(activeSession()?.taskId) ? t("正在打卡…") : t("完成任务");
    if (activeSession()) $("complete-current-task").setAttribute("aria-label", `${completingTasks.has(activeSession().taskId) ? t("正在确认完成") : t("完成任务")}：${taskFor(activeSession().taskId)?.title || t("当前任务")}`);
    document.querySelectorAll("[data-start-task], [data-stop-task]").forEach((button) => { button.disabled = disabled; });
    if ($("save-day-plan")) $("save-day-plan").disabled = disabled;
    $("enable-push").disabled = disabled || !canSubscribe();
    $("export-data").disabled = disabled;
    $("interface-language").disabled = disabled;
    $("interface-timezone").disabled = disabled;
    $("sign-out").disabled = disabled;
    $("retry-mutation").disabled = busy || isOffline();
    document.querySelectorAll("#save-task, #task-edit-form button[type=submit], [form=task-edit-form][type=submit], #project-form button, #settings-form button[type=submit], #archive-task, #delete-task, #discard-task-draft, #today-add-task, #today-create-project, #new-task, [data-edit-project], [data-restore-project], [data-restore-task], [data-reopen-task]").forEach((button) => { button.disabled = disabled; });
    document.querySelectorAll("[data-start-task]").forEach((button) => {
      const starting = busy && pendingMutation?.path === "/api/start" && pendingMutation.body.taskId === button.dataset.startTask;
      button.dataset.startLabel ||= button.textContent;
      button.textContent = starting ? t("正在开始…") : button.dataset.startLabel;
      button.setAttribute("aria-busy", String(starting));
      button.disabled = disabled || completionPending(taskFor(button.dataset.startTask)) || hasCheckin(button.dataset.startTask) || state.sessions?.some(session => session.id === state.activeSessionId && session.taskId === button.dataset.startTask);
    });
    document.querySelectorAll("[data-complete-task]").forEach((button) => { button.disabled = disabled || completingTasks.has(button.dataset.completeTask) || hasCheckin(button.dataset.completeTask); });
    document.querySelectorAll("[data-confirm-completion]").forEach((button) => { button.disabled = disabled || completingTasks.has(button.dataset.confirmCompletion); });
    document.querySelectorAll("[data-plan-task], #reschedule-form button[type=submit], [data-reschedule-preset], #task-comment-form button, #task-comment-list button").forEach(button => { button.disabled = disabled; });
    document.querySelectorAll("#add-time-record, #task-add-time, #correct-active-time, [data-edit-session], #save-session").forEach(button => { button.disabled = disabled; });
    const reviewLocked = Number.isFinite(state?.reviewSchedule?.editableAt) && state.reviewSchedule.editableAt > now();
    for (const id of ["daily-review-time", "weekly-review-time", "week-start", "save-review-settings"]) $(id).disabled = disabled || reviewLocked;
    if (typeof renderCelebration === "function") renderCelebration();
    if (typeof renderOverduePrompt === "function") renderOverduePrompt();
  }
  function taskInScope(task) {
    return task?.source === "manual" && !task.deletedAt && !task.projectArchived;
  }
  function taskIsToday(task, day = localDate()) {
    if (!taskInScope(task) || task.archived || task.completedAt) return false;
    if (task.scheduleMode === "daily") return task.dailyOverrideDate ? task.dailyOverrideDate === day : Number.isFinite(task.createdAt) && day >= localDate(task.createdAt);
    return task.plannedDate === day;
  }
  function renderTaskList(element, markup) {
    if (element.innerHTML === markup) return;
    const focused = document.activeElement;
    const actionKeys = ["startTask", "stopTask", "editTask", "completeTask", "confirmCompletion", "planTask"];
    const key = focused && element.contains(focused) ? actionKeys.find(key => focused.dataset?.[key] !== undefined) : null;
    const taskId = key ? focused.closest("[data-task-id]")?.dataset.taskId : null;
    const slotId = key ? focused.closest("[data-saved-plan-slot]")?.dataset.savedPlanSlot : null;
    const actionId = key ? focused.dataset[key] : null;
    element.innerHTML = markup;
    if (!key) return;
    const scope = slotId ? element.querySelector(`[data-saved-plan-slot="${slotId}"]`) || element : element;
    const controls = [...scope.querySelectorAll("button,input")];
    const replacement = controls.find(button => button.dataset[key] === actionId && !button.disabled)
      || [...scope.querySelectorAll("[data-task-id]")].find(row => row.dataset.taskId === taskId)?.querySelector("[data-edit-task]")
      || element.querySelector("[data-edit-task]")
      || (["today-task-list", "today-plan-view"].includes(element.id) ? $("today-tasks-heading") : $("new-task"));
    replacement?.focus({ preventScroll: true });
  }
  function groupTasksByProject(tasks) {
    const groups = new Map();
    for (const task of tasks) {
      const name = task.projectId && task.projectName || t("收集箱");
      const key = task.projectId || null;
      if (!groups.has(key)) {
        const prefix = name.match(/^\s*(\d+)/);
        groups.set(key, { id: key, name, number: prefix ? Number(prefix[1]) : Infinity, order: Number.isFinite(task.projectOrder) ? task.projectOrder : Infinity, tasks: [] });
      }
      groups.get(key).tasks.push(task);
    }
    // Preserve task order within each project, with numbered projects first.
    return [...groups.values()].sort((a, b) => a.number - b.number || a.order - b.order);
  }
  function renderProjectGroups(tasks, card, completed = false) {
    return groupTasksByProject(tasks).map((group) => {
      const sections = new Map();
      for (const task of group.tasks) {
        const key = task.sectionId || "";
        if (!sections.has(key)) sections.set(key, { name: task.sectionName || "", order: key ? task.sectionOrder ?? 999998 : -1, tasks: [] });
        sections.get(key).tasks.push(task);
      }
      const content = [...sections.values()].sort((a,b) => a.order-b.order).map(section => `${section.name ? `<h4 class="task-section-heading">${escape(section.name)}</h4>` : ""}${section.tasks.map(card).join("")}`).join("");
      return `<section class="task-project${completed ? " completed-project" : ""}" aria-label="${escape(group.name)}"><div class="task-project-heading"><h3>${escape(group.name)}</h3><span>${t("{0} 件", group.tasks.length)}</span></div><div class="project-task-list">${content}</div></section>`;
    }).join("");
  }
  function hasCheckin(id, day = localDate()) { return !!state?.checkins?.some((entry) => entry.taskId === id && entry.day === day && !entry.undoneAt); }
  function categoryFor(id) { return state?.categories?.find((category) => category.id === id) || null; }
  function categorySeconds(id, timestamp = now()) {
    const start = dayStart(timestamp), boundary = dayEnd(timestamp);
    const carryover = categoryFor(id)?.carryover;
    return (state?.sessions || []).reduce((total, session) => {
      const cutoff = session.categoryId === id ? timestamp
        : carryover?.taskId === session.taskId && dayStart(carryover.before) === start ? carryover.before : start;
      return total + Math.max(0, Math.min(session.end ?? timestamp, timestamp, cutoff, boundary) - Math.max(session.start, start)) / 1000;
    }, 0);
  }
  function quotaTarget(task) {
    const category = categoryFor(task?.categoryId);
    if (category && !category.archived) return { title: category.name, seconds: categorySeconds(category.id), quota: category.quotaSeconds || 0, shared: true };
    return { title: task?.title || "", seconds: dailySeconds(task?.id), quota: task?.quotaSeconds || 0, shared: false };
  }
  function completionPending(task) { return !!(task?.completionStatus || completionRequests[task?.id]); }
  function taskScheduleLabel(task) {
    if (task.scheduleMode === "daily") return t("{0}每天重复{1}", task.dailyOverrideDate ? t("{0} · 本次调整 · ", localizedDate(task.dailyOverrideDate)) : "", task.dueTime ? ` · ${task.dueTime}` : "");
    const date = `${localizedDate(task.plannedDate) || t("还没安排日期")}${task.dueTime ? ` ${task.dueTime}` : ""}`;
    if (!task.recurrence) return date;
    const rule = task.recurrence, unit = { day: t("天"), week: t("周"), month: t("个月"), year: t("年") }[rule.frequency] || t("次");
    const weekdays = rule.weekdays?.length ? t(" · 周{0}", rule.weekdays.map(day => ["", t("一"), t("二"), t("三"), t("四"), t("五"), t("六"), t("日")][day]).join(t("、"))) : "";
    const month = rule.monthPattern === "last-day" ? t(" · 月底") : rule.monthPattern === "nth-weekday" ? t(" · {0}个星期{1}", rule.ordinal === -1 ? t("最后一") : t("第{0}", rule.ordinal), ["", t("一"), t("二"), t("三"), t("四"), t("五"), t("六"), t("日")][rule.weekday]) : "";
    return `${date} · ${rule.basis === "completion" ? t("完成后 ") : t("每 ")}${rule.interval} ${unit}${weekdays}${month}`;
  }
  function taskCard(task, { library = false } = {}) {
    const active = activeSession()?.taskId === task.id;
    const complete = !!task.completedAt || hasCheckin(task.id);
    const pending = completionPending(task), waiting = completingTasks.has(task.id);
    const parent = taskFor(task.parentId);
    const target = quotaTarget(task), spent = dailySeconds(task.id);
    if (task.deletedAt) return `<article class="task-row library-task"><div class="task-title-line"><div class="task-main"><h3>${escape(task.title)}</h3><p class="task-meta">${t("已移到回收站 · 历史投入仍保留")}</p></div><button class="text-button" type="button" data-restore-task="${escape(task.id)}">${t("恢复任务")}</button></div></article>`;
    const dateLabel = library ? taskScheduleLabel(task) : task.dueTime || "";
    const otherMeta = [
      parent ? t("子任务 · {0}", parent.title) : null,
      task.projectArchived ? t("项目已归档") : null].filter(Boolean).join(" · ");
    const dateMeta = dateLabel ? library && canReschedule(task)
      ? `<button class="task-date" type="button" data-plan-task="${escape(task.id)}" data-plan-date="choose" aria-label="${t("调整日期：{0}", escape(task.title))}">${escape(dateLabel)}</button>`
      : escape(dateLabel) : "";
    const meta = [dateMeta, escape(otherMeta)].filter(Boolean).join(" · ");
    const timeText = spent > 0 ? durationText(spent) : "";
    const inlineTime = !library || active ? `<span class="task-time">${escape(timeText)}</span>` : "";
    const metaMarkup = meta || inlineTime ? `<p class="task-meta">${meta}${meta && timeText && inlineTime ? '<span class="task-meta-separator" aria-hidden="true"> · </span>' : ""}${inlineTime}</p>` : "";
    const readyToConfirm = pending && !waiting;
    const canComplete = taskInScope(task) && !task.archived && !task.completedAt;
    const check = (!library || canComplete || pending) ? `<button class="checkin-button${pending ? " is-pending" : ""}${complete ? " is-done" : ""}" type="button" ${readyToConfirm ? `data-confirm-completion="${escape(task.id)}"` : `data-complete-task="${escape(task.id)}"`} ${waiting || complete || !canComplete ? "disabled" : ""} aria-label="${pending ? t("确认打卡结果：") : t("完成并打卡：")}${escape(task.title)}">${complete ? "✓" : pending ? "…" : '<span aria-hidden="true">✓</span>'}</button>` : "";
    const canStart = !task.archived && !task.projectArchived && !complete && !pending;
    return `<article class="task-row${active ? " is-active" : ""}${pending ? " completion-pending" : ""}${library ? " library-task" : ""}${parent ? " is-subtask" : ""}" data-task-id="${escape(task.id)}"><div class="task-title-line">${check}<div class="task-main"><h3><button class="task-title-button" type="button" data-edit-task="${escape(task.id)}" aria-label="${t("任务详情：{0}", escape(task.title))}"><span>${escape(task.title)}</span><span class="task-open-label" aria-hidden="true">${t("详情")}</span></button></h3>${metaMarkup}${pending ? `<p class="completion-message">${waiting ? t("正在确认打卡…") : task.completionStatus === "uncertain" ? t("打卡结果待确认，点 … 安全确认") : t("正在等待确认，点 … 查看进度")}</p>` : ""}</div></div>${!library && (canStart || active) ? `<div class="task-card-bottom"><button class="focus-button${active ? " running" : ""}" type="button" ${active ? 'data-stop-task="true"' : `data-start-task="${escape(task.id)}"`}>${active ? t("结束") : t("计时")}</button></div>` : ""}${!library && target.quota > 0 && !target.shared ? `<div class="task-quota"><progress max="${target.quota}" value="${Math.min(target.quota, target.seconds)}" aria-label="${t("每日预算进度")}"></progress><span class="task-completion">${target.seconds >= target.quota ? t("预算已达成 · 可以切换") : t("每天 {0}", durationText(target.quota))}</span></div>` : ""}</article>`;
  }
  function renderCompletionRecovery() {
    if (!state) return;
    // Recovery stays visible even while today's task list is folded away.
    const pending = state.tasks.filter((task) => completionPending(task) && (!completingTasks.has(task.id) || task.completionStatus));
    $("completion-recovery").hidden = pending.length === 0;
    $("completion-recovery-list").innerHTML = pending.map((task) => {
      const busy = completingTasks.has(task.id);
      const canConfirm = !!(completionRequests[task.id]?.body?.requestId || task.completionRequestId);
      return `<div class="recovery-row"><div><h3>${escape(task.title)}</h3><p>${busy ? t("正在确认…") : task.completionStatus === "uncertain" ? t("尚未确认完成") : t("等待确认")}</p></div><button type="button" class="small-button" data-confirm-completion="${escape(task.id)}" ${busy ? "disabled" : ""}>${busy ? t("确认中…") : canConfirm ? t("确认打卡") : t("刷新确认")}</button></div>`;
    }).join("");
  }
  let todayProjectId = null;
  function showTodayProject(projectId) {
    todayProjectId = projectId;
    todayView = "list";
    if (activePanel !== "today") showPanel("today");
    renderToday(); renderControls();
    $("today-tasks-heading").focus();
  }
  function renderToday() {
    if (!state) return;
    renderCompletionRecovery();
    const day = localDate();
    const completedIds = new Set((state.checkins || []).filter((entry) => entry.day === day && !entry.undoneAt && taskInScope(taskFor(entry.taskId))).map((entry) => entry.taskId));
    const tasks = state.tasks.filter((task) => taskIsToday(task, day) && !completedIds.has(task.id));
    const total = tasks.length + completedIds.size;
    const project = (state.projects || []).find(item => item.id === todayProjectId && !item.archived);
    if (!project) todayProjectId = null;
    const visibleTasks = project ? tasks.filter(task => task.projectId === project.id) : tasks;
    const firstProject = !((state.projects || []).length || state.tasks.length || state.sessions?.length || state.checkins?.length);
    $("today-first-project").hidden = !firstProject;
    $("today-tasks-heading").textContent = project ? t("{0} · 今日待办", project.name) : t("待办");
    $("today-all-projects").hidden = !project;
    const isFirstProjectTask = project && !state.tasks.some(task => task.projectId === project.id && !task.deletedAt);
    $("today-add-task").textContent = isFirstProjectTask ? t("添加第一项任务") : t("新任务");
    $("today-checkin-count").textContent = completedIds.size;
    $("today-checkin-total").textContent = t("/ {0} 件", total);
    $("today-task-number").textContent = t("{0} 件", visibleTasks.length);
    const completedTasks = state.tasks.filter(task => completedIds.has(task.id) && (!project || task.projectId === project.id));
    const allDone = !visibleTasks.length && completedTasks.length > 0;
    renderTaskList($("today-task-list"), project ? visibleTasks.map(task => taskCard(task)).join("") : renderProjectGroups(visibleTasks, (task) => taskCard(task)));
    $("today-empty").hidden = firstProject || visibleTasks.length > 0;
    $("today-empty-title").textContent = allDone ? project ? t("这个项目的今日待办已完成") : t("今天的待办已完成") : project ? t("这个项目今天还没有待办") : t("今天还没有待办");
    $("today-empty-copy").textContent = allDone ? project ? t("今天为「{0}」安排的事，都做到了。", project.name) : t("今天答应自己的事，都一件件做到了。") : project ? t("添加一项任务，随时开始计时。") : t("留一点时间给重要的事，从一件小事开始。");
    $("today-empty-action").hidden = !!project || !state.tasks.some(task => taskInScope(task) && !task.completedAt && !task.archived);
    $("completed-tasks").hidden = completedTasks.length === 0;
    $("completed-count").textContent = completedTasks.length;
    $("completed-task-list").innerHTML = renderProjectGroups(completedTasks, (task) => `<div class="completed-row"><span aria-hidden="true">✓</span><span>${escape(task.title)}</span></div>`, true);
    renderTodayPlan(day);
    renderCategoryProgress();
  }
  const planSlots = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0") + ":00");
  const hourKindLabels = { free: "自由安排", short: "短任务", long: "长任务", rest: "休息" };
  function visiblePlanSlots(hours, blocks, expanded = null) {
    const slots = [];
    if (blocks.overnight) slots.push({ id: "overnight", tone: "free", label: t("跨夜") });
    for (let hour = 0; hour < 24;) {
      const tone = hours?.[hour] || "free";
      const empty = h => !blocks[h]?.note && !blocks[h]?.taskIds.length;
      // Combine empty hours only. A task or note always keeps its own hour.
      const compact = empty(hour) && (!expanded || (tone === "rest" && !expanded.has(hour)));
      let end = hour + 1;
      while (compact && end < 24 && empty(end) && (hours?.[end] || "free") === tone && !expanded?.has(end)) end++;
      const label = planSlots[hour] + "–" + (planSlots[end] || "24:00");
      slots.push({ id: String(hour), label, tone, end, folded: !!expanded && end > hour + 1 });
      hour = end;
    }
    return slots;
  }
  let todayView = "list", planDraft = null, planSelection = null;
  const planForToday = day => state?.day === day ? state.todayPlan : null;
  function renderTodayPlan(day = localDate()) {
    const showingPlan = todayView === "plan";
    $("today-list-view").hidden = showingPlan;
    $("today-plan-view").hidden = !showingPlan;
    $("edit-day-plan").hidden = !showingPlan;
    $("today-task-number").hidden = showingPlan;
    if (showingPlan) $("today-tasks-heading").textContent = t("待办");
    document.querySelectorAll("[data-today-view]").forEach(button => {
      const selected = button.dataset.todayView === todayView;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    if (!showingPlan) return;
    const blocks = planForToday(day)?.blocks || {};
    renderTaskList($("today-plan-view"), visiblePlanSlots(state.planHours, blocks).map(slot => {
      const block = blocks[slot.id];
      const tasks = (block?.taskIds || []).map(taskFor).filter(task => taskInScope(task) && !task.archived
        && (hasCheckin(task.id, day) || taskIsToday(task, day)));
      const note = block?.note || "";
      return `<section class="day-slot slot-${slot.tone}${tasks.length ? " has-tasks" : ""}" data-saved-plan-slot="${slot.id}" aria-label="${slot.label}"><div class="day-slot-heading"><h3>${slot.label}</h3>${note ? `<p>${escape(note)}</p>` : ""}</div>${tasks.map(task => taskCard(task)).join("")}</section>`;
    }).join(""));
  }
  function openDayPlan() {
    const day = localDate();
    const plan = planForToday(day);
    planDraft = { day, version: plan?.version || 0, blocks: structuredClone(plan?.blocks || {}),
      hours: state.planHours?.slice() || Array(24).fill("free"), expanded: new Set() };
    planSelection = null;
    $("day-plan-status").textContent = "";
    renderDayPlanEditor();
    if (!$("day-plan-editor").open) $("day-plan-editor").showModal();
    const hour = Number(calendar.zonedIso(now(), accountTimezone()).slice(11, 13));
    const current = [...$("day-plan-slots").children].find(row =>
      row.dataset.planSlot === String(hour) || (Number(row.dataset.expandFrom) <= hour && Number(row.dataset.expandTo) > hour));
    if (current) {
      const slots = $("day-plan-slots");
      slots.scrollTop = current.getBoundingClientRect().top - slots.getBoundingClientRect().top + slots.scrollTop - 4;
    }
  }
  function renderDayPlanEditor() {
    if (!planDraft) return;
    const tasks = state.tasks.filter(task => taskIsToday(task, planDraft.day) && !hasCheckin(task.id, planDraft.day));
    const counts = new Map();
    for (const block of Object.values(planDraft.blocks)) for (const id of block.taskIds) counts.set(id, (counts.get(id) || 0) + 1);
    $("day-plan-task-pool").innerHTML = tasks.length ? tasks.map(task => {
      const count = counts.get(task.id) || 0;
      return `<div class="plan-pool-task${count ? "" : " is-unassigned"}"><span class="plan-drag-handle" data-plan-drag="${escape(task.id)}" aria-hidden="true"></span><button type="button" data-plan-pick="${escape(task.id)}" aria-pressed="${planSelection === task.id}"><span>${escape(task.title)}</span><small>${count ? t("已排 {0} 段", count) : t("待安排")}</small></button></div>`;
    }).join("") : `<p class="micro">${t("今天没有待安排的任务。")}</p>`;
    $("day-plan-slots").innerHTML = visiblePlanSlots(planDraft.hours, planDraft.blocks, planDraft.expanded).map(slot => {
      if (slot.folded) return `<button type="button" class="day-slot slot-rest folded-hours" data-expand-from="${slot.id}" data-expand-to="${slot.end}" aria-label="${t("展开休息时段 {0}", slot.label)}">${slot.label}<span aria-hidden="true">＋</span></button>`;
      const block = planDraft.blocks[slot.id];
      const assignments = (block?.taskIds || []).map(id => {
        const task = taskFor(id);
        const title = escape(task?.title || t("任务不可用"));
        const movable = task && taskIsToday(task, planDraft.day) && !hasCheckin(id, planDraft.day);
        return `<li>${movable ? `<span class="plan-drag-handle" data-plan-drag="${escape(id)}" data-plan-from="${slot.id}" aria-hidden="true"></span>` : ""}<span>${title}${hasCheckin(id, planDraft.day) ? ' <span aria-hidden="true">✓</span>' : ""}</span><button class="plan-remove" type="button" data-plan-remove="${escape(id)}" data-plan-from="${slot.id}" aria-label="${t("移出时段：{0}", title)}">×</button></li>`;
      }).join("");
      return `<div class="day-slot slot-${slot.tone}" data-plan-slot="${slot.id}"><button class="plan-slot-target" type="button" data-plan-add="${slot.id}" ${planSelection ? "" : "aria-disabled=\"true\""} aria-label="${t("分配到 {0}", slot.label)}"><span>${slot.label}</span>${planSelection ? '<span aria-hidden="true">＋</span>' : ""}</button>${assignments ? `<ul>${assignments}</ul>` : ""}<input class="plan-slot-note" type="text" maxlength="180" data-plan-note="${slot.id}" aria-label="${t("{0} 的备注", slot.label)}" placeholder="${escape(t("时段备注"))}" value="${escape(block?.note || "")}"></div>`;
    }).join("");
    $("reload-day-plan").hidden = true;
  }
  function planDraftBlock(slot) {
    return (planDraft.blocks[slot] ||= { taskIds: [], note: "" });
  }
  function assignPlanTask(id, slot, from = null) {
    if (!planDraft || slot === from || planDraft.blocks[slot]?.taskIds.includes(id)) return false;
    const task = taskFor(id);
    if (!task || !taskIsToday(task, planDraft.day) || hasCheckin(id, planDraft.day)) return false;
    const block = planDraftBlock(slot);
    if (block.taskIds.length >= 100) return false;
    block.taskIds.push(id);
    if (from) planDraftBlock(from).taskIds = planDraftBlock(from).taskIds.filter(taskId => taskId !== id);
    renderDayPlanEditor();
    $("day-plan-status").textContent = t("已安排到 {0}", visiblePlanSlots(planDraft.hours, planDraft.blocks, planDraft.expanded).find(item => item.id === slot).label);
    return true;
  }
  async function saveDayPlanEditor() {
    if (!planDraft || busy) return;
    const draft = planDraft;
    const confirmed = await mutate("/api/day-plan", { day: draft.day, expectedPlanVersion: draft.version, planHours: draft.hours.slice(), blocks: structuredClone(draft.blocks) }, t("时段已保存。"));
    if (planDraft !== draft) return;
    if (confirmed) { $("day-plan-editor").close(); return; }
    const changed = draft.day !== localDate() || (planForToday(draft.day)?.version || 0) !== draft.version;
    $("reload-day-plan").hidden = !changed || !!pendingMutation;
    $("day-plan-status").textContent = changed && !pendingMutation ? t("时段安排已更新，请载入最新安排。")
      : pendingMutation ? t("保存结果待确认。关闭后可在页面顶部重试确认。") : t("暂未保存，请核对任务和连接后重试。");
  }
  function registerDayPlanEditor() {
    const editor = $("day-plan-editor"), slots = $("day-plan-slots");
    let drag = null, animation = 0;
    function showDropTarget(target) {
      if (drag.target === target) return;
      drag.target?.classList.remove("is-drop-target");
      drag.target = target;
      drag.target?.classList.add("is-drop-target");
    }
    function updateDrag() {
      if (!drag?.moved) return;
      const bounds = slots.getBoundingClientRect();
      const inColumn = drag.x >= bounds.left && drag.x <= bounds.right;
      if (inColumn && drag.y >= bounds.top && drag.y <= bounds.bottom) {
        const edge = Math.min(36, bounds.height / 4);
        if (drag.y < bounds.top + edge) slots.scrollTop -= 10;
        if (drag.y > bounds.bottom - edge) slots.scrollTop += 10;
        showDropTarget(document.elementFromPoint(drag.x, drag.y)?.closest("[data-plan-slot]") || null);
      } else showDropTarget(null);
      animation = requestAnimationFrame(updateDrag);
    }
    function finishDrag(event, commit) {
      if (!drag || (event && drag.pointer !== event.pointerId)) return;
      cancelAnimationFrame(animation);
      const { id, from, target, handle, pointer, moved } = drag;
      showDropTarget(null);
      editor.classList.remove("is-dragging");
      drag = null;
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
      if (commit && moved && target) assignPlanTask(id, target.dataset.planSlot, from);
    }
    editor.addEventListener("pointerdown", event => {
      const handle = event.target.closest("[data-plan-drag]");
      if (!handle || drag || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      drag = { handle, pointer: event.pointerId, id: handle.dataset.planDrag, from: handle.dataset.planFrom,
        startX: event.clientX, startY: event.clientY, moved: false, target: null };
    });
    editor.addEventListener("pointermove", event => {
      if (drag?.pointer !== event.pointerId) return;
      drag.x = event.clientX; drag.y = event.clientY;
      if (drag.moved || Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
      drag.moved = true;
      editor.classList.add("is-dragging");
      updateDrag();
    });
    editor.addEventListener("pointerup", event => finishDrag(event, true));
    editor.addEventListener("pointercancel", event => finishDrag(event, false));
    editor.addEventListener("lostpointercapture", event => finishDrag(event, false));
    editor.addEventListener("input", event => {
      if (planDraft && event.target.dataset.planNote) planDraftBlock(event.target.dataset.planNote).note = event.target.value;
    });
    editor.addEventListener("click", event => {
      if (!planDraft) return;
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.expandFrom) {
        const start = Number(button.dataset.expandFrom);
        for (let h = start; h < Number(button.dataset.expandTo); h++) planDraft.expanded.add(h);
        renderDayPlanEditor();
        slots.querySelector(`[data-plan-add="${start}"]`)?.focus();
        return;
      }
      const { planPick, planAdd, planRemove, planFrom } = button.dataset;
      if (planPick) {
        planSelection = planSelection === planPick ? null : planPick;
        renderDayPlanEditor();
        [...editor.querySelectorAll("[data-plan-pick]")].find(item => item.dataset.planPick === planPick)?.focus({ preventScroll: true });
      }
      if (planAdd && planSelection && assignPlanTask(planSelection, planAdd)) {
        slots.querySelector(`[data-plan-add="${planAdd}"]`)?.focus({ preventScroll: true });
      }
      if (planRemove) {
        const block = planDraftBlock(planFrom);
        block.taskIds = block.taskIds.filter(id => id !== planRemove);
        renderDayPlanEditor();
        slots.querySelector(`[data-plan-add="${planFrom}"]`)?.focus({ preventScroll: true });
      }
    });
    editor.addEventListener("close", () => { finishDrag(null, false); planDraft = null; planSelection = null; });
    const hoursDialog = $("plan-hours-editor");
    const grid = $("plan-hours-grid");
    const palette = [...$("hour-kinds").querySelectorAll("button")];
    let selectedKind = "short", pendingHours;
    function paintHours() {
      for (const button of palette) button.setAttribute("aria-pressed", String(button.dataset.hourKind === selectedKind));
      for (const button of grid.children) {
        const hour = Number(button.dataset.hour);
        const kind = pendingHours[hour];
        button.className = "slot-" + kind;
        button.setAttribute("aria-label", planSlots[hour] + " · " + t(hourKindLabels[kind]));
        button.setAttribute("aria-pressed", String(kind === selectedKind));
      }
    }
    $("open-plan-hours").addEventListener("click", () => {
      if (!planDraft || busy) return;
      pendingHours = planDraft.hours.slice();
      selectedKind = "short";
      grid.innerHTML = planSlots.map((label, h) => `<button type="button" data-hour="${h}">${label}</button>`).join("");
      paintHours();
      hoursDialog.showModal();
    });
    for (const button of palette) button.addEventListener("click", () => {
      selectedKind = button.dataset.hourKind;
      paintHours();
    });
    grid.addEventListener("click", event => {
      const target = event.target.closest("[data-hour]");
      if (!target) return;
      const hour = Number(target.dataset.hour);
      pendingHours[hour] = pendingHours[hour] === selectedKind ? "free" : selectedKind;
      paintHours();
    });
    $("reset-plan-hours").addEventListener("click", () => { pendingHours.fill("free"); paintHours(); });
    $("cancel-plan-hours").addEventListener("click", () => hoursDialog.close());
    $("apply-plan-hours").addEventListener("click", () => {
      hoursDialog.close();
      if (!planDraft) return;
      planDraft.hours = pendingHours;
      planDraft.expanded.clear();
      renderDayPlanEditor();
    });
    $("edit-day-plan").addEventListener("click", openDayPlan);
    $("reload-day-plan").addEventListener("click", openDayPlan);
    $("close-day-plan").addEventListener("click", () => editor.close());
    $("save-day-plan").addEventListener("click", saveDayPlanEditor);
  }
  function budgetWeekSeconds(target, timestamp = now()) {
    const first = state?.settings?.weekStart || 1;
    const start = startOfLocalDate(calendar.weekStartDay(localDate(timestamp), first));
    const carryover = target.kind === "category" ? categoryFor(target.id)?.carryover : null;
    const seen = new Set();
    let milliseconds = 0;
    for (const session of state?.sessions || []) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      if (!Number.isFinite(session.start) || session.end != null && !Number.isFinite(session.end)) continue;
      let from = start, until = timestamp;
      const matches = target.kind === "task" ? session.taskId === target.id : session.categoryId === target.id;
      if (!matches) {
        if (carryover?.taskId !== session.taskId || !Number.isFinite(carryover.before)) continue;
        from = Math.max(start, dayStart(carryover.before));
        until = Math.min(timestamp, carryover.before);
      }
      milliseconds += Math.max(0, Math.min(session.end ?? timestamp, until) - Math.max(session.start, from));
    }
    return Math.floor(milliseconds / 1000);
  }
  function renderCategoryProgress() {
    const day = localDate();
    const targets = [
      ...(state?.categories || []).filter((category) => !category.archived && category.quotaSeconds > 0)
        .map((category) => ({ kind: "category", id: category.id, title: category.name, quota: category.quotaSeconds, seconds: categorySeconds(category.id) })),
      ...(state?.tasks || []).filter((task) => taskInScope(task) && !task.archived
        && (!task.completedAt || localDate(task.completedAt) === day))
        .map((task) => ({ kind: "task", id: task.id, ...quotaTarget(task) })).filter((target) => !target.shared && target.quota > 0),
    ];
    $("today-targets").hidden = targets.length === 0;
    $("quota-target-count").textContent = t("达标 {0} / {1}", targets.filter(target => target.seconds >= target.quota).length, targets.length);
    const progress = $("category-progress");
    const focusedProject = progress.contains(document.activeElement) ? document.activeElement?.dataset?.todayProject : null;
    const focusedBudget = progress.contains(document.activeElement) ? document.activeElement?.dataset?.editProject : null;
    const markup = targets.map((target, index) => {
      const reached = target.seconds >= target.quota;
      const actual = target.quota % 60 ? quotaDuration(target.seconds) : durationText(target.seconds);
      const project = target.kind === "category" && (state.projects || []).find(item => categoryFor(target.id)?.projectId === item.id && !item.archived);
      const title = project
        ? `<button class="budget-project-link" type="button" data-today-project="${escape(project.id)}" aria-label="${t("查看{0}的今日待办", escape(target.title))}"><span>${escape(target.title)}</span><svg class="budget-chevron" viewBox="0 0 10 14" aria-hidden="true"><path d="m3 3 4 4-4 4"/></svg></button>`
        : escape(target.title);
      const percent = Math.floor(target.seconds * 100 / target.quota);
      const percentLabel = t("已投入预算的{0}%", percent);
      const limit = budgetCardDuration(target.quota, true);
      const budget = project
        ? `<button class="budget-adjust-button" type="button" data-edit-project="${escape(project.id)}" aria-label="${t("调整{0}的每日预算，当前{1}", escape(target.title), quotaDuration(target.quota))}">${limit}</button>`
        : `<span>${limit}</span>`;
      return `<article class="category-progress-card budget-ring-card${reached ? " reached" : ""}" data-progress-${target.kind}="${escape(target.id)}" data-quota-tone="${index % 4}">
        <div class="budget-dial">
          <svg class="budget-ring" viewBox="0 0 52 52" aria-hidden="true">
            <circle cx="26" cy="26" r="22"/>
            <circle class="budget-ring-fill" cx="26" cy="26" r="22" pathLength="100" stroke-dasharray="${Math.min(100, percent)} 100" transform="rotate(-90 26 26)"/>
          </svg>
          <span class="budget-percent" aria-hidden="true">${percent}%</span>
          <progress class="visually-hidden" max="${target.quota}" value="${Math.min(target.seconds, target.quota)}"
            aria-label="${t("{0}今天已投入{1}，每日预算{2}", escape(target.title), actual, quotaDuration(target.quota))}" aria-valuetext="${percentLabel}"></progress>
        </div>
        <h3>${title}</h3>
        <div class="budget-ring-time"><strong>${budgetCardDuration(target.seconds, target.quota % 60 !== 0)}</strong><span aria-hidden="true">/</span>${budget}</div>
        <small class="budget-accumulation">${t("本周 {0}", budgetCardDuration(budgetWeekSeconds(target), target.quota % 60 !== 0))}</small>
      </article>`;
    }).join("");
    if (progress._budgetMarkup !== markup) {
      progress.innerHTML = markup;
      progress._budgetMarkup = markup;
      if (focusedProject) [...progress.querySelectorAll("[data-today-project]")].find(button => button.dataset.todayProject === focusedProject)?.focus({ preventScroll: true });
      if (focusedBudget) [...progress.querySelectorAll("[data-edit-project]")].find(button => button.dataset.editProject === focusedBudget)?.focus({ preventScroll: true });
    }
  }
  function renderTodayEncouragement(total, reached, targetCount, bestProgress) {
    const note = $("today-encouragement");
    const completed = new Set((state?.checkins || []).filter(entry => entry.day === localDate()
      && !entry.undoneAt && taskInScope(taskFor(entry.taskId))).map(entry => entry.taskId)).size;
    let copy = t("留一点时间给重要的事，今天也可以从小处开始。");
    if (targetCount && reached === targetCount) copy = t("今天的预算都达到了。你为重要的事留住了时间。");
    else if (reached) copy = t("今天已有 {0} 项投入达标。每次留出的时间，都在累积。", reached);
    else if (bestProgress >= 0.75) copy = t("有一项预算快达标了。刚才的投入，已经把目标拉近了。");
    else if (bestProgress >= 0.5) copy = t("有一项预算过半了。你正在把重要的事做进日常。");
    else if (bestProgress >= 0.25) copy = t("有一项预算走了四分之一。积累就是这样开始的。");
    else if (total >= 60) copy = t("今天已经留出了一段时间。这一段，算数。");
    else if (completed) copy = completed === 1 ? t("今天已做成一件事。每一步推进，都算数。")
      : t("今天已做成 {0} 件事。每一步推进，都算数。", completed);
    if (note.textContent !== copy) note.textContent = copy;
    note.hidden = false;
  }
  function renderTimer() {
    if (!state) return;
    const current = activeSession();
    const task = current ? taskFor(current.taskId) : null;
    $("active-timer-card").hidden = !current;
    const finish = $("complete-current-task");
    finish.hidden = !task || !!task.completedAt || hasCheckin(task.id) || (completionPending(task) && !completingTasks.has(task.id)) || task.archived || task.deletedAt || task.projectArchived;
    if (current && !finish.hidden) { finish.dataset.completeTask = current.taskId; finish.setAttribute("aria-label", `${completingTasks.has(task.id) ? t("正在确认完成") : t("完成任务")}：${task.title}`); }
    else delete finish.dataset.completeTask;
    if (current) {
      const elapsed = Math.max(0, (now() - current.start) / 1000);
      const clock = clockText(elapsed);
      const target = quotaTarget(task);
      $("timer-display").innerHTML = `${clock.hours}:${clock.minutes}<span>:${clock.seconds}</span>`;
      $("timer-display").setAttribute("aria-label", t("本段已用 {0}", durationText(elapsed)));
      $("current-task").textContent = task?.title || t("正在进行的任务");
      $("timer-day-total").textContent = target.shared ? target.title : "";
      const remaining = Math.ceil(target.quota - target.seconds);
      $("timer-caption").textContent = !target.quota ? ""
        : remaining > 0 ? t("距达标还差 {0}", quotaDuration(remaining))
        : t("{0}的预算已达标。", target.shared ? target.title : t("今日"));
      $("timer-footnote").textContent = task && !taskIsToday(task) ? t("这项任务不在今天清单，计时仍可正常结束。") : "";
    }
    const total = dailySeconds(null);
    $("today-duration").textContent = total ? t("已投入 {0}", durationText(total)) : t("尚未计时");
    $("today-date").textContent = dateOf(now(), true);
    for (const row of document.querySelectorAll("[data-task-id]")) {
      const task = taskFor(row.dataset.taskId);
      if (!task) continue;
      const spent = dailySeconds(task.id);
      const time = row.querySelector(".task-time");
      if (time) time.textContent = spent > 0 ? durationText(spent) : "";
      const progress = row.querySelector("progress");
      if (progress) { const target = quotaTarget(task); progress.value = Math.min(target.quota, target.seconds); row.querySelector(".task-completion").textContent = target.seconds >= target.quota ? t("预算已达成 · 可以切换") : t("每天 {0}", durationText(target.quota)); }
    }
    const quotaCards = document.querySelectorAll("[data-progress-category], [data-progress-task]");
    let reachedCount = 0, bestProgress = 0;
    for (const card of quotaCards) {
      const category = categoryFor(card.dataset.progressCategory);
      const target = category ? { title: category.name, quota: category.quotaSeconds, seconds: categorySeconds(category.id) } : quotaTarget(taskFor(card.dataset.progressTask));
      const { seconds, quota } = target;
      const reached = seconds >= quota;
      const actual = quota % 60 ? quotaDuration(seconds) : durationText(seconds);
      const percent = Math.floor(seconds * 100 / quota);
      card.querySelector("strong").textContent = budgetCardDuration(seconds, quota % 60 !== 0);
      card.querySelector("progress").value = Math.min(seconds, quota);
      card.querySelector("progress").setAttribute("aria-label", t("{0}今天已投入{1}，每日预算{2}", target.title, actual, quotaDuration(quota)));
      card.querySelector("progress").setAttribute("aria-valuetext", t("已投入预算的{0}%", percent));
      card.querySelector(".budget-ring-fill").setAttribute("stroke-dasharray", `${Math.min(100, percent)} 100`);
      card.querySelector(".budget-percent").textContent = `${percent}%`;
      const accumulation = card.querySelector(".budget-accumulation");
      if (accumulation) accumulation.textContent = t("本周 {0}", budgetCardDuration(budgetWeekSeconds({ kind: category ? "category" : "task", id: category?.id || card.dataset.progressTask }), quota % 60 !== 0));
      card.classList.toggle("reached", reached);
      if (reached) reachedCount++;
      if (quota > 0) bestProgress = Math.max(bestProgress, seconds / quota);
    }
    if (quotaCards.length) $("quota-target-count").textContent = t("达标 {0} / {1}", reachedCount, quotaCards.length);
    renderTodayEncouragement(total, reachedCount, quotaCards.length, bestProgress);
    if (renderedDay && renderedDay !== localDate()) { renderedDay = localDate(); renderToday(); renderControls(); }
  }
  function taskMatchesDate(task, filter = taskDateFilter, chosenDate = taskFilterDate, today = localDate()) {
    if (filter === "all") return true;
    const plus = days => dayAfter(today, days);
    let date = task.dailyOverrideDate || task.plannedDate;
    if (task.scheduleMode === "daily" && !task.dailyOverrideDate) {
      const candidate = filter === "tomorrow" ? plus(1) : filter === "date" ? chosenDate : today;
      date = Number.isFinite(task.createdAt) && candidate >= localDate(task.createdAt) ? candidate : null;
    }
    if (filter === "undated") return !date && task.scheduleMode !== "daily";
    if (filter === "overdue") return !!date && date < today && !hasCheckin(task.id, today);
    if (filter === "today") return date === today;
    if (filter === "tomorrow") return date === plus(1);
    if (filter === "next7") return !!date && date >= today && date < plus(7);
    if (filter === "date") return !!chosenDate && date === chosenDate;
    return true;
  }
  function renderTasks() {
    if (!state) return;
    const query = $("task-search").value.trim().toLocaleLowerCase(), day = localDate();
    const matching = state.tasks.filter((task) => {
      if (taskProjectFilter && (task.source !== "manual" || task.projectId !== taskProjectFilter)) return false;
      if (taskFilter === "deleted") { if (task.source !== "manual" || !task.deletedAt) return false; }
      else if (taskFilter === "archived") { if ((!taskInScope(task) && !(task.source === "manual" && task.projectArchived && !task.deletedAt)) || !(task.archived || task.projectArchived)) return false; }
      else {
        if (!taskInScope(task) || task.archived || task.completedAt) return false;
        const date = task.dailyOverrideDate || task.plannedDate;
        if (taskFilter === "overdue" && (!date || date >= day || hasCheckin(task.id))) return false;
        if (taskFilter === "undated" && (date || task.scheduleMode === "daily")) return false;
      }
      return taskMatchesDate(task) && (!query || [task.title, task.notes, task.projectName, taskFor(task.parentId)?.title, categoryFor(task.categoryId)?.name, ...(task.labels || [])].filter(Boolean).join(" ").toLocaleLowerCase().includes(query));
    });
    $("task-status-filter").value = taskFilter;
    $("task-date-filter").value = taskDateFilter;
    $("task-filter-date").hidden = taskDateFilter !== "date";
    $("task-empty").hidden = matching.length > 0;
    $("task-empty-title").textContent = query ? t("没有找到这件事") : taskFilter === "deleted" ? t("回收站是空的") : t("这里暂时没有任务");
    $("task-empty-copy").textContent = query ? t("换个任务名称、备注或项目关键词试试。") : taskFilter === "archived" ? t("归档的任务和项目会收在这里。") : taskFilter === "deleted" ? t("移到回收站的任务可以恢复，时间记录会保留。") : taskFilter === "overdue" ? t("没有已逾期的待办。") : taskFilter === "undated" ? t("新建时可以不选日期，先把想法记下来。") : t("点右上角新建，先记下一件想做的事。");
    $("clear-task-view").hidden = !query && taskFilter === "all" && taskDateFilter === "all" && !taskProjectFilter;
    $("clear-task-view").textContent = query ? t("清除搜索与筛选") : t("清除筛选");
    if (!query && taskDateFilter !== "all") $("task-empty-copy").textContent = t("这个日期范围没有任务，可以换个日期看看。");
    $("task-list-note").textContent = matching.length ? t("{0} 项{1}", matching.length, taskFilter === "archived" ? t("归档任务") : taskFilter === "deleted" ? t("已删除任务") : t("待办")) : "";
    const projectScope = $("task-project-scope");
    projectScope.hidden = !taskProjectFilter;
    $("task-project-name").textContent = (state.projects || []).find(project => project.id === taskProjectFilter)?.name || t("项目");
    $("show-more-tasks").hidden = matching.length <= taskLimit;
    const ordered = groupTasksByProject(matching).flatMap((group) => {
      const result = [], remaining = new Map(group.tasks.map(task => [task.id, task]));
      const visit = task => { if (!remaining.delete(task.id)) return; result.push(task); for (const child of group.tasks) if (child.parentId === task.id) visit(child); };
      for (const task of group.tasks) if (!remaining.has(task.parentId)) visit(task);
      for (const task of remaining.values()) visit(task);
      return result;
    });
    renderTaskList($("task-list"), renderProjectGroups(ordered.slice(0, taskLimit), (task) => taskCard(task, { library: true })));
  }
  function renderProjects() {
    reconcileTaskProjectDraft();
    const projects = state?.projects || [], active = projects.filter(project => !project.archived).sort((a, b) => a.order - b.order);
    $("project-empty").hidden = active.length > 0;
    $("project-list").innerHTML = active.map(project => `<article class="project-library-card"><button class="project-task-entry" type="button" data-project-tasks="${escape(project.id)}" aria-label="${t("查看{0}的任务", escape(project.name))}"><span class="project-symbol" aria-hidden="true">▤</span><span class="project-task-copy"><strong>${escape(project.name)}</strong><span>${t("{0} 项待办{1}", state.tasks.filter(task => task.source === "manual" && task.projectId === project.id && !task.deletedAt && !task.archived && !task.completedAt).length, project.quotaMinutes > 0 ? t(" · 每天 {0}", durationText(project.quotaMinutes * 60)) : "")}</span></span><span class="project-task-chevron" aria-hidden="true">›</span></button><button class="task-edit" type="button" data-edit-project="${escape(project.id)}" aria-label="${t("编辑项目{0}", escape(project.name))}">${t("编辑")}</button></article>`).join("");
    const archived = projects.filter(project => project.archived);
    $("archived-projects").hidden = !archived.length;
    $("archived-project-list").innerHTML = archived.map(project => `<div class="archived-category-row"><h3>${escape(project.name)}</h3><button class="small-button" type="button" data-restore-project="${escape(project.id)}">${t("恢复项目")}</button></div>`).join("");
  }
  function renderCompletionHistory() {
    if (!state) return;
    const query = $("history-search").value.trim().toLocaleLowerCase();
    const latest = new Map();
    for (const entry of state.checkins || []) if (!entry.undoneAt && (!latest.has(entry.taskId) || latest.get(entry.taskId).completedAt < entry.completedAt)) latest.set(entry.taskId, entry);
    const entries = [...(state.checkins || [])].filter(entry => !entry.undoneAt && (!query || [entry.title || taskFor(entry.taskId)?.title, (Object.hasOwn(entry, "projectName") ? entry.projectName : taskFor(entry.taskId)?.projectName)].filter(Boolean).join(" ").toLocaleLowerCase().includes(query))).sort((a, b) => b.completedAt - a.completedAt);
    $("history-empty").hidden = entries.length > 0;
    $("history-empty-title").textContent = query ? t("没有找到完成记录") : t("还没有完成记录");
    $("history-empty-copy").textContent = query ? t("试试其他任务名称或项目。") : t("完成的任务会收在这里。");
    $("clear-history-search").hidden = !query;
    $("history-note").textContent = entries.length ? t("{0} 次完成", entries.length) : "";
    $("show-more-history").hidden = entries.length <= historyLimit;
    $("completion-history").innerHTML = entries.slice(0, historyLimit).map(entry => {
      const task = taskFor(entry.taskId), local = task?.source === "manual" && entry.source === "manual";
      const canUndo = local && entry.before && entry.after && !task.deletedAt && !task.archived && !task.projectArchived && latest.get(entry.taskId)?.id === entry.id;
      return `<article class="completion-history-row"><span class="history-check" aria-hidden="true">✓</span><div><h3>${escape(entry.title || task?.title || t("历史任务"))}</h3><p>${escape([(Object.hasOwn(entry, "projectName") ? entry.projectName : task?.projectName) || t("收集箱"), `${entry.day || localDate(entry.completedAt)} ${timeOf(entry.completedAt)}`, entry.occurrenceDate && entry.occurrenceDate !== entry.day ? t("原安排 {0}", entry.occurrenceDate) : null].filter(Boolean).join(" · "))}</p></div>${canUndo ? `<button class="text-button" type="button" data-reopen-task="${escape(entry.taskId)}" data-checkin-id="${escape(entry.id)}">${t("撤销完成")}</button>` : ""}</article>`;
    }).join("");
  }
  function updateScheduleFields(prefix) {
    const preset = $(`${prefix}-schedule`).value;
    const repeating = !["date", "legacy-daily"].includes(preset);
    $(`${prefix}-date-field`).hidden = false;
    const existing = prefix === "edit" && !!editingTaskId;
    const dateButton = existing && !taskScheduleDirty && canReschedule(taskFor(editingTaskId));
    $(`${prefix}-date`).readOnly = existing && !taskScheduleDirty;
    $(`${prefix}-date`).hidden = !!dateButton;
    $(`${prefix}-date`).disabled = !!dateButton;
    $(`${prefix}-date`).required = repeating && (!existing || taskScheduleDirty) && !$(`${prefix}-schedule-fields`).hidden;
    if (prefix === "edit") {
      $("edit-reschedule").hidden = !dateButton;
      $("edit-reschedule").textContent = taskDate(taskFor(editingTaskId)) || t("未安排日期");
      $("edit-reschedule").setAttribute("aria-label", t("调整日期，当前{0}", taskDate(taskFor(editingTaskId)) || t("未安排")));
      $("edit-date-label").setAttribute("for", dateButton ? "edit-reschedule" : "edit-date");
    }
    $(`${prefix}-date-label`).textContent = existing && !taskScheduleDirty ? t("日期") : repeating ? t("规则开始日期") : t("日期");
    $(`${prefix}-date-label`).classList.toggle("label-required", $(`${prefix}-date`).required);
    if (prefix === "edit") $("edit-new-date-label").classList.toggle("label-required", !existing && repeating);
    $(`${prefix}-recurrence-fields`).hidden = !repeating;
    if (prefix === "edit") {
      const frequencyLabel = { day: t("天"), week: t("周"), month: t("个月"), year: t("年") }[$("edit-frequency").value] || t("天");
      let summary = preset === "custom" ? t("每 {0} {1}", $("edit-interval").value, frequencyLabel) : ({ daily: t("每天"), weekdays: t("工作日"), weekly: t("每周"), monthly: t("每月"), yearly: t("每年") })[preset] || "";
      const monthly = preset === "monthly" || preset === "custom" && $("edit-frequency").value === "month";
      if (monthly && $("edit-month-pattern").value === "last-day") summary += t(" · 月末");
      if (monthly && $("edit-month-pattern").value === "nth-weekday") summary += t(" · {0}个周{1}", $("edit-ordinal").value === "-1" ? t("最后") : t("第{0}", $("edit-ordinal").value), ["", t("一"), t("二"), t("三"), t("四"), t("五"), t("六"), t("日")][Number($("edit-month-weekday").value)] || "");
      if ($("edit-basis").value === "completion") summary += t(" · 完成后循环");
      $("edit-rule-summary").textContent = summary;
      const extra = [$("edit-basis").value === "completion" ? t("完成后循环") : "", $("edit-end-date").value ? t("至 {0}", $("edit-end-date").value) : ""].filter(Boolean);
      $("edit-rule-summary").textContent = extra.join(" · ");
    }

    $(`${prefix}-interval-fields`).hidden = preset !== "custom";
    $(`${prefix}-interval`).disabled = preset !== "custom";
    const frequency = preset === "custom" ? $(`${prefix}-frequency`).value : preset === "weekly" || preset === "weekdays" ? "week" : preset === "monthly" ? "month" : preset === "yearly" ? "year" : "day";
    const fixedWeekdays = preset === "weekdays";
    $(`${prefix}-basis`).disabled = fixedWeekdays;
    if (fixedWeekdays) $(`${prefix}-basis`).value = "schedule";
    $(`${prefix}-weekdays`).hidden = !(frequency === "week" && !fixedWeekdays && $(`${prefix}-basis`).value === "schedule");
    $(`${prefix}-month-fields`).hidden = !repeating || frequency !== "month";
    $(`${prefix}-nth-fields`).hidden = $(`${prefix}-month-pattern`).value !== "nth-weekday";
    $(`${prefix}-recurrence-note`).textContent = frequency === "year" ? t("按开始日期的月、日循环；比如每隔 3 年。") : frequency === "month" && $(`${prefix}-month-pattern`).value === "nth-weekday" ? t("按原定日期计算；第五个星期几不存在的月份会跳过。") : frequency === "month" && $(`${prefix}-month-pattern`).value === "last-day" ? t("每次安排在目标月份的最后一天。") : frequency === "month" ? t("按原定日期循环时，31号遇到没有31号的月份会安排在月底，之后仍回到31号。完成会保留本次记录并安排下一次。") : fixedWeekdays ? t("每周一至周五出现。完成本次后自动安排下一个工作日。") : $(`${prefix}-basis`).value === "completion" ? t("从你实际完成的日期开始计算间隔；尚未完成时保留原日期。") : t("按原定日期计算；按周重复时会对齐所选星期。完成较晚时，安排到接下来尚未过去的一次。");
  }
  function showLibraryView(view) {
    libraryView = ["tasks", "projects"].includes(view) ? view : "tasks";
    for (const name of ["tasks", "projects"]) $(`library-${name}`).hidden = libraryView !== name;
    $("library-history").hidden = libraryView !== "tasks";
    if (libraryView === "projects") renderProjects(); else renderTasks();
    document.querySelectorAll("[data-library-view]").forEach((button) => { const selected = button.dataset.libraryView === libraryView; button.classList.toggle("selected", selected); button.setAttribute("aria-pressed", String(selected)); });
  }
  function latestUndoableCompletion(taskId) {
    const task = taskFor(taskId);
    if (task?.source !== "manual" || task.deletedAt || task.archived || task.projectArchived) return null;
    // Match the server's last appended, still-effective completion exactly.
    const entry = (state.checkins || []).filter(row => row.taskId === taskId && !row.undoneAt).at(-1);
    return entry?.source === "manual" && entry.before && entry.after ? entry : null;
  }
  let celebrationEffort = null;
  let celebrationReschedule = null;
  const effortReceiptsShown = new Set();
  function effortReceiptFor(sessionId, snapshot = state) {
    const session = snapshot?.sessions?.find(row => row.id === sessionId);
    if (!session || !Number.isFinite(session.start) || !Number.isFinite(session.end) || session.end - session.start < 1000) return null;
    const weekStartDay = Number.isInteger(snapshot.settings?.weekStart) && snapshot.settings.weekStart >= 1 && snapshot.settings.weekStart <= 7 ? snapshot.settings.weekStart : 1;
    const timezone = accountTimezone(snapshot);
    const startOfWeek = timestamp => startOfLocalDate(calendar.weekStartDay(localDate(timestamp, timezone), weekStartDay), timezone);
    // An exact-midnight stop belongs to the period it closes. Delayed confirmations
    // retain this cutoff instead of absorbing time recorded after the stop.
    const weekStart = startOfWeek(session.end - 1);
    const categoryId = session.categoryId ?? null, task = snapshot.tasks?.find(row => row.id === session.taskId);
    const category = categoryId === null ? null : snapshot.categories?.find(row => row.id === categoryId);
    const rawLabel = categoryId === null ? task?.title : category?.name;
    const scopeLabel = typeof rawLabel === "string" && rawLabel.trim() && rawLabel.length <= 36
      ? rawLabel : categoryId === null ? t("这项任务") : t("这个项目");
    const seen = new Set();
    let milliseconds = 0;
    for (const row of snapshot.sessions || []) {
      if (typeof row.id !== "string" || seen.has(row.id)) continue;
      seen.add(row.id);
      if (!Number.isFinite(row.start) || row.end !== null && row.end !== undefined && !Number.isFinite(row.end)) continue;
      let from = weekStart, until = session.end;
      const matches = categoryId === null ? row.taskId === session.taskId : (row.categoryId ?? null) === categoryId;
      if (!matches) {
        const carryover = category?.carryover;
        if (carryover?.taskId !== row.taskId || !Number.isFinite(carryover.before)) continue;
        from = Math.max(from, dayStart(carryover.before, timezone));
        until = Math.min(until, carryover.before);
      }
      milliseconds += Math.max(0, Math.min(row.end ?? session.end, until) - Math.max(row.start, from));
    }
    const seconds = Math.floor((session.end - session.start) / 1000), weekSeconds = Math.floor(milliseconds / 1000);
    const weekDay = localDate(weekStart, timezone);
    const weekLabel = startOfWeek(now()) === weekStart ? t("本周") : `${dateOnCalendar(weekDay)}—${dateOnCalendar(dayAfter(weekDay, 6))}`;
    return { sessionId: session.id, taskId: session.taskId, categoryId, start: session.start, end: session.end,
      seconds, weekSeconds, weekStart, weekLabel, scopeLabel,
      title: t("为「{0}」又留出了 {1}。", scopeLabel, durationText(seconds)), copy: t("{0}已积累 {1}", weekLabel, durationText(weekSeconds)) };
  }
  function showEffortReceipt(sessionId) {
    const receipt = effortReceiptFor(sessionId);
    const key = receipt && `${receipt.sessionId}:${receipt.start}:${receipt.end}`;
    if (!receipt || effortReceiptsShown.has(key) || !$("celebration")) return false;
    effortReceiptsShown.add(key);
    celebrationEffort = receipt; celebrationCompletion = null; celebrationReschedule = null;
    celebrationReturnFocus = document.activeElement; celebrationInteracting = false;
    $("celebration").dataset.kind = "effort";
    $("celebration-title").textContent = receipt.title;
    $("close-celebration").setAttribute("aria-label", t("关闭投入提示"));
    $("celebration-copy").textContent = receipt.copy;
    $("celebration-error").hidden = true; $("celebration").hidden = false;
    renderCelebration(); return true;
  }
  function correctEffortReceipt() {
    if (!celebrationEffort || busy || pendingMutation || !connected || isOffline()) return;
    const sessionId = celebrationEffort.sessionId;
    dismissCelebration(); openSessionEditor({ sessionId });
  }
  function canNoteEffort(task) {
    if (task?.source !== "manual" || task.deletedAt || task.archived || task.projectArchived) return false;
    const modal = document.querySelector("dialog[open]");
    return !modal || modal.id === "task-editor" && editingTaskId === task.id;
  }
  function noteEffortProgress() {
    if (!celebrationEffort || busy || pendingMutation || !connected || isOffline()) return;
    const task = taskFor(celebrationEffort.taskId);
    if (!canNoteEffort(task)) return;
    const alreadyOpen = document.querySelector("dialog[open]")?.id === "task-editor";
    const returnFocus = celebrationReturnFocus;
    dismissCelebration({ restoreFocus: false });
    if (!alreadyOpen) openTaskEditor(task.id);
    $("task-comments-fold")._effortReturn = { taskId: task.id, closeEditor: !alreadyOpen, returnFocus };
    openSecondaryPage($("task-comments-fold"));
    $("task-comment-text").focus();
  }
  function placeCelebration() {
    const notice = $("celebration");
    if (notice.hidden) return;
    const modal = document.querySelector("dialog[open]");
    const page = [...document.querySelectorAll(".is-navigation-open")].filter(node => !modal || modal.contains(node)).at(-1);
    const surface = page || modal || document.body;
    if (notice.parentElement !== surface) surface.append(notice);
    notice.inert = false;
  }
  function dismissCelebration({ restoreFocus = true } = {}) {
    const notice = $("celebration"), focused = notice.contains(document.activeElement);
    const surface = notice.parentElement || document.body;
    const taskId = celebrationCompletion?.taskId || celebrationEffort?.taskId || celebrationReschedule?.taskId;
    clearTimeout(celebrationTimeout); notice.hidden = true;
    celebrationCompletion = null; celebrationEffort = null; celebrationReschedule = null; celebrationInteracting = false;
    if (focused && restoreFocus) {
      const previous = celebrationReturnFocus;
      const usable = button => button && surface.contains(button) && !button.disabled && !button.closest("[hidden], [inert]");
      const taskButton = [...document.querySelectorAll("[data-edit-task]")].find(button => button.dataset.editTask === taskId && usable(button));
      const pageBack = [...surface.querySelectorAll(".page-back")].find(usable);
      const modalClose = surface.tagName === "DIALOG" ? [...surface.querySelectorAll("button")].find(button => !notice.contains(button) && usable(button)) : null;
      const fallback = pageBack || modalClose || $(`panel-${activePanel}`)?.querySelector("h1");
      (previous?.isConnected && usable(previous) ? previous : taskButton || fallback)?.focus({ preventScroll: true });
    }
    celebrationReturnFocus = null;
    if (typeof maybePromptOverdue === "function") queueMicrotask(maybePromptOverdue);
  }
  function dismissCelebrationOutside(event) {
    const notice = $("celebration");
    if (!notice.hidden && !notice.contains(event.target)) dismissCelebration({ restoreFocus: false });
  }
  function scheduleCelebrationDismissal() {
    clearTimeout(celebrationTimeout);
    const notice = $("celebration"), ownPending = pendingMutation?.path === "/api/tasks/reopen" && pendingMutation.body.checkinId === celebrationCompletion?.checkinId;
    if (notice.hidden || celebrationReschedule || celebrationInteracting || notice.contains(document.activeElement) || ownPending) return;
    celebrationTimeout = setTimeout(dismissCelebration, 8000);
  }
  function renderCelebration() {
    if ($("celebration").hidden) return;
    const correction = $("celebration-edit-time"), addProgress = $("celebration-add-progress");
    if (celebrationReschedule) {
      const target = celebrationReschedule, receipt = taskFor(target.taskId)?.rescheduleUndo;
      const ownPending = pendingMutation?.path === "/api/tasks/reschedule/undo" && pendingMutation.body.rescheduleRequestId === target.requestId;
      if (!ownPending && receipt?.requestId !== target.requestId) { dismissCelebration(); return; }
      if (correction) correction.hidden = true;
      if (addProgress) addProgress.hidden = true;
      $("celebration-undo").hidden = false;
      const unavailable = isOffline() || !connected || (busy || !!pendingMutation) && !ownPending;
      $("celebration-undo").disabled = unavailable;
      $("celebration-undo").setAttribute("aria-disabled", String(unavailable || busy));
      $("celebration-undo").textContent = ownPending ? busy ? t("正在撤销…") : t("确认撤销") : t("撤销");
      $("celebration-title").textContent = ownPending ? busy ? t("正在撤销") : t("撤销待确认") : t("日期已调整");
      placeCelebration(); scheduleCelebrationDismissal(); return;
    }
    if (celebrationEffort) {
      const receipt = celebrationEffort, session = state.sessions?.find(row => row.id === receipt.sessionId);
      if (!session || session.start !== receipt.start || session.end !== receipt.end
        || session.taskId !== receipt.taskId || (session.categoryId ?? null) !== receipt.categoryId) { dismissCelebration(); return; }
      $("celebration-undo").hidden = true;
      if (correction) { correction.hidden = false; correction.disabled = false;
        correction.setAttribute("aria-disabled", String(busy || !!pendingMutation || !connected || isOffline())); }
      if (addProgress) { addProgress.hidden = !canNoteEffort(taskFor(receipt.taskId)); addProgress.disabled = false;
        addProgress.setAttribute("aria-disabled", String(busy || !!pendingMutation || !connected || isOffline())); }
      placeCelebration(); scheduleCelebrationDismissal(); return;
    }
    if (correction) correction.hidden = true;
    if (addProgress) addProgress.hidden = true;
    const entry = latestUndoableCompletion(celebrationCompletion?.taskId);
    const ownPending = pendingMutation?.path === "/api/tasks/reopen" && pendingMutation.body.checkinId === celebrationCompletion?.checkinId;
    const original = (state.checkins || []).find(row => row.id === celebrationCompletion?.checkinId);
    if (original?.undoneAt && !ownPending) { dismissCelebration(); return; }
    const eligible = !!entry && entry.id === celebrationCompletion?.checkinId;
    $("celebration-undo").hidden = !eligible && !ownPending;
    const unavailable = isOffline() || (!ownPending && (busy || !!pendingMutation || !connected || !eligible));
    // Keep focus on an in-flight undo; the handler blocks another submission.
    $("celebration-undo").disabled = unavailable;
    $("celebration-undo").setAttribute("aria-disabled", String(unavailable || ownPending && busy));
    $("celebration-undo").textContent = ownPending ? busy ? t("正在撤销…") : t("确认撤销") : t("撤销");
    $("celebration-title").textContent = ownPending ? busy ? t("正在撤销") : t("撤销待确认") : t("又做成了一件");
    placeCelebration(); scheduleCelebrationDismissal();
  }
  async function undoCelebration() {
    if (celebrationReschedule) return undoRescheduleReceipt();
    if (!celebrationCompletion || busy || isOffline()) return;
    const target = celebrationCompletion;
    const ownPending = pendingMutation?.path === "/api/tasks/reopen" && pendingMutation.body.checkinId === target.checkinId;
    if (pendingMutation && !ownPending || !ownPending && !connected) return;
    if (!ownPending && latestUndoableCompletion(target.taskId)?.id !== target.checkinId) { renderCelebration(); return; }
    clearTimeout(celebrationTimeout); $("celebration-error").hidden = true;
    const saved = ownPending ? await sendPendingMutation() : await mutate("/api/tasks/reopen", {
      taskId: target.taskId, checkinId: target.checkinId, expectedRevision: state.revision,
    }, t("已撤销完成，原有计时保留。"));
    if (celebrationCompletion !== target) return;
    if (saved) dismissCelebration();
    else {
      $("celebration-error").textContent = pendingMutation ? t("撤销结果待确认，可使用同一次操作继续确认。") : $("feedback").textContent || t("暂时无法撤销，请稍后再试。");
      $("celebration-error").hidden = false; renderCelebration();
    }
  }
  function celebrate(task, returnFocus = document.activeElement) {
    celebrationEffort = null; celebrationReschedule = null; $("celebration").dataset.kind = "completion";
    $("close-celebration").setAttribute("aria-label", t("关闭完成提示"));
    const entry = latestUndoableCompletion(task?.id);
    celebrationCompletion = entry ? { taskId: task.id, checkinId: entry.id } : null;
    celebrationReturnFocus = returnFocus; celebrationInteracting = false;
    const today = localDate();
    const count = new Set((state.checkins || []).filter(row => row.day === today && !row.undoneAt).map(row => row.taskId)).size;
    const milestone = count === 1 ? t("今天的第一件事，做到了。") : count ? t("今天已经做成 {0} 件。", count) : t("这一步，记下了。");
    $("celebration-copy").textContent = [task?.title, milestone].filter(Boolean).join(" · ");
    $("celebration-error").hidden = true; $("celebration").hidden = false;
    renderCelebration();
  }
  function completionIntent(id) {
    const task = taskFor(id);
    if (!task) return null;
    return JSON.stringify({ day: localDate(), task, activeSessionId: state.activeSessionId,
      sessions: state.sessions, checkins: (state.checkins || []).filter(row => row.taskId === id) });
  }
  async function completeTask(id, confirm = false) {
    const task = taskFor(id);
    if (!task || task.completedAt || task.deletedAt || task.projectArchived || completingTasks.has(id) || busy || pendingMutation || !connected || isOffline() || hasCheckin(id)) return;
    const completionTrigger = document.activeElement;
    const fromTimer = completionTrigger === $("complete-current-task");
    let request = completionRequests[id];
    if (!request && task.completionRequestId) request = { body: { taskId: id, expectedRevision: state.revision, requestId: task.completionRequestId }, day: localDate() };
    if (!request && (confirm || task.completionStatus)) { await loadState({ quiet: true }); return; }
    if (!request) {
      if (!taskInScope(task) || task.archived) { feedback(t("请先恢复任务，再标记完成。"), true); return; }
      request = { body: { taskId: id, expectedRevision: state.revision, requestId: crypto.randomUUID() },
        day: localDate(), intent: completionIntent(id) };
    }
    completionRequests[id] = request;
    writeStorage(COMPLETION_KEY, completionRequests);
    completingTasks.add(id);
    renderToday(); renderTasks(); renderControls();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { adoptState(await api("/api/tasks/complete", request.body)); break; }
        catch (error) {
          // Completion has a separate durable command ledger. Only its explicit
          // pre-write revision rejection permits rebasing the unchanged intent.
          // An unconfirmed result must keep the original UUID and payload.
          if (attempt !== 0 || error.status !== 409 || !error.definitive || error.inProgress
            || error.code !== "completion-revision-conflict" || !request.intent
            || !Number.isInteger(state?.revision) || state.revision <= request.body.expectedRevision
            || completionIntent(id) !== request.intent) throw error;
          request.body = { ...request.body, expectedRevision: state.revision };
          completionRequests[id] = request;
          writeStorage(COMPLETION_KEY, completionRequests);
        }
      }
      if (hasCheckin(id, request.day) || hasCheckin(id)) {
        delete completionRequests[id];
        writeStorage(COMPLETION_KEY, completionRequests);
        celebrate(task, completionTrigger);
      } else if (!taskFor(id)?.completionStatus) {
        delete completionRequests[id]; writeStorage(COMPLETION_KEY, completionRequests);
        feedback(t("打卡状态已刷新，请查看今天的清单。"));
      }
    } catch (error) {
      const uncertain = uncertainOutcome(error);
      if (!uncertain) { delete completionRequests[id]; writeStorage(COMPLETION_KEY, completionRequests); }
      if (error.status !== 401) {
        await loadState({ quiet: true });
        if (hasCheckin(id, request.day)) {
          delete completionRequests[id];
          writeStorage(COMPLETION_KEY, completionRequests);
          celebrate(task, completionTrigger);
        } else feedback(uncertain ? t("这项打卡还在确认中。其他任务可以照常使用，稍后点任务上的 … 确认。") : error.message, true);
      }
    } finally { completingTasks.delete(id); if (state) { renderToday(); renderTasks(); renderControls(); if (fromTimer && hasCheckin(id)) $("today-tasks-heading").focus({ preventScroll: true }); } }
  }
  let editingSessionId = null;
  let editingSessionBaseline = null;
  function localDateTime(timestamp) {
    return Number.isSafeInteger(timestamp) ? calendar.zonedIso(timestamp, accountTimezone()) : "";
  }
  function parseLocalDateTime(value, original) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value || "");
    if (!match) return null;
    const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] || "00"}.${(match[7] || "").padEnd(3, "0")}`;
    if (Number.isSafeInteger(original) && normalized === localDateTime(original)) return original;
    const timestamp = calendar.zonedDateTime(normalized.slice(0, 10), normalized.slice(11), accountTimezone(), "reject");
    return Number.isSafeInteger(timestamp) && localDateTime(timestamp) === normalized ? timestamp : null;
  }
  const sessionClockMinute = /^(?:[0-5][05])$/;
  function setSessionClock(field, timestamp) {
    const original = localDateTime(timestamp).slice(0, 16);
    const date = $(`session-${field}-date`);
    const hour = $(`session-${field}-hour`);
    const minute = $(`session-${field}-minute`);
    const lastMinute = original.slice(14, 16);
    const options = (count, step) => Array.from({ length: count }, (_, index) => {
      const digits = String(index * step).padStart(2, "0");
      return `<option value="${digits}">${digits}</option>`;
    }).join("");
    const placeholder = '<option value="" disabled>—</option>';
    const oldMinute = lastMinute && !sessionClockMinute.test(lastMinute)
      ? `<option value="${lastMinute}" disabled>${lastMinute}</option>` : "";
    hour.innerHTML = placeholder + options(24, 1);
    minute.innerHTML = placeholder + oldMinute + options(12, 5);
    date.value = original.slice(0, 10);
    date.max = localDate();
    hour.value = original.slice(11, 13);
    minute.value = lastMinute;
    minute.dataset.originalClock = original;
  }
  function sessionClockValue(field) {
    const date = $(`session-${field}-date`).value, hour = $(`session-${field}-hour`).value, minute = $(`session-${field}-minute`).value;
    return date && hour && minute ? `${date}T${hour}:${minute}` : "";
  }
  function readSessionClock(field, original) {
    const value = sessionClockValue(field);
    if (!value) return null;
    // Browsing or saving the existing clock preserves its seconds and any
    // original DST offset. New clock values only use the five-minute grid.
    if (value === localDateTime(original).slice(0, 16)) return original;
    return sessionClockMinute.test(value.slice(14, 16)) ? parseLocalDateTime(value) : null;
  }
  function clearOffGridSessionMinute(field) {
    const minute = $(`session-${field}-minute`);
    if (minute.value && !sessionClockMinute.test(minute.value) && sessionClockValue(field) !== minute.dataset.originalClock) minute.value = "";
  }
  function sessionSnapshot(session) {
    return session ? JSON.stringify({ taskId: session.taskId, categoryId: session.categoryId ?? null, start: session.start, end: session.end ?? null }) : null;
  }
  function sessionTaskChoices() {
    return (state?.tasks || []).filter(task => task.source === "manual" && !task.deletedAt);
  }
  function fillSessionCategories(selected = null, fixed = false) {
    const categories = (state.categories || []).filter(category => (!category.archived && category.projectId) || category.id === selected);
    if (selected && !categories.some(item => item.id === selected)) categories.push({ id: selected, name: t("历史项目"), archived: true });
    $("session-category").innerHTML = `<option value="">${t("不计入项目")}</option>` + categories.map(category => `<option value="${escape(category.id)}">${escape(category.name)}${category.archived ? t("（已归档）") : ""}</option>`).join("");
    $("session-category").value = selected || "";
    $("session-category").disabled = true;
    $("session-category-note").textContent = fixed ? t("保留这段计时原来的项目归属。") : t("补录时间计入这项任务所在的项目。");
  }
  function updateSessionEndField() {
    const session = editingSessionId ? state.sessions.find(item => item.id === editingSessionId) : null;
    const ongoing = !!session && session.end === null && $("session-running").checked;
    $("session-end-field").hidden = ongoing;
    $("session-end-field").disabled = ongoing;
    $("save-session").textContent = !editingSessionId ? t("保存补录") : ongoing ? t("保存并继续计时") : session?.end === null ? t("保存并结束计时") : t("保存时间修正");
  }
  function sessionAuditRange(snapshot) {
    if (!snapshot) return t("无原记录");
    return `${localDateTime(snapshot.start).replace("T", " ")} — ${snapshot.end === null ? t("仍在计时") : localDateTime(snapshot.end).replace("T", " ")}`;
  }
  function renderSessionAudit() {
    const entries = editingSessionId ? (state.sessionChanges || []).filter(item => item.sessionId === editingSessionId).sort((a, b) => b.at - a.at).slice(0, 100) : [];
    $("session-audit").hidden = !editingSessionId;
    $("session-audit-list").innerHTML = entries.length ? entries.map(item => `<article class="session-change"><h3>${item.kind === "create" ? t("补录") : t("修正")} · ${escape(dateOf(item.at))} ${escape(timeOf(item.at))}</h3>${item.before ? `<p><span>${t("之前")}</span><time>${escape(sessionAuditRange(item.before))}</time></p>` : ""}<p><span>${t("之后")}</span><time>${escape(sessionAuditRange(item.after))}</time></p>${item.note ? `<p class="session-change-note">${escape(item.note)}</p>` : ""}</article>`).join("") : `<p class="micro">${t("这段计时还没有补录或修正记录。")}</p>`;
  }
  function openSessionEditor({ sessionId = null, taskId = null } = {}) {
    if (!state || busy || pendingMutation) { feedback(t("请先确认上一次操作，再编辑计时。"), true); return; }
    const session = sessionId ? state.sessions.find(item => item.id === sessionId) : null;
    if (sessionId && !session) { feedback(t("这段计时已变化，请刷新后重试。"), true); return; }
    editingSessionId = session?.id || null;
    editingSessionBaseline = sessionSnapshot(session);
    const choices = session ? [taskFor(session.taskId) || { id: session.taskId, title: t("原任务（已不在任务库）") }] : sessionTaskChoices();
    $("session-task").innerHTML = (session ? "" : `<option value="">${t("选择一项任务")}</option>`) + choices.map(task => `<option value="${escape(task.id)}">${escape(task.title)}${!session && task.projectName ? ` · ${escape(task.projectName)}` : ""}${task.archived ? t("（已归档）") : task.completedAt ? t("（已完成）") : ""}</option>`).join("");
    const selected = session?.taskId || (choices.some(task => task.id === taskId) ? taskId : "");
    $("session-task").value = selected;
    $("session-task").disabled = !!session;
    $("session-task-field").hidden = !!session;
    $("session-attribution").hidden = !session;
    $("session-attribution").textContent = session ? [taskFor(session.taskId)?.title || t("历史任务"), categoryFor(session.categoryId)?.name || (session.categoryId ? t("历史项目") : t("未分配项目"))].join(" · ") : "";
    $("session-task-note").textContent = !session && !choices.length ? t("先在任务库创建一项任务。") : "";
    $("session-more").open = false;
    fillSessionCategories(session ? session.categoryId : taskFor(selected)?.categoryId, !!session);
    const timezoneNote = $("session-timezone");
    if (timezoneNote) timezoneNote.textContent = accountTimezone();
    $("session-editor-title").textContent = session ? t("修改计时") : t("补录用时");
    setSessionClock("start", session?.start);
    setSessionClock("end", session?.end);
    const canContinue = session?.end === null && state.activeSessionId === session.id;
    $("session-running-field").hidden = !canContinue;
    $("session-running").checked = canContinue;
    $("session-time-note").textContent = session && (session.end ?? now()) - session.start > 7 * DAY ? t("原记录超过 7 天，可以逐步缩短，但不能延长；时点不能在未来或与其他记录重叠。") : t("单段最多 7 天，不能晚于当前时间，也不能与其他记录重叠。");
    $("session-reason").value = "";
    $("session-error").textContent = "";
    $("session-audit").open = false;
    updateSessionEndField(); renderSessionAudit(); renderControls();
    $("session-editor").showModal();
    $("session-editor").scrollTop = 0;
  }
  async function saveSession(event) {
    event.preventDefault();
    const session = editingSessionId ? state.sessions.find(item => item.id === editingSessionId) : null;
    if (editingSessionId && (!session || sessionSnapshot(session) !== editingSessionBaseline)) {
      $("session-error").textContent = t("这段计时已在别处更新，草稿仍保留。请先记下要修正的时点，重新打开后核对。");
      return;
    }
    const start = readSessionClock("start", session?.start);
    const continuing = !!session && session.end === null && $("session-running").checked;
    if (continuing && state.activeSessionId !== session.id) { $("session-error").textContent = t("当前计时已变化，请重新打开这段记录核对。"); return; }
    const end = continuing ? null : readSessionClock("end", session?.end);
    const currentTime = Math.floor(now()), effectiveEnd = end ?? currentTime;
    const note = $("session-reason").value.trim();
    let error = "";
    if (!Number.isSafeInteger(start) || !continuing && !Number.isSafeInteger(end)) {
      const requiresGrid = ["start", ...(continuing ? [] : ["end"])].some(field => {
        const input = $(`session-${field}-minute`), value = sessionClockValue(field);
        return value && value !== input.dataset.originalClock && !sessionClockMinute.test(input.value);
      });
      const allTimesEntered = sessionClockValue("start") && (continuing || sessionClockValue("end"));
      error = requiresGrid ? t("请选择以 5 分钟为间隔的时间。")
        : allTimesEntered ? t("此时刻因时区切换不存在或出现两次，请选择相邻的明确时刻。") : t("请明确填写实际开始和结束时间。");
    }
    else if (start < 0 || effectiveEnd > currentTime || start > effectiveEnd || !continuing && start === effectiveEnd) error = t("结束须晚于开始，实际时点不能晚于当前时间。");
    else if (effectiveEnd - start > Math.max(7 * DAY, session ? (session.end ?? currentTime) - session.start : 0)) error = session && (session.end ?? currentTime) - session.start > 7 * DAY ? t("原来的超长记录可以逐步缩短，但不能延长。") : t("单段最多记录 7 天，请核对实际时点。");
    else if (note.length > 500) error = t("原因请控制在 500 字以内。");
    else if (state.sessions.some(item => item.id !== editingSessionId && (item.end ?? currentTime) > item.start && start < (item.end ?? currentTime) && effectiveEnd > item.start)) error = t("这段时间与已有记录重叠，请核对时点；相邻的两段可以首尾相接。");
    const taskId = $("session-task").value;
    if (!error && !session && !sessionTaskChoices().some(task => task.id === taskId)) error = t("请选择一项可补录的任务。");
    if (error) { $("session-error").textContent = error; return; }
    const body = { start, end, expectedRevision: state.revision, ...(note ? { note } : {}) };
    if (session) body.sessionId = session.id;
    else { body.taskId = taskId; body.categoryId = taskFor(taskId)?.categoryId || null; }
    const saved = await mutate(session ? "/api/sessions/update" : "/api/sessions/add", body, session ? continuing ? t("开始时间已修正，计时继续。") : session.end === null ? t("时间已修正，这段计时已结束。") : t("这段时间已修正。") : t("实际用时已补录。"));
    if (saved) { $("session-editor").close(); if ($("records-details").open) renderRecords(); }
    else $("session-error").textContent = pendingMutation ? t("结果待确认，草稿仍保留。关闭窗口后，点页面顶部“重试确认”，不会新增重复记录。") : $("feedback").textContent || t("尚未保存，请检查时点与网络后重试。");
  }
  function renderRecords() {
    if (!state) return;
    const range = $("records-details").dataset;
    const from = Number(range.from ?? -Infinity), to = Number(range.to ?? Infinity);
    const limited = Number.isFinite(from) && Number.isFinite(to);
    const timezone = limited && range.timezone || accountTimezone();
    $("records-scope").textContent = limited
      ? dayEnd(from, timezone) === to ? t("{0} · 最新计时", localizedDate(localDate(from, timezone))) : t("{0} 至 {1} · 最新计时", localizedDate(localDate(from, timezone)), localizedDate(localDate(to - 1, timezone)))
      : t("全部计时记录");
    $("records-show-all").hidden = !limited;
    const groups = new Map();
    for (const session of state.sessions) {
      const end = Math.min(session.end ?? now(), to);
      if (!Number.isSafeInteger(session.start) || !Number.isFinite(end)) continue;
      let cursor = Math.max(session.start, from);
      while (cursor < end) {
        const startDay = dayStart(cursor, timezone);
        const segmentEnd = Math.min(end, dayEnd(cursor, timezone));
        if (!groups.has(startDay)) groups.set(startDay, []);
        groups.get(startDay).push({ ...session, segmentStart: cursor, segmentEnd, continued: cursor !== session.start });
        cursor = segmentEnd;
      }
    }
    $("records-empty").hidden = groups.size > 0;
    $("records-empty-copy").textContent = limited ? t("这段时间还没有计时记录。") : t("还没有记录，开始一段专注试试。");
    const markup = [...groups.entries()].sort((a, b) => b[0] - a[0]).map(([date, records]) => {
      const total = records.reduce((sum, record) => sum + (record.segmentEnd - record.segmentStart) / 1000, 0);
      return `<section class="record-day"><h3 class="record-day-heading">${date === dayStart(now(), timezone) ? t("今天 · ") : ""}${dateOf(date, false, timezone)}<span>${t("共 {0}", durationText(total))}</span></h3>${records.sort((a, b) => b.segmentStart - a.segmentStart).map((record) => `<article class="record-row"><span class="record-title">${escape(taskFor(record.taskId)?.title || t("任务记录"))}</span><span class="record-duration">${durationText((record.segmentEnd - record.segmentStart) / 1000)}</span><span class="record-time">${timeOf(record.segmentStart, timezone)} — ${record.end === null && date === dayStart(now(), timezone) ? t("进行中") : record.segmentEnd === dayEnd(date, timezone) ? "24:00" : timeOf(record.segmentEnd, timezone)}${record.continued ? t(" · 从前一天继续") : ""}${record.entryType === "manual" ? t(" · 补录") : ""}${record.editedAt ? t(" · 已修正") : ""}</span><button class="text-button record-edit" type="button" data-edit-session="${escape(record.id)}" aria-label="${t("修正整段时间：{0}", escape(taskFor(record.taskId)?.title || t("任务记录")))}">${t("修改")}</button></article>`).join("")}</section>`;
    }).join("");
    const list = $("record-list");
    if (list._recordsMarkup !== markup) {
      const focusedId = list.contains(document.activeElement) ? document.activeElement?.dataset?.editSession : null;
      list.innerHTML = markup;
      list._recordsMarkup = markup;
      if (focusedId) [...list.querySelectorAll("[data-edit-session]")].find(button => button.dataset.editSession === focusedId)?.focus({ preventScroll: true });
    }
  }
  function fillProjectSelect(selected = "") {
    const projects = state.projects || [];
    const active = projects.filter(project => !project.archived);
    const current = editingTaskId ? projects.find(project => project.archived && project.id === selected && taskFor(editingTaskId)?.projectId === selected) : null;
    $("edit-project").innerHTML = `<option value="" disabled hidden>${t("选择项目")}</option>`
      + (current ? `<option value="${escape(current.id)}" disabled hidden>${escape(current.name)}${t("（已归档）")}</option>` : "")
      + active.map(project => `<option value="${escape(project.id)}">${escape(project.name)}</option>`).join("")
      + `<option value="__new_project__">${t("新建项目…")}</option>`;
    selectedTaskProjectId = current || active.some(project => project.id === selected) ? selected : "";
    $("edit-project").value = selectedTaskProjectId;
  }
  function reconcileTaskProjectDraft() {
    const draft = projectTaskDraft;
    if (!draft?.requestId || pendingMutation || !$("task-editor").open || editingTaskId !== draft.taskId) return false;
    const project = (state.projects || []).find(item => item.id === draft.requestId && !item.archived);
    if (!project) return false;
    fillProjectSelect(project.id); updateNewTaskContext(); rememberTaskEditorDraft();
    $("edit-project-label").hidden = false; $("edit-project").hidden = false;
    projectTaskDraft = null;
    $("project-editor").close();
    $("edit-project").focus();
    return true;
  }
  function taskProjectLock(task) {
    if (!task) return "";
    if (task.parentId || state.tasks.some(item => item.source === "manual" && item.parentId === task.id && !item.deletedAt)) {
      return t("这项任务与同一项目的其他任务关联，项目固定。");
    }
    if (task.sectionId) return task.sectionName ? t("原分区为「{0}」，项目固定。", task.sectionName) : t("这项任务已有分区，项目固定。");
    return "";
  }
  let rescheduleTaskIds = [];
  let editingCommentId = null;
  let editingCommentOriginalText = null;
  let editingTaskBaseline = null;
  function taskEditSnapshot(task) {
    if (!task) return null;
    const fields = ["source", "title", "notes", "labels", "deadlineDate", "sectionId", "priority", "projectId", "parentId", "categoryId", "quotaSeconds", "estimateMinutes", "archived", "scheduleMode", "plannedDate", "recurrence", "dailyOverrideDate", "recurrenceOverride", "dueTime", "reminderMinutes", "reminderRules"];
    return JSON.parse(JSON.stringify(Object.fromEntries(fields.map(field => [field, task[field] ?? null]))));
  }
  function taskDate(task) { return task?.dailyOverrideDate || task?.plannedDate || (task?.scheduleMode === "daily" ? localDate() : ""); }
  function dateAfter(days) { return dayAfter(localDate(), days); }
  function canReschedule(task) { return task?.source === "manual" && taskInScope(task) && !task.archived && !task.completedAt; }
  async function rescheduleTasks(ids, plannedDate, options = {}) {
    const taskIds = [...new Set(ids)];
    if (!taskIds.length || taskIds.length > 100 || taskIds.some(id => !canReschedule(taskFor(id)))) { feedback(t("请选择 1–100 项尚未完成的任务。"), true); return false; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(plannedDate || "")) { feedback(t("请选一个有效日期。"), true); return false; }
    const editorId = editingTaskId, baseline = editingTaskBaseline;
    const saved = await mutate("/api/tasks/reschedule", { taskIds, plannedDate, expectedRevision: state.revision,
      ...(options.undoable ? { undoable: true, expectedSchedule: options.expectedSchedule } : {}) }, t("已将 {0} 项任务安排到 {1}，原循环和计时保留。", taskIds.length, plannedDate));
    if (saved && editorId === editingTaskId && baseline === editingTaskBaseline && baseline && taskIds.includes(editorId)) {
      const latest = taskEditSnapshot(taskFor(editorId));
      if (latest) for (const field of ["plannedDate", "dailyOverrideDate", "recurrenceOverride"]) baseline[field] = latest[field];
    }
    return saved;
  }
  function rescheduleSnapshot(task) {
    return JSON.parse(JSON.stringify({ scheduleMode: task.scheduleMode, plannedDate: task.plannedDate ?? null,
      recurrence: task.recurrence ?? null, completedAt: task.completedAt ?? null,
      dueTime: task.dueTime ?? null, reminderMinutes: task.reminderMinutes ?? null, reminderRules: task.reminderRules ?? [],
      dailyOverrideDate: task.dailyOverrideDate ?? null, recurrenceOverride: task.recurrenceOverride ?? null }));
  }
  function updateRescheduledEditor(taskId, before) {
    if (typeof rebaseStoredTaskDraftSchedule === "function") rebaseStoredTaskDraftSchedule(taskId, before, taskFor(taskId));
    if (editingTaskId !== taskId || !editingTaskBaseline || !before) return;
    const fields = ["plannedDate", "dailyOverrideDate", "recurrenceOverride"];
    if (fields.some(field => JSON.stringify(editingTaskBaseline[field] ?? null) !== JSON.stringify(before[field] ?? null))) return;
    const latest = taskEditSnapshot(taskFor(taskId));
    if (!latest) return;
    for (const field of fields) editingTaskBaseline[field] = latest[field];
    if ($("task-editor").open && !taskScheduleDirty) {
      $("edit-date").value = taskDate(taskFor(taskId)) || "";
      updateScheduleFields("edit"); updateTaskReminderNote();
      if (typeof rebaseTaskEditorDraftFields === "function") rebaseTaskEditorDraftFields(["edit-date"]);
    }
  }
  function acknowledgeReschedule(request) {
    if (request.path === "/api/tasks/reschedule/undo") {
      updateRescheduledEditor(request.body.taskId, request.body.expectedSchedule);
      return false;
    }
    if (request.path !== "/api/tasks/reschedule" || !request.body.undoable || request.body.taskIds?.length !== 1) return false;
    const task = taskFor(request.body.taskIds[0]), receipt = task?.rescheduleUndo;
    if (receipt?.requestId !== request.body.requestId) return false;
    updateRescheduledEditor(task.id, receipt.before);
    celebrationReschedule = { taskId: task.id, requestId: receipt.requestId };
    celebrationCompletion = null; celebrationEffort = null;
    celebrationReturnFocus = document.activeElement; celebrationInteracting = false;
    $("celebration").dataset.kind = "reschedule";
    $("close-celebration").setAttribute("aria-label", t("关闭日期调整提示"));
    $("celebration-copy").textContent = t("{0} · {1}", task.title, localizedDate(taskDate(task)));
    $("celebration-error").hidden = true; $("celebration").hidden = false;
    renderCelebration(); return true;
  }
  async function undoRescheduleReceipt() {
    if (!celebrationReschedule || busy || isOffline()) return;
    const target = celebrationReschedule, task = taskFor(target.taskId);
    const ownPending = pendingMutation?.path === "/api/tasks/reschedule/undo" && pendingMutation.body.rescheduleRequestId === target.requestId;
    if (pendingMutation && !ownPending || !ownPending && !connected) return;
    if (!ownPending && task?.rescheduleUndo?.requestId !== target.requestId) { renderCelebration(); return; }
    $("celebration-error").hidden = true;
    const saved = ownPending ? await sendPendingMutation() : await mutate("/api/tasks/reschedule/undo", {
      taskId: target.taskId, rescheduleRequestId: target.requestId, expectedRevision: state.revision,
      expectedSchedule: rescheduleSnapshot(task),
    }, t("已恢复原来的日期，循环和计时保留。"));
    if (celebrationReschedule !== target) return;
    if (saved) dismissCelebration();
    else {
      $("celebration-error").textContent = pendingMutation ? t("撤销结果待确认，可使用同一次操作继续确认。") : $("feedback").textContent || t("暂时无法撤销，请稍后再试。");
      $("celebration-error").hidden = false; renderCelebration();
    }
  }
  function openReschedule(ids) {
    const taskIds = [...new Set(ids)];
    if (!taskIds.length || taskIds.length > 100 || taskIds.some(id => !canReschedule(taskFor(id)))) { feedback(t("请选择可安排的此刻任务，最多 100 项。"), true); return; }
    if (taskIds.length === 1 && typeof openDatePicker === "function") {
      if (busy || pendingMutation || !connected || isOffline()) { feedback(t("请先确认当前操作或重新连接，再调整日期。"), true); return; }
      const task = taskFor(taskIds[0]), expectedSchedule = rescheduleSnapshot(task);
      openDatePicker({ value: taskDate(task) || localDate(), title: t("调整这次日期"), max: task.recurrence?.endDate || undefined,
        async onSelect(plannedDate) {
          const current = taskFor(task.id);
          if (!current || JSON.stringify(rescheduleSnapshot(current)) !== JSON.stringify(expectedSchedule)) {
            feedback(t("这项任务的安排已变化，请查看最新日期后再选择。"), true); return;
          }
          if (taskDate(current) === plannedDate) return;
          await rescheduleTasks(taskIds, plannedDate, { undoable: true, expectedSchedule });
        } });
      return;
    }
    rescheduleTaskIds = taskIds;
    $("reschedule-title").textContent = taskIds.length === 1 ? t("调整这次日期") : t("安排 {0} 项任务", taskIds.length);
    $("reschedule-date").value = taskIds.length === 1 ? taskDate(taskFor(taskIds[0])) || localDate() : localDate();
    $("reschedule-error").textContent = "";
    $("reschedule-editor").showModal();
    if (typeof chooseDateField === "function") chooseDateField("reschedule-date", { returnFocus: $("reschedule-form").querySelector('button[type="submit"]'), title: $("reschedule-title").textContent });
  }
  async function submitReschedule(event) {
    event.preventDefault();
    const ids = [...rescheduleTaskIds], date = $("reschedule-date").value;
    if (await rescheduleTasks(ids, date)) {
      $("reschedule-editor").close();
      if (editingTaskId && ids.includes(editingTaskId) && $("task-editor").open) {
        $("edit-date").value = taskDate(taskFor(editingTaskId)) || date;
        updateScheduleFields("edit");
        updateTaskReminderNote();
      }
      } else $("reschedule-error").textContent = pendingMutation ? t("结果待确认，请关闭窗口后使用页面顶部的同一次操作确认。") : $("feedback").textContent || t("还没调整成功，请检查日期或重新连接后再试。");
  }
  const MORNING_REVIEW_KEY = "this-moment-morning-review-v1";
  let morningReviewChoiceDay = null, morningReviewLoadedDay = null, morningReviewLoadingDay = null;
  let morningReviewBundle = null, morningReviewOffer = null, morningReviewReading = false, morningReviewReadingDay = null;
  let morningReviewRequestSequence = 0, morningReviewLastAttempt = 0, morningReviewAttemptDay = null;
  let morningReviewReturnFocus = null, morningReviewAdviceOffer = null;
  function morningReviewDate(day = localDate()) {
    return dayAfter(day, -1);
  }
  function readMorningReviewChoice() {
    try { return localStorage.getItem(MORNING_REVIEW_KEY) || morningReviewChoiceDay; }
    catch { return morningReviewChoiceDay; }
  }
  function rememberMorningReview(day) {
    morningReviewChoiceDay = day;
    try { localStorage.setItem(MORNING_REVIEW_KEY, day); } catch { /* This visit still remembers a shown review. */ }
  }
  function morningReviewContent(bundle) {
    if (bundle?.kind !== "day") return null;
    const factualOnly = ["failed", "uncertain", "statistics"].includes(bundle.status);
    if (!factualOnly && (!["ready", "legacy"].includes(bundle.status)
      || bundle.report?.kind !== "day" || bundle.report.date !== bundle.date)) return null;
    const output = factualOnly ? {} : bundle.report.output;
    if (!output || typeof output !== "object") return null;
    const opening = output.opening;
    const savedStrength = typeof opening?.strength === "string" && opening.strength.trim() && opening.strength.length <= 64 ? opening.strength : "";
    let adjustment = "";
    if (Object.hasOwn(output, "opening")) {
      if (typeof opening?.adjustment === "string" && opening.adjustment.trim() && opening.adjustment.length <= 64) adjustment = opening.adjustment;
    } else if (Array.isArray(output.adjustments)) {
      adjustment = output.adjustments.find(text => typeof text === "string" && text.trim()) || "";
    }
    const recorded = bundle.analytics;
    const timezone = recorded?.timezone || accountTimezone();
    if (recorded?.kind !== "day" || recorded.date !== bundle.date
      || Number.isFinite(recorded.asOf) && recorded.asOf !== bundle.asOf) {
      return savedStrength ? { strength: savedStrength, highlight: "", adjustment } : null;
    }
    const completed = Number.isSafeInteger(recorded.checkinCount) && recorded.checkinCount > 0 ? recorded.checkinCount : 0;
    const seconds = Number.isFinite(recorded.totalSeconds) && recorded.totalSeconds > 0 ? recorded.totalSeconds : 0;
    const progressCount = Number.isSafeInteger(recorded.progressRecordCount) ? Math.max(0, recorded.progressRecordCount) : 0;
    if (!completed && !seconds && !progressCount) return null;
    const strength = completed && seconds ? t("完成了 {0} 项，记录了 {1}。", completed, durationText(seconds))
      : completed ? t("完成了 {0} 项任务。", completed)
      : seconds ? t("记录了 {0}的投入。", durationText(seconds)) : t("留下了 {0} 条任务进展。", progressCount);

    const concise = (value, limit) => {
      const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
      const characters = [...text];
      return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : text;
    };
    const usableName = value => typeof value === "string" && value.trim()
      && !["未分组", "未分类", "历史任务", "已移除任务"].includes(value.trim());
    const validProgress = records => (Array.isArray(records) ? records : [])
      .filter(record => usableName(record?.title) && typeof record.text === "string" && record.text.trim()
        && Number.isFinite(record.at) && record.at <= bundle.asOf && localDate(record.at, timezone) === bundle.date)
      .sort((a, b) => b.at - a.at);
    const grouped = Array.isArray(recorded.projectDetails);
    const projects = (grouped ? recorded.projectDetails : Array.isArray(recorded.projects) ? recorded.projects : [])
      .filter(project => (!grouped || typeof project?.key === "string" && /^(project|category):.+/.test(project.key))
        && usableName(project?.name) && Number.isFinite(project.seconds) && project.seconds > 0 && project.seconds <= seconds)
      .sort((a, b) => b.seconds - a.seconds);
    const progress = validProgress(recorded.progressRecords);
    const project = projects[0];
    if (project) {
      // New packages freeze identity-based groups. A legacy name aggregate may
      // combine distinct projects, so it cannot establish which outcome belongs
      // to the selected time total; its saved time remains useful on its own.
      const detail = grouped ? validProgress(project.progressRecords)[0] : null;
      const done = grouped && Array.isArray(project.completedTasks) ? project.completedTasks.find(task =>
        usableName(task.title) && Number.isSafeInteger(task.checkinCount) && task.checkinCount > 0) : null;
      const highlight = detail ? t("「{0}」的进展：{1}", concise(detail.title, 22), concise(detail.text, 70))
        : done ? t("完成了「{0}」。", concise(done.title, 30)) : "";
      return { strength: t("为「{0}」留出了 {1}。", concise(project.name, 28), durationText(project.seconds)), highlight, adjustment };
    }
    if (progress.length) {
      const detail = progress[0];
      return { strength: t("「{0}」有了新的进展。", concise(detail.title, 28)), highlight: concise(detail.text, 90), adjustment };
    }

    // The report already freezes completed task counts and titles at its cutoff.
    // Current task names and later check-ins must not rewrite yesterday's summary.
    const titles = new Set();
    if (completed) for (const task of Array.isArray(recorded.tasks) ? recorded.tasks : []) {
      if (!Number.isSafeInteger(task?.checkinCount) || task.checkinCount <= 0 || typeof task.title !== "string") continue;
      const title = task.title.trim().replace(/\s+/g, " ");
      if (!title || title === "历史任务" || title === "已移除任务") continue;
      const characters = [...title];
      titles.add(characters.length <= 22 ? title : `${characters.slice(0, 22).join("")}…`);
      if (titles.size === Math.min(completed, 2)) break;
    }
    if (titles.size) {
      const names = [...titles].map(title => t("「{0}」", title)).join(t("、"));
      return { strength, highlight: t("完成项包括{0}。", names), adjustment };
    }
    const met = (Array.isArray(recorded.categories) ? recorded.categories : [])
      .filter(item => item?.quotaMetDays === 1 && item.quotaEligibleDays === 1 && Number.isFinite(item.seconds) && item.seconds > 0
        && typeof item.name === "string" && item.name.trim() && item.name.length <= 40)
      .sort((a, b) => b.seconds - a.seconds || String(a.id).localeCompare(String(b.id)))[0];
    const highlight = met ? t("「{0}」投入 {1}，达成每日预算。", met.name.trim(), durationText(met.seconds)) : "";
    return { strength, highlight, adjustment };
  }
  function morningReviewProgress(bundle) {
    const recorded = bundle?.analytics, progress = recorded?.accumulation;
    if (!progress || progress.kind !== "week" || recorded.kind !== "day" || recorded.date !== bundle.date
      || Number.isFinite(recorded.asOf) && recorded.asOf !== bundle.asOf
      || progress.throughDate !== bundle.date || progress.asOf !== bundle.asOf || !Number.isFinite(bundle.asOf)
      || !/^\d{4}-\d{2}-\d{2}$/.test(progress.date || "") || progress.date >= progress.throughDate
      || !Number.isFinite(progress.totalSeconds) || !Number.isFinite(recorded.totalSeconds)
      || progress.totalSeconds <= recorded.totalSeconds || !Number.isInteger(progress.recordedDays)
      || progress.recordedDays < 1 || progress.recordedDays > 7) return "";
    const timezone = bundle.analytics?.timezone || accountTimezone();
    const start = startOfLocalDate(progress.date, timezone), through = startOfLocalDate(progress.throughDate, timezone);
    if (!Number.isFinite(start) || !Number.isFinite(through) || through < start
      || progress.throughDate > dayAfter(progress.date, 6) || bundle.asOf < through || bundle.asOf > dayEnd(through, timezone)) return "";
    const label = dateOnCalendar;
    return t("{0}—{1}，已有{2}的积累。", label(progress.date), label(progress.throughDate), durationText(progress.totalSeconds));
  }
  async function loadMorningReview() {
    const day = localDate();
    if (!state || !overdueStateReady || overdueConfirmedDay !== day || !connected || isOffline()
      || document.visibilityState === "hidden" || readMorningReviewChoice() === day
      || morningReviewLoadedDay === day || morningReviewLoadingDay === day) return;
    if (morningReviewAttemptDay === day && now() - morningReviewLastAttempt < 300_000) return;
    morningReviewAttemptDay = day; morningReviewLastAttempt = now(); morningReviewLoadingDay = day;
    morningReviewBundle = null;
    const date = morningReviewDate(day), sequence = ++morningReviewRequestSequence;
    try {
      const result = await api(`/api/reviews?kind=day&date=${encodeURIComponent(date)}`);
      if (sequence !== morningReviewRequestSequence || day !== localDate()) return;
      if (result?.kind !== "day" || result.date !== date || typeof result.status !== "string") return;
      if (["ready", "legacy", "empty", "failed", "uncertain", "statistics", "expired", "not-scheduled"].includes(result.status)) {
        morningReviewLoadedDay = day;
        morningReviewBundle = morningReviewContent(result) ? result : null;
      }
    } catch { /* Reading a preview never prevents using today's tasks. */ }
    finally {
      if (sequence === morningReviewRequestSequence) {
        morningReviewLoadingDay = null;
        queueMicrotask(maybePromptOverdue);
      }
    }
  }
  function maybePromptMorningReview() {
    if (typeof celebrationEffort !== "undefined" && celebrationEffort && !$("celebration").hidden) return true;
    if (morningReviewAdviceOffer) return true;
    if ($("morning-review-dialog").open) return true;
    if (morningReviewReading && morningReviewReadingDay === localDate() && activePanel === "review") return true;
    if (!overdueStateReady || overdueConfirmedDay !== localDate() || !state || !connected || isOffline()
      || busy || pendingMutation || document.visibilityState === "hidden" || completingTasks.size
      || (state.tasks || []).some(completionPending) || document.querySelector("dialog[open], .is-navigation-open")) return false;
    const day = localDate();
    if (readMorningReviewChoice() === day) return false;
    if (morningReviewLoadingDay === day) return true;
    if (morningReviewLoadedDay !== day || morningReviewBundle?.date !== morningReviewDate(day)) return false;
    const content = morningReviewContent(morningReviewBundle);
    if (!content) return false;
    morningReviewOffer = { day, date: morningReviewBundle.date, bundle: morningReviewBundle };
    const reportDay = morningReviewOffer.date, cutoff = morningReviewBundle.asOf;
    const timezone = morningReviewBundle.analytics?.timezone || accountTimezone();
    const source = Number.isFinite(cutoff) && localDate(cutoff, timezone) === reportDay ? t("截至 {0}", timeOf(cutoff, timezone)) : t("日复盘");
    $("morning-review-date").textContent = `${dateOnCalendar(reportDay)} · ${source}`;
    $("morning-review-strength").textContent = content.strength;
    $("morning-review-progress").textContent = content.highlight || morningReviewProgress(morningReviewBundle);
    $("morning-review-progress").hidden = !$("morning-review-progress").textContent;
    $("morning-review-advice").hidden = !content.adjustment;
    $("morning-adjustment-label").textContent = Object.hasOwn(morningReviewBundle.report?.output || {}, "opening") ? t("一个小建议") : t("昨日的一条建议");
    morningReviewReturnFocus = document.activeElement;
    $("morning-review-dialog").showModal();
    rememberMorningReview(day);
    return true;
  }
  function dismissMorningReview({ restoreFocus = true } = {}) {
    morningReviewOffer = null; morningReviewAdviceOffer = null;
    $("morning-review-dialog").close();
    if (restoreFocus) {
      const target = morningReviewReturnFocus;
      if (target?.isConnected && !target.closest("[hidden], [inert]")) target.focus({ preventScroll: true });
      else $(`panel-${activePanel}`)?.querySelector("h1")?.focus({ preventScroll: true });
    }
    morningReviewReturnFocus = null;
    queueMicrotask(maybePromptOverdue);
  }
  function showMorningAdjustment() {
    const content = morningReviewContent(morningReviewOffer?.bundle);
    if (!morningReviewOffer || !content?.adjustment) return;
    morningReviewAdviceOffer = morningReviewOffer;
    $("morning-review-dialog").close();
    $("review-action-title").textContent = Object.hasOwn(morningReviewOffer.bundle.report.output, "opening") ? t("今天的小建议") : t("昨日的一条建议");
    if (!Object.hasOwn(morningReviewOffer.bundle.report.output, "opening") && morningReviewOffer.bundle.report.reviewPresentationVersion === 1) {
      $("review-action-full").innerHTML = reviewInlineText(content.adjustment, 1);
    } else $("review-action-full").textContent = content.adjustment;
    $("close-review-action").setAttribute("aria-label", t("返回昨日收获"));
    $("review-action-dialog").showModal();
  }
  function restoreMorningReview() {
    const offer = morningReviewAdviceOffer;
    if (!offer) return;
    morningReviewAdviceOffer = null;
    $("close-review-action").setAttribute("aria-label", t("关闭完整建议"));
    if (morningReviewOffer === offer && offer.day === localDate()) {
      $("morning-review-dialog").showModal();
      $("morning-review-advice").focus({ preventScroll: true });
    } else { morningReviewOffer = null; queueMicrotask(maybePromptOverdue); }
  }
  function openMorningReview() {
    if (!morningReviewOffer) return;
    const offer = morningReviewOffer;
    morningReviewReading = true;
    morningReviewReadingDay = offer.day;
    reviewKind = "day"; reviewDate = offer.date; reviewDateExplicit = true;
    analyticsSequence++; analyticsLoading = false; reviewReadError = "";
    reviewBundle = { ...offer.bundle, requestedDate: offer.date };
    reviewBundles.set(`day:${offer.date}`, reviewBundle);
    analytics = reviewBundle.analytics || null;
    analyticsFetchedAt = Number.isFinite(reviewBundle.asOf) ? reviewBundle.asOf : now();
    $("review-date").value = offer.date;
    $("analytics-status").textContent = "";
    document.querySelectorAll("[data-review-kind]").forEach(button => {
      const selected = button.dataset.reviewKind === "day";
      button.classList.toggle("selected", selected); button.setAttribute("aria-pressed", String(selected));
    });
    dismissMorningReview({ restoreFocus: false });
    showPanel("review");
    renderAnalytics(); renderReview(); renderControls();
  }
  const OVERDUE_PROMPT_KEY = "this-moment-overdue-choice-v1";
  let overdueStateReady = false, overdueConfirmedDay = null, overdueChoiceDay = null, overdueOffer = null;
  let overdueMoving = false, overduePendingId = null, overdueNeedsRefresh = false;
  function readOverdueChoice() {
    try { return localStorage.getItem(OVERDUE_PROMPT_KEY) || overdueChoiceDay; }
    catch { return overdueChoiceDay; }
  }
  function rememberOverdueChoice(day) {
    overdueChoiceDay = day;
    try { localStorage.setItem(OVERDUE_PROMPT_KEY, day); } catch { /* Keep this visit's choice if storage is unavailable. */ }
  }
  function overdueCandidates(day = localDate()) {
    return (state?.tasks || []).filter(task => canReschedule(task) && !completionPending(task) && !hasCheckin(task.id, day)
      && /^\d{4}-\d{2}-\d{2}$/.test(taskDate(task)) && taskDate(task) < day);
  }
  function overdueTaskSignature(task) {
    return JSON.stringify([task?.source, task?.title, taskDate(task), task?.recurrence, task?.recurrenceOverride,
      task?.archived, task?.deletedAt, task?.completedAt, task?.projectArchived, task?.completionStatus]);
  }
  function setOverdueOffer() {
    const day = localDate(), tasks = overdueCandidates(day);
    if (!tasks.length) { $("overdue-dialog").close(); overdueOffer = null; return false; }
    const blocked = tasks.filter(task => task.recurrence?.endDate && task.recurrence.endDate < day);
    const blockedIds = new Set(blocked.map(task => task.id));
    overdueOffer = { day, ids: tasks.map(task => task.id), moveIds: tasks.filter(task => !blockedIds.has(task.id)).map(task => task.id),
      blockedIds: [...blockedIds], doneIds: [], snapshots: new Map(tasks.map(task => [task.id, overdueTaskSignature(task)])) };
    overduePendingId = null; overdueNeedsRefresh = false;
    $("overdue-heading").textContent = t("{0} 项逾期待办", tasks.length);
    $("overdue-copy").textContent = blocked.length ? t("{0} 项可移到今天；{1} 项循环已结束，需先调整规则。", tasks.length - blocked.length, blocked.length)
      : t("要移到今天吗？原循环和计时会保留。");
    $("overdue-list").innerHTML = tasks.map(task => `<li><span>${escape(task.title)}</span><small>${escape(taskDate(task))}${blockedIds.has(task.id) ? t(" · 循环已结束") : ""}</small></li>`).join("");
    $("overdue-error").textContent = ""; renderOverduePrompt(); return true;
  }
  function maybePromptOverdue() {
    if (typeof maybePromptMorningReview === "function" && maybePromptMorningReview()) return;
    if (!overdueStateReady || overdueConfirmedDay !== localDate() || !state || !connected || isOffline() || busy || pendingMutation || overdueMoving
      || document.visibilityState === "hidden" || completingTasks.size || (state.tasks || []).some(completionPending)
      || readOverdueChoice() === localDate() || document.querySelector("dialog[open], .is-navigation-open")) return;
    if (setOverdueOffer()) $("overdue-dialog").showModal();
  }
  function dismissOverduePrompt() {
    if (overdueMoving) return;
    if (overdueOffer) rememberOverdueChoice(overdueOffer.day);
    $("overdue-dialog").close(); overdueOffer = null; overduePendingId = null;
  }
  function renderOverduePrompt() {
    if (!overdueOffer) return;
    const offer = overdueOffer, ownPending = overduePendingId && pendingMutation?.body?.requestId === overduePendingId;
    const unavailable = busy || isOffline() || !!pendingMutation && !ownPending || !connected && !ownPending && !overdueNeedsRefresh;
    $("overdue-confirm").disabled = !overdueMoving && unavailable;
    $("overdue-confirm").setAttribute("aria-disabled", String(overdueMoving || unavailable));
    $("overdue-dialog").setAttribute("aria-busy", String(overdueMoving));
    $("overdue-keep").disabled = overdueMoving;
    $("close-overdue").disabled = overdueMoving;
    $("overdue-confirm").textContent = overdueMoving ? t("正在安排 {0}/{1}…", offer.doneIds.length, offer.moveIds.length)
      : ownPending ? t("确认上次安排") : overdueNeedsRefresh ? t("重新检查") : !offer.moveIds.length ? t("查看逾期任务")
        : t("移 {0} 项到今天", offer.moveIds.length - offer.doneIds.length);
  }
  function viewOverdueTasks() {
    dismissOverduePrompt(); taskFilter = "all"; taskDateFilter = "overdue"; taskLimit = 50; $("task-search").value = "";
    showLibraryView("tasks"); showPanel("library"); renderTasks(); renderControls();
  }
  async function moveOverdueToToday() {
    if (!overdueOffer || overdueMoving || busy || isOffline()) return;
    if (overdueNeedsRefresh && !pendingMutation) {
      if (await loadState({ quiet: true })) setOverdueOffer();
      return;
    }
    if (!overdueOffer.moveIds.length) { viewOverdueTasks(); return; }
    const offer = overdueOffer;
    const ownPending = overduePendingId && pendingMutation?.body?.requestId === overduePendingId;
    if (pendingMutation && !ownPending || !connected && !ownPending) return;
    overdueMoving = true; $("overdue-error").textContent = ""; renderOverduePrompt();
    const changed = () => offer.moveIds.filter(id => !offer.doneIds.includes(id)).some(id => {
      const task = taskFor(id);
      return !canReschedule(task) || completionPending(task) || hasCheckin(id, offer.day)
        || overdueTaskSignature(task) !== offer.snapshots.get(id);
    });
    const failure = () => {
      overduePendingId = pendingMutation?.path === "/api/tasks/reschedule" ? pendingMutation.body.requestId : null;
      overdueNeedsRefresh = !overduePendingId;
      $("overdue-error").textContent = t("已移 {0} 项，剩余 {1} 项尚未确认。{2}", offer.doneIds.length, offer.moveIds.length - offer.doneIds.length, overduePendingId ? t("请确认上次安排后再继续。") : $("feedback").textContent || t("请重新检查后再试。"));
    };
    try {
      if (ownPending) {
        const ids = [...pendingMutation.body.taskIds];
        if (!await sendPendingMutation()) { failure(); return; }
        offer.doneIds.push(...ids.filter(id => !offer.doneIds.includes(id))); overduePendingId = null;
      }
      while (offer.doneIds.length < offer.moveIds.length) {
        if (offer.day !== localDate() || changed()) {
          overdueNeedsRefresh = true;
          $("overdue-error").textContent = t("已移 {0} 项。{1}", offer.doneIds.length, offer.day !== localDate() ? t("已经进入新的一天，请重新确认清单。") : t("任务清单已变化，请重新检查后再安排。"));
          return;
        }
        const batch = offer.moveIds.filter(id => !offer.doneIds.includes(id)).slice(0, 100);
        if (!await rescheduleTasks(batch, offer.day)) { failure(); return; }
        offer.doneIds.push(...batch); renderOverduePrompt();
      }
      rememberOverdueChoice(offer.day);
      $("overdue-dialog").close(); overdueOffer = null; overduePendingId = null;
      feedback(t("已将 {0} 项移到 {1}。{2}", offer.doneIds.length, offer.day, offer.blockedIds.length ? t("另有 {0} 项循环已结束，日期未改。", offer.blockedIds.length) : ""));
    } finally { overdueMoving = false; renderOverduePrompt(); }
  }
  const reminderPresets = [5, 10, 15, 30];
  function taskReminderValue(task) {
    if (task?.reminderRules?.length) return "existing";
    if (!Number.isInteger(task?.reminderMinutes)) return "";
    return reminderPresets.includes(task.reminderMinutes) ? String(task.reminderMinutes) : "existing";
  }
  function taskTimingPayload(task = taskFor(editingTaskId)) {
    const dueTime = $("edit-due-time").value || null;
    if (dueTime !== null && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dueTime)) throw new Error(t("请选择有效的安排时刻。"));
    const changed = dueTime !== (task?.dueTime ?? null);
    const reminder = $("edit-reminder").value;
    const original = taskReminderValue(task);
    const reminderChanged = reminder !== original;
    const minutes = reminder ? Number(reminder) : null;
    const hasRelativeReminder = reminderChanged ? reminderPresets.includes(minutes)
      : Number.isInteger(task?.reminderMinutes) || task?.reminderRules?.some(rule => rule.type === "relative");
    if ((changed || taskScheduleDirty || reminderChanged) && hasRelativeReminder
        && (!dueTime || (!$("edit-date").value && $("edit-schedule").value !== "legacy-daily"))) {
      throw new Error(reminderChanged ? t("请先填写任务日期和时刻，再开启提醒。") : t("原有提醒需要日期和时刻，请保留这两项。"));
    }
    if (reminderChanged && reminder && !reminderPresets.includes(minutes)) throw new Error(t("请选择有效的提前量。"));
    const payload = changed ? { dueTime } : {};
    if (reminderChanged) {
      payload.reminderMinutes = minutes;
      if (task?.reminderRules?.length) payload.replaceReminders = true;
    }
    return payload;
  }
  function updateTaskReminderNote() {
    const task = taskFor(editingTaskId);
    const labels = [];
    const relativeLabel = minutes => minutes === 0 ? t("到点提醒") : t("提前 {0} 分钟", minutes);
    if (Number.isInteger(task?.reminderMinutes)) labels.push(relativeLabel(task.reminderMinutes));
    for (const rule of task?.reminderRules || []) {
      if (rule.type === "relative" && Number.isInteger(rule.minuteOffset)) labels.push(relativeLabel(rule.minuteOffset));
      if (rule.type === "absolute" && Number.isFinite(rule.at)) labels.push(`${dateOf(rule.at)} ${timeOf(rule.at)}`);
    }
    const reminder = $("edit-reminder").value;
    const label = reminder === "existing" ? t("{0} 条提醒", labels.length) : reminder ? relativeLabel(Number(reminder)) : "";
    $("edit-time-summary").textContent = [$("edit-due-time").value, label].filter(Boolean).join(" · ");
    let note = "";
    if (reminder === "existing") note = t("原有提醒：{0}", labels.join(t("、")));
    else if (taskReminderValue(task) === "existing") note = t("保存后将替换原有提醒。");
    else if (reminder && !$("edit-due-time").value) note = t("填写任务时刻后即可设置提醒。");
    $("edit-reminder-note").textContent = note;
    $("edit-time-error").textContent = "";
  }
  function recurrenceFromFields({ preset, date, frequency, interval, basis, endDate, weekdays, monthPattern, ordinal, weekday, anchorDate }) {
    if (["date", "once"].includes(preset)) return null;
    frequency = preset === "custom" ? frequency : ["weekly", "weekdays"].includes(preset) ? "week" : preset === "monthly" ? "month" : preset === "yearly" ? "year" : "day";
    interval = preset === "custom" ? Number(interval) : 1;
    basis = preset === "weekdays" ? "schedule" : basis || "schedule";
    if (!date) throw new Error(t("重复任务需要先选一个日期。"));
    if (!["day", "week", "month", "year"].includes(frequency) || !Number.isInteger(interval) || interval < 1 || interval > 365) throw new Error(t("重复间隔须为 1–365 的整数。"));
    const recurrence = { frequency, interval, basis, anchorDate: anchorDate || date, endDate: endDate || null };
    if (frequency === "week" && basis === "schedule") {
      recurrence.weekdays = preset === "weekdays" ? [1, 2, 3, 4, 5] : weekdays;
      if (!recurrence.weekdays?.length) throw new Error(t("请选择每周要重复的星期。"));
    }
    if (frequency === "month") {
      recurrence.monthPattern = monthPattern || "date";
      if (recurrence.monthPattern === "nth-weekday") {
        if (basis !== "schedule") throw new Error(t("第几个星期几需要选择“按原定日期”计算。"));
        recurrence.ordinal = Number(ordinal); recurrence.weekday = Number(weekday);
        if (![1, 2, 3, 4, 5, -1].includes(recurrence.ordinal) || !Number.isInteger(recurrence.weekday) || recurrence.weekday < 1 || recurrence.weekday > 7) throw new Error(t("请选择有效的第几个星期几。"));
      }
    }
    return recurrence;
  }
  function resetCommentComposer() {
    editingCommentId = null;
    editingCommentOriginalText = null;
    $("task-comment-text").value = "";
    $("task-comment-label").textContent = t("记一条进展");
    $("save-task-comment").textContent = t("添加记录");
    $("cancel-task-comment").hidden = true;
    $("task-comment-error").textContent = "";
    rememberTaskEditorDraft();
  }
  function finishEffortProgress(taskId, destination) {
    const page = $("task-comments-fold"), editor = $("task-editor");
    if (!destination || page._effortReturn !== destination || destination.taskId !== taskId
      || editingTaskId !== taskId || !editor.open) return;
    delete page._effortReturn;
    if (page.classList.contains("is-navigation-open")) closeSecondaryPage();
    if (!destination.closeEditor) return;
    editor.close();
    const target = destination.returnFocus;
    if (target?.isConnected && !target.disabled && !target.closest("[hidden], [inert]")) target.focus({ preventScroll: true });
    else $(`panel-${activePanel}`)?.querySelector("h1")?.focus({ preventScroll: true });
  }
  function renderTaskActivity() {
    const task = taskFor(editingTaskId);
    $("task-discussion").hidden = !task;
    if (!task) return;
    const comments = (state.taskComments || []).filter(item => item.taskId === task.id).sort((a, b) => a.createdAt - b.createdAt);
    $("task-comment-count").textContent = comments.filter(item => !item.deletedAt).length;
    $("task-comment-list").innerHTML = comments.length ? comments.map(item => `<article class="task-comment${item.deletedAt ? " is-deleted" : ""}"><div class="task-comment-meta"><time>${escape(dateOf(item.createdAt))} ${escape(timeOf(item.createdAt))}${item.updatedAt ? t(" · 已编辑") : ""}</time></div><p>${item.deletedAt ? t("这条进展已删除。") : escape(item.text)}</p>${!item.deletedAt && item.attachment ? `<a class="comment-attachment" href="/api/attachments/${encodeURIComponent(item.attachment.id)}" download>${escape(item.attachment.name || t("下载附件"))}</a>` : ""}${item.linkPreview && /^https?:\/\//i.test(item.linkPreview.url) ? `<a class="task-comment-attachment" href="${escape(item.linkPreview.url)}" target="_blank" rel="noopener noreferrer">${escape(item.linkPreview.title || item.linkPreview.url)}</a>` : ""}${item.source === "local" ? `<div class="planning-shortcuts">${item.deletedAt ? `<button type="button" class="text-button" data-comment-restore="${escape(item.id)}">${t("恢复记录")}</button>` : `<button type="button" class="text-button" data-comment-edit="${escape(item.id)}">${t("编辑")}</button><button type="button" class="text-button danger" data-comment-delete="${escape(item.id)}">${t("删除")}</button>`}</div>` : ""}</article>`).join("") : `<p class="micro">${t("记下这次推进的一小步，之后回顾时就能看到。")}</p>`;
  }
  async function saveTaskComment(event) {
    event.preventDefault();
    const taskId = editingTaskId, commentId = editingCommentId, text = $("task-comment-text").value.trim();
    const destination = $("task-comments-fold")._effortReturn;
    const task = taskFor(taskId), comment = (state.taskComments || []).find(item => item.id === commentId);
    if (!task || !text || text.length > 5000) return;
    if (commentId && (!comment || comment.taskId !== taskId || comment.source !== "local" || comment.deletedAt || comment.text !== editingCommentOriginalText)) {
      $("task-comment-error").textContent = t("这条进展已在别处修改或删除。草稿仍保留，请先复制草稿，取消编辑后重新打开核对。");
      return;
    }
    const body = { ...(commentId ? { commentId } : { taskId }), text, expectedRevision: state.revision };
    if (await mutate(`/api/tasks/comments/${commentId ? "update" : "add"}`, body, commentId ? t("进展已更新。") : t("进展已记录。"))) {
      if (editingTaskId === taskId) {
        resetCommentComposer(); renderTaskActivity();
        if (!commentId) finishEffortProgress(taskId, destination);
      }
    } else $("task-comment-error").textContent = pendingMutation ? t("结果待确认，请关闭窗口后使用页面顶部的同一次操作确认。") : t("尚未保存，请查看页面提示。");
  }
  async function changeTaskComment(id, action) {
    const item = (state.taskComments || []).find(comment => comment.id === id && comment.taskId === editingTaskId);
    if (!item || item.source !== "local" || !["delete", "restore"].includes(action)) return;
    const saved = await mutate(`/api/tasks/comments/${action}`, { commentId: id, expectedRevision: state.revision }, action === "delete" ? t("记录已删除，可以恢复。") : t("记录已恢复。"));
    $("task-comment-error").textContent = saved ? "" : pendingMutation ? t("结果待确认，请关闭窗口后使用页面顶部的同一次操作确认。") : t("记录还没更新，请查看页面提示。");
    renderTaskActivity();
  }
  // TASK_EDITOR_DRAFT_START — drafts are kept in this browser tab until sign-out.
  const taskDraftFields = ["edit-title", "edit-notes", "edit-project", "edit-date", "edit-schedule", "edit-due-time", "edit-reminder",
    "edit-month-pattern", "edit-ordinal", "edit-month-weekday", "edit-frequency", "edit-interval", "edit-basis", "edit-end-date"];
  let taskDraftScope = null, taskDrafts = new Map(), taskDraftInitial = null;
  const taskDraftKey = () => editingTaskId || "__new__";
  const currentTaskDraftScope = () => storageScope();
  function taskDraftStore() {
    const scope = currentTaskDraftScope();
    if (scope !== taskDraftScope) {
      taskDraftScope = scope;
      const saved = scope === null ? null : readStorage(TASK_DRAFT_KEY);
      taskDrafts = new Map(Array.isArray(saved) ? saved.filter(row => Array.isArray(row) && typeof row[0] === "string"
        && row[1]?.values && row[1]?.original && Array.isArray(row[1].values.weekdays)) : []);
    }
    return taskDrafts;
  }
  function taskDraftValues() {
    return { fields: Object.fromEntries(taskDraftFields.map(id => [id, String($(id).value)])),
      weekdays: [...document.querySelectorAll("[data-weekday]:checked")].map(input => Number(input.value)) };
  }
  function taskDraftComment() {
    const text = $("task-comment-text").value;
    return text && text !== (editingCommentId ? editingCommentOriginalText : "")
      ? { text, id: editingCommentId, originalText: editingCommentOriginalText } : null;
  }
  function flushTaskDraftStore() { writeStorage(TASK_DRAFT_KEY, [...taskDrafts.entries()]); }
  function rememberTaskEditorDraft({ closed = false } = {}) {
    if (!state || !taskDraftInitial || !closed && !$("task-editor").open
      || taskDraftInitial.scope !== currentTaskDraftScope() || taskDraftInitial.key !== taskDraftKey()) return;
    const drafts = taskDraftStore(), values = taskDraftValues(), comment = taskDraftComment();
    if (JSON.stringify(values) === JSON.stringify(taskDraftInitial.values) && !comment) drafts.delete(taskDraftKey());
    else drafts.set(taskDraftKey(), { submissionId: drafts.get(taskDraftKey())?.submissionId, commentSubmissionId: drafts.get(taskDraftKey())?.commentSubmissionId,
      values, original: taskDraftInitial.values, baseline: editingTaskBaseline,
      scheduleDirty: taskScheduleDirty, weekdayDirty: $("edit-weekdays").dataset.dirty === "true", comment, today: newTaskReturnsToToday });
    flushTaskDraftStore();
  }
  function showTaskDraftNotice(message = t("已恢复未保存的内容。")) {
    $("task-draft-notice").hidden = false;
    $("task-draft-status").textContent = message;
  }
  function beginTaskEditorDraft() {
    const drafts = taskDraftStore(), draft = drafts.get(taskDraftKey());
    taskDraftInitial = { scope: currentTaskDraftScope(), key: taskDraftKey(), values: taskDraftValues() };
    $("task-draft-notice").hidden = true;
    $("task-draft-status").textContent = "";
    if (!draft) return;
    taskDraftInitial.values = draft.original;
    const projectId = draft.values.fields?.["edit-project"];
    if (typeof projectId === "string") {
      fillProjectSelect(projectId);
      if (editingTaskId && projectId && !state.projects?.some(project => project.id === projectId)) {
        const option = document.createElement("option"); option.value = projectId;
        option.textContent = t("原项目已不可用，请重新选择。"); option.disabled = true; $("edit-project").append(option);
      }
    }
    for (const id of taskDraftFields) {
      if (id === "edit-project" && !editingTaskId) continue;
      if (typeof draft.values.fields?.[id] === "string") $(id).value = draft.values.fields[id];
    }
    document.querySelectorAll("[data-weekday]").forEach(input => { input.checked = draft.values.weekdays.includes(Number(input.value)); });
    editingTaskBaseline = draft.baseline;
    taskScheduleDirty = Boolean(draft.scheduleDirty);
    $("edit-weekdays").dataset.dirty = draft.weekdayDirty ? "true" : "false";
    selectedTaskProjectId = $("edit-project").value;
    newTaskReturnsToToday = Boolean(draft.today);
    if (draft.comment && typeof draft.comment.text === "string") {
      $("task-comment-text").value = draft.comment.text;
      editingCommentId = draft.comment.id || null;
      editingCommentOriginalText = draft.comment.originalText ?? null;
      $("task-comment-label").textContent = editingCommentId ? t("编辑进展") : t("记一条进展");
      $("save-task-comment").textContent = editingCommentId ? t("保存记录") : t("添加记录");
      $("cancel-task-comment").hidden = !editingCommentId;
    }
    $("edit-notes-fold").open ||= !!$("edit-notes").value;
    $("edit-notes-summary").textContent = $("edit-notes").value ? t("已填写") : "";
    $("edit-repeat-extra").hidden = !["yearly", "custom"].includes($("edit-schedule").value);
    updateScheduleFields("edit"); updateNewTaskContext(); updateTaskReminderNote();
    showTaskDraftNotice();
  }
  function clearTaskEditorDraft() {
    taskDraftStore().delete(taskDraftKey()); flushTaskDraftStore(); taskDraftInitial = null;
    $("task-draft-notice").hidden = true;
    $("task-draft-status").textContent = "";
  }
  function attachTaskDraftSubmission(request) {
    const comment = ["/api/tasks/comments/add", "/api/tasks/comments/update"].includes(request.path);
    if (!comment && !["/api/tasks", "/api/tasks/update"].includes(request.path) || !$("task-editor").open || !taskDraftInitial) return;
    if (request.path === "/api/tasks/update" && request.body.taskId !== editingTaskId) return;
    if (request.path === "/api/tasks" && editingTaskId) return;
    rememberTaskEditorDraft();
    const draft = taskDraftStore().get(taskDraftKey());
    if (!draft) return;
    if (comment) {
      if (!draft.comment || draft.comment.text.trim() !== request.body.text) return;
      draft.commentSubmissionId = request.body.requestId;
      request.taskDraft = { key: taskDraftKey(), comment: draft.comment };
      flushTaskDraftStore(); return;
    }
    draft.submissionId = request.body.requestId;
    request.taskDraft = { key: taskDraftKey(), values: taskDraftValues() };
    flushTaskDraftStore();
  }
  function reconcileTaskDraftSubmission(request, result) {
    if (!state || !request.taskDraft) return;
    const key = request.taskDraft.key, store = taskDraftStore();
    if (taskDraftInitial?.key === key && $("task-editor").open) rememberTaskEditorDraft();
    const draft = store.get(key);
    if (request.taskDraft.comment) {
      if (draft?.commentSubmissionId !== request.body.requestId) return;
      if (JSON.stringify(draft.comment) === JSON.stringify(request.taskDraft.comment)) {
        draft.comment = null;
        if (taskDraftInitial?.key === key && JSON.stringify(taskDraftComment()) === JSON.stringify(request.taskDraft.comment)) resetCommentComposer();
      }
      delete draft.commentSubmissionId;
      if (JSON.stringify(draft.values) === JSON.stringify(draft.original) && !draft.comment) store.delete(key);
      else store.set(key, draft);
      flushTaskDraftStore(); return;
    }
    if (draft?.submissionId !== request.body.requestId) return;
    // A new task has a server-generated ID. Only the matching persisted request
    // result identifies it; a replay must never infer an entity from its title.
    const createdId = request.path === "/api/tasks" && result?.requestResult?.requestId === request.body.requestId
      && typeof result.requestResult.taskId === "string" ? result.requestResult.taskId : null;
    const id = request.body.taskId || createdId, task = id ? taskFor(id) : null;
    if (!task) return;
    const remaining = JSON.stringify(draft.values) !== JSON.stringify(request.taskDraft.values) || draft.comment;
    store.delete(key);
    if (remaining) {
      // Only rebase on the acknowledged fields. A later conflicting server edit
      // still leaves the old baseline, so reopening cannot silently overwrite it.
      const matches = Object.entries(request.body).every(([field, value]) => ["requestId", "expectedRevision", "taskId", "replaceReminders"].includes(field)
        || JSON.stringify(task[field] ?? null) === JSON.stringify(value ?? null));
      draft.original = request.taskDraft.values;
      if (matches) draft.baseline = taskEditSnapshot(task);
      delete draft.submissionId;
      store.set(id, draft);
    }
    if (taskDraftInitial?.key === key) {
      if (remaining) {
        editingTaskId = id; editingTaskBaseline = draft.baseline;
        taskDraftInitial = { scope: currentTaskDraftScope(), key: id, values: draft.original };
      } else taskDraftInitial = null;
    }
    flushTaskDraftStore();
  }
  function rebaseStoredTaskDraftSchedule(taskId, before, task) {
    if (!state || !before || !task) return false;
    const draft = taskDraftStore().get(taskId), fields = ["plannedDate", "dailyOverrideDate", "recurrenceOverride"];
    if (!draft?.baseline || draft.scheduleDirty || !draft.values?.fields || !draft.original?.fields
      || draft.values.fields["edit-date"] !== draft.original.fields["edit-date"]
      || fields.some(field => JSON.stringify(draft.baseline[field] ?? null) !== JSON.stringify(before[field] ?? null))) return false;
    // A confirmed move (or undo) may arrive after a reload, before its editor is
    // reopened. Rebase only its acknowledged date; preserve unsaved content and
    // every other field's original conflict baseline.
    // An open editor shares these references with its draft. Keep its old
    // baseline intact until updateRescheduledEditor validates and updates it.
    draft.baseline = { ...draft.baseline };
    draft.values = { ...draft.values, fields: { ...draft.values.fields } };
    draft.original = { ...draft.original, fields: { ...draft.original.fields } };
    for (const field of fields) draft.baseline[field] = JSON.parse(JSON.stringify(task[field] ?? null));
    const date = taskDate(task) || "";
    draft.values.fields["edit-date"] = date; draft.original.fields["edit-date"] = date;
    flushTaskDraftStore(); return true;
  }
  function rebaseTaskEditorDraftFields(ids) {
    if (!taskDraftInitial || taskDraftInitial.key !== taskDraftKey()) return;
    for (const id of ids) if (taskDraftFields.includes(id)) taskDraftInitial.values.fields[id] = String($(id).value);
    rememberTaskEditorDraft();
  }
  function discardTaskEditorDraft() {
    const id = editingTaskId, today = newTaskReturnsToToday;
    clearTaskEditorDraft();
    openTaskEditor(id, { today });
  }
  function clearTaskDraftSession() {
    taskDraftInitial = null; taskDrafts.clear(); taskDraftScope = null;
  }
  // TASK_EDITOR_DRAFT_END

  let taskEditorGeneration = 0;
  let newTaskReturnsToToday = false;
  function updateNewTaskContext() {
    const date = $("edit-date").value, today = localDate();
    const isToday = date === today, isTomorrow = date === dayAfter(today, 1);
    $("edit-date-today").setAttribute("aria-pressed", String(isToday));
    $("edit-date-tomorrow").setAttribute("aria-pressed", String(isTomorrow));
    $("edit-date-selection").hidden = isToday || isTomorrow;
    $("edit-date-selection").textContent = isToday || isTomorrow ? "" : date ? localizedDate(date) : t("未安排日期");
    document.querySelectorAll("[data-new-repeat]").forEach(button => {
      const preset = button.dataset.newRepeat;
      if (preset === "other") button.setAttribute("aria-expanded", String(!$("edit-repeat-extra").hidden));
      else button.setAttribute("aria-pressed", String(preset === $("edit-schedule").value));
    });
  }
  function openTaskEditor(id = null, { today = false, projectId = "" } = {}) {
    rememberTaskEditorDraft();
    taskDraftInitial = null;
    taskEditorGeneration++;
    const task = id ? taskFor(id) : null;
    if (id && !task) return;
    delete $("task-comments-fold")._effortReturn;
    projectTaskDraft = null;
    newTaskReturnsToToday = !task && today;
    editingTaskId = task?.id || null;
    editingTaskBaseline = taskEditSnapshot(task);
    taskScheduleDirty = false;
    $("task-editor-title").textContent = task ? t("任务详情") : t("新任务");
    $("edit-title-copy").textContent = task ? t("任务名称") : today ? t("今天具体做什么？") : t("想做什么？");
    $("edit-new-context").hidden = !!task;
    $("edit-repeat-extra").hidden = true;
    $("edit-title").value = task?.title || "";
    $("edit-title").maxLength = 500;
    $("edit-schedule-fields").hidden = !task;
    $("edit-schedule").value = task?.scheduleMode === "daily" ? "legacy-daily" : task?.recurrence ? task.recurrence.interval === 1 ? ({ day: "daily", week: "weekly", month: "monthly", year: "yearly" })[task.recurrence.frequency] || "custom" : "custom" : "date";
    $("edit-repeat-select-field").hidden = $("edit-schedule").value !== "legacy-daily";
    $("edit-repeat-extra").hidden = !["yearly", "custom"].includes($("edit-schedule").value);
    $("edit-date").value = task ? taskDate(task) : localDate();
    $("edit-due-time").value = task?.dueTime || "";
    const reminder = taskReminderValue(task);
    $("edit-reminder-existing").hidden = reminder !== "existing";
    $("edit-reminder").value = reminder;
    $("edit-month-pattern").value = task?.recurrence?.monthPattern || "date";
    $("edit-ordinal").value = String(task?.recurrence?.ordinal || 1);
    $("edit-month-weekday").value = String(task?.recurrence?.weekday || 1);
    $("edit-frequency").value = task?.recurrence?.frequency || "day";
    $("edit-interval").value = task?.recurrence?.interval || 1;
    $("edit-basis").value = task?.recurrence?.basis || "schedule";
    $("edit-end-date").value = task?.recurrence?.endDate || "";
    const selectedDays = task?.recurrence?.weekdays || [weekdayOf($("edit-date").value || localDate())];
    $("edit-weekdays").dataset.dirty = "false";
    document.querySelectorAll("[data-weekday]").forEach(input => { input.checked = selectedDays.includes(Number(input.value)); });
    $("edit-notes").value = task?.notes || "";
    $("edit-notes-fold").classList.toggle("notes-always-open", !!task);
    $("edit-notes-fold").open = !!task;
    $("edit-notes-summary").textContent = task?.notes ? t("已填写") : "";
    $("edit-time-details").open = false;
    resetCommentComposer();
    $("task-comment-status").textContent = "";
    $("task-comments-fold").open = !!task;
    renderTaskActivity();
    $("edit-rule-details").open = false;
    fillProjectSelect(task?.projectId || projectId);
    $("edit-project-label").hidden = false;
    $("edit-project").hidden = false;
    updateNewTaskContext();
    const projectLock = taskProjectLock(task);
    $("edit-project").disabled = !!projectLock;
    $("edit-project-note").textContent = projectLock;
    updateScheduleFields("edit");
    updateTaskReminderNote();
    $("task-add-time").hidden = !task;
    $("task-editor-actions").hidden = !task;
    $("archive-task").hidden = !task?.archived;
    $("archive-task").textContent = t("恢复任务");
    $("task-actions-error").textContent = "";
    $("save-task").textContent = task ? t("保存") : t("添加任务");
    $("edit-error").textContent = "";
    beginTaskEditorDraft();
    renderControls(); $("task-editor").showModal(); $("task-editor").scrollTop = 0;
    if (!task) $("edit-title").focus({ preventScroll: true });
  }
  function newTaskNotice(plannedDate) {
    const today = localDate();
    if (!plannedDate) return t("已保存到任务库。");
    if (plannedDate === today) return t("已加入今日待办。");
    if (plannedDate === dayAfter(today, 1)) return t("已安排到明天，可在任务库查看。");
    return t("已安排到 {0}，可在任务库查看。", localizedDate(plannedDate));
  }
  function taskSchedulePayload(task) {
    const preset = $("edit-schedule").value;
    if (preset === "legacy-daily") return { scheduleMode: "daily", plannedDate: null };
    const plannedDate = $("edit-date").value || null;
    const recurrence = recurrenceFromFields({ preset, date: plannedDate, frequency: $("edit-frequency").value, interval: $("edit-interval").value,
      basis: $("edit-basis").value, endDate: $("edit-end-date").value, weekdays: [...document.querySelectorAll("[data-weekday]:checked")].map(input => Number(input.value)),
      monthPattern: $("edit-month-pattern").value, ordinal: $("edit-ordinal").value, weekday: $("edit-month-weekday").value,
      anchorDate: task?.recurrence && !taskScheduleDirty ? task.recurrence.anchorDate : plannedDate });
    return { scheduleMode: recurrence ? "recurring" : "date", plannedDate, recurrence };
  }
  function updateBudgetOptions() {
    const minutes = Number($("project-quota").value);
    document.querySelectorAll("[data-budget-minutes]").forEach(button => {
      const option = button.dataset.budgetMinutes;
      const selected = option === "custom" ? minutes > 0 && ![15, 30, 60].includes(minutes) : minutes === Number(option);
      button.setAttribute("aria-pressed", String(selected));
    });
  }
  function openProjectEditor(id = null, { fromTask = false } = {}) {
    const project = (state.projects || []).find(item => item.id === id);
    $("project-editor")._budgetReturnProjectId = document.activeElement?.closest?.("#category-progress")
      ? document.activeElement.dataset.editProject : null;
    projectTaskDraft = fromTask ? { taskId: editingTaskId, requestId: null } : null;
    editingProjectId = project?.id || null;
    editingProjectBaseline = project ? JSON.stringify(project) : null;
    $("project-editor-title").textContent = project ? t("编辑项目") : t("新建项目");
    $("project-name-label").textContent = project ? t("项目名称") : t("想为哪件事留时间？");
    $("project-name").value = project?.name || "";
    $("project-quota").value = project?.quotaMinutes > 0 ? project.quotaMinutes : "";
    updateBudgetOptions();
    $("project-actions").hidden = !project;
    $("archive-project").hidden = !project;
    $("archive-project").textContent = project?.archived ? t("恢复项目") : t("归档项目");
    $("project-error").textContent = "";
    renderControls(); $("project-editor").showModal();
  }
  function renderSettings() {
    if (!state) return;
    const settings = state.settings || { quotaDeadline: "21:00", reminderTime: "20:00", weekStart: 1 };
    if (!settingsDirty) {
      $("quota-deadline").value = settings.quotaDeadline;
      $("reminder-time").value = settings.reminderTime;
    }
    const reviewLocked = Number.isFinite(state.reviewSchedule?.editableAt) && state.reviewSchedule.editableAt > now();
    if ($("review-settings-form").dataset?.dirty !== "true" || reviewLocked) {
      if (reviewLocked && $("review-settings-form").dataset) $("review-settings-form").dataset.dirty = "false";
      $("daily-review-time").value = settings.dailyReviewTime || "22:00";
      $("weekly-review-time").value = settings.weeklyReviewTime || "22:00";
      $("week-start").value = String(settings.weekStart || 1);
    }
    const weekdays = ["", t("周一"), t("周二"), t("周三"), t("周四"), t("周五"), t("周六"), t("周日")];
    const weekStart = Number(settings.weekStart) || 1, weekEnd = weekStart === 1 ? 7 : weekStart - 1;
    const schedule = state.reviewSchedule || {};
    const upcoming = [[t("日复盘"), schedule.nextDailyAt], [t("周复盘"), schedule.nextWeeklyAt]].filter(([, at]) => Number.isFinite(at));
    $("review-schedule-next").textContent = upcoming.map(([label, at]) => t("下次{0}：{1} {2}", label, dateOf(at, true), timeOf(at))).join("；");
    $("review-schedule-edit-note").textContent = Number.isFinite(schedule.editableAt) && schedule.editableAt > now()
      ? t("本周已修改。{0} {1} 后可再次修改。已保存复盘保持不变。", dateOf(schedule.editableAt, true), timeOf(schedule.editableAt))
      : t("每个自然周可修改一次，周一恢复修改机会；不影响预算提醒时间的修改。");
    $("rhythm-settings-summary").textContent = t("{0} 提醒 · {1} 前完成", settings.reminderTime, settings.quotaDeadline);
    $("review-settings-summary").textContent = t("每天 {0} · {1} {2}", settings.dailyReviewTime || "22:00", weekdays[weekEnd], settings.weeklyReviewTime || "22:00");
    renderReviewSchedulePreview();
  }
  function renderReviewSchedulePreview() {
    const settings = state?.settings || {};
    const start = Number($("week-start").value);
    const time = $("weekly-review-time").value;
    const changed = start !== (settings.weekStart || 1)
      || time !== (settings.weeklyReviewTime || "22:00")
      || $("daily-review-time").value !== (settings.dailyReviewTime || "22:00");
    const valid = Number.isInteger(start) && start >= 1 && start <= 7 && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
    const weekdays = ["", t("周一"), t("周二"), t("周三"), t("周四"), t("周五"), t("周六"), t("周日")];
    const end = start === 1 ? 7 : start - 1;
    $("review-schedule-summary").textContent = valid
      ? t("{0}{1}至{2} · {3} {4} 生成周回顾", changed ? t("保存后：") : "", weekdays[start], weekdays[end], weekdays[end], time)
      : "";
    $("review-schedule-summary").hidden = !valid;
    $("review-schedule-next").hidden = changed;
  }
  async function observeLegacyReview() {
    const request = legacyReviewRequests[0];
    if (!request || observingLegacyReview || isOffline() || !connected || !state) return;
    observingLegacyReview = true;
    try {
      const result = await api(`/api/insights/status?requestId=${encodeURIComponent(request.body.requestId)}`);
      if (result.definitive || ["done", "failed", "expired", "not-found"].includes(result.status)) {
        legacyReviewRequests = legacyReviewRequests.filter((item) => item.body.requestId !== request.body.requestId);
        writeStorage(LEGACY_REVIEW_KEY, legacyReviewRequests.length ? legacyReviewRequests : null);
        if (result.status === "done") for (const [key, bundle] of reviewBundles) if (bundle.status === "legacy") reviewBundles.delete(key);
      }
      if (result.state) adoptState(result.state);
    } catch { /* The next ordinary refresh observes the same ID; it never resends AI work. */ }
    finally { observingLegacyReview = false; renderReview(); renderControls(); }
  }
  function selectedReviewBundle() {
    return reviewBundle?.kind === reviewKind && reviewBundle.requestedDate === reviewDate ? reviewBundle : null;
  }
  function reviewPeriod(kind, date) {
    const selected = Number.isFinite(calendar.calendarDateValue(date)) ? date : localDate();
    const first = kind === "day" ? selected : calendar.weekStartDay(selected, state.settings?.weekStart || 1);
    return { start: startOfLocalDate(first), end: startOfLocalDate(dayAfter(first, kind === "day" ? 1 : 7)) };
  }
  function resetReviewPeriod() {
    analyticsSequence++;
    analyticsLoading = false;
    analytics = null;
    reviewBundle = null;
    reviewReadError = "";
    $("analytics-result").replaceChildren();
    $("analytics-result")._analyticsMarkup = null;
  }
  async function moveReviewPeriod(direction) {
    if (direction !== -1 && direction !== 1) return;
    const today = localDate(), date = reviewDate || today;
    const period = reviewPeriod(reviewKind, date), current = reviewPeriod(reviewKind, today);
    if (direction === 1 && period.start >= current.start) return;
    const next = dayAfter(date, direction * (reviewKind === "week" ? 7 : 1));
    if (!next) return;
    reviewDate = next > today ? today : next;
    reviewDateExplicit = true;
    $("review-date").value = reviewDate;
    resetReviewPeriod();
    renderReview();
    await loadAnalytics();
  }
  async function loadAnalytics() {
    if (!state || isOffline() || !connected) return;
    if (!reviewDateExplicit && reviewDate !== localDate()) {
      resetReviewPeriod();
      reviewDate = localDate();
      $("review-date").value = reviewDate;
    }
    if (!reviewDate) reviewDate = localDate();
    if (!$("review-date").value && document.activeElement !== $("review-date")) $("review-date").value = reviewDate;
    const requestedKind = reviewKind, requestedDate = reviewDate, period = reviewPeriod(reviewKind, reviewDate);
    const key = `${requestedKind}:${requestedDate}`;
    if (analyticsLoading && reviewLoadingKey === key) return;
    const sequence = ++analyticsSequence;
    const stillSelected = () => sequence === analyticsSequence && requestedKind === reviewKind && requestedDate === reviewDate;
    const matchesCurrentWeek = (bundle) => reviewDateExplicit || requestedKind !== "week"
      || bundle.date === localDate(period.start) && (!bundle.analytics || bundle.analytics.start === period.start && bundle.analytics.end === period.end);
    const cached = !globalThis.ThisMomentLocal && reviewBundles.get(key);
    if (cached?.analytics && matchesCurrentWeek(cached) && ["ready", "empty", "failed", "uncertain", "legacy", "statistics"].includes(cached.status)) {
      reviewBundle = cached; analytics = cached.analytics || null; reviewReadError = "";
      analyticsLoading = false; $("analytics-status").textContent = "";
      renderAnalytics(); renderReview(); renderControls(); return;
    }
    analyticsLoading = true;
    reviewLoadingKey = key;
    $("analytics-status").textContent = analytics ? "" : t("正在读取记录…");
    renderControls();
    try {
      const query = `kind=${encodeURIComponent(requestedKind)}&date=${encodeURIComponent(requestedDate)}`;
      let bundle = null;
      try {
        const result = await api(`/api/reviews?${query}`);
        if (!result || result.kind !== requestedKind || !/^\d{4}-\d{2}-\d{2}$/.test(result.date || "") || typeof result.status !== "string")
          throw new Error(t("复盘格式错误。"));
        if (matchesCurrentWeek(result)) bundle = { ...result, requestedDate };
      } catch { /* The latest records remain available if a saved snapshot cannot be read. */ }
      if (!stillSelected() || !state) return;
      let stats = bundle?.analytics || null;
      if (!stats) {
        const live = await api(`/api/analytics?${query}`);
        if (!stillSelected()) return;
        if (live?.kind !== requestedKind || live.start !== period.start || live.end !== period.end || !Number.isFinite(live.asOf))
          throw new Error(t("本期记录暂时无法读取。"));
        stats = live;
      }
      reviewBundle = bundle;
      analytics = stats;
      if (bundle?.analytics) {
        reviewBundles.set(key, bundle);
        if (reviewBundles.size > 20) reviewBundles.delete(reviewBundles.keys().next().value);
      }
      analyticsFetchedAt = Number.isFinite(stats?.asOf) ? stats.asOf : now();
      reviewReadError = "";
      $("analytics-status").textContent = "";
      renderAnalytics(); renderReview();
    } catch (error) {
      if (!stillSelected()) return;
      reviewReadError = t("暂时无法读取记录：{0}", error.message);
      $("analytics-status").textContent = "";
      renderReview();
    } finally {
      if (sequence === analyticsSequence) {
        analyticsLoading = false;
        reviewLoadingKey = "";
      }
      renderControls();
    }
  }
  function reviewProgress(analytics, completedTasks) {
    const result = new Map();
    if (!Number.isFinite(analytics.asOf) || !Number.isFinite(analytics.start) || !Number.isFinite(analytics.end)) return result;
    const inPeriod = (at) => Number.isFinite(at) && at >= analytics.start && at < analytics.end && at <= analytics.asOf;
    const ids = new Set(completedTasks.map((task) => task.id));
    function add(id, at, label, value) {
      const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
      if (!text || (result.get(id)?.at ?? -Infinity) > at) return;
      const characters = Array.from(text);
      result.set(id, { at, label, text: characters.length > 80 ? characters.slice(0, 80).join("") + "…" : text });
    }
    for (const change of state.taskChanges || []) {
      if (!ids.has(change.taskId) || change.kind !== "notes" || !inPeriod(change.at) || typeof change.after !== "string") continue;
      const previous = new Set(String(change.before || "").split(/\r?\n/).map((line) => line.trim()));
      const added = change.after.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !previous.has(line));
      if (added) add(change.taskId, change.at, t("备注更新"), added.replace(/^[-*]\s+/, ""));
    }
    for (const comment of state.taskComments || []) {
      const at = comment.updatedAt ?? comment.createdAt;
      if (ids.has(comment.taskId) && inPeriod(at) && !Number.isFinite(comment.deletedAt))
        add(comment.taskId, at, t("进展"), comment.text);
    }
    return result;
  }
  function renderReviewQuotas(stats) {
    const targets = new Map();
    const names = {
      category: new Map((stats.categories || []).map(item => [item.id, item.name])),
      task: new Map((stats.tasks || []).map(item => [item.id, item.title])),
    };
    for (const day of stats.quotaDays || []) {
      for (const [kind, entries] of [["category", day.categories], ["task", day.tasks]]) {
        for (const item of entries || []) {
          if (typeof item.id !== "string" || !Number.isFinite(item.quotaSeconds) || item.quotaSeconds <= 0) continue;
          const key = `${kind}:${item.id}`;
          if (!targets.has(key)) targets.set(key, { title: names[kind].get(item.id) || (kind === "task" ? t("历史任务") : t("历史项目")), actual: 0, goal: 0, met: 0, days: 0 });
          const target = targets.get(key);
          target.actual += Number.isFinite(item.seconds) ? Math.max(0, item.seconds) : 0;
          target.goal += item.quotaSeconds;
          target.days++;
          if (item.met === true) target.met++;
        }
      }
    }
    if (!targets.size) return "";
    const rows = [...targets.values()].map(({ title, actual, goal, met, days }) => {
      const reached = met === days;
      const percent = Math.floor(actual / goal * 100);
      const status = `${stats.kind === "week" ? t("达标 {0} / {1} 天", met, days) : reached ? t("已达标") : t("未达标")} · ${percent}%`;
      const amounts = `${goal % 60 ? quotaDuration(actual) : durationText(actual)} / ${quotaDuration(goal)}`;
      return `<li class="review-quota-row${reached ? " reached" : ""}"><div><h3>${escape(title)}</h3><span>${status}</span></div><strong>${amounts}</strong><progress max="${goal}" value="${Math.min(actual, goal)}" aria-label="${t("{0}，实际用时与预算：{1}", escape(title), amounts)}"></progress></li>`;
    });
    return `<section class="review-facts" aria-labelledby="review-quota-heading"><div class="section-title"><h2 id="review-quota-heading">${t("预算进度")}</h2></div><ul class="review-quota-list">${rows.join("")}</ul></section>`;
  }
  function renderReviewTimeline(stats) {
    const rhythm = stats.rhythm;
    if (!Array.isArray(rhythm?.hourly) || !rhythm.hourly.length) return "";
    const hourly = Array.from({ length: 24 }, () => 0);
    for (const { hour, seconds } of rhythm.hourly) {
      if (Number.isInteger(hour) && hour >= 0 && hour < 24 && Number.isFinite(seconds) && seconds > 0) hourly[hour] = seconds;
    }
    const peak = Math.max(...hourly);
    if (!peak) return "";
    const formatHour = hour => `${String(hour).padStart(2, "0")}:00`;
    const peakHours = hourly.flatMap((seconds, hour) => seconds === peak ? [hour] : []);
    const peakRange = `${formatHour(peakHours[0])}–${formatHour(peakHours[0] + 1)}`;
    const peakLabel = peakHours.length > 1 ? t("{0} 等 {1} 个时段并列最多", peakRange, peakHours.length) : t("{0} 投入最多", peakRange);
    const bars = hourly.map(seconds => {
      const height = seconds / peak * 100;
      return `<div><svg viewBox="0 0 10 100" preserveAspectRatio="none"><rect class="${seconds === peak ? "is-peak" : ""}" x="0" y="${100 - height}" width="10" height="${height}" rx="2"/></svg></div>`;
    }).join("");
    let previousDay = null;
    const timezone = stats.timezone || accountTimezone();
    const segments = (rhythm.timeline || []).filter(row => Number.isFinite(row.start) && Number.isFinite(row.end) && row.end > row.start).map(row => {
      const day = localDate(row.start, timezone);
      const date = stats.kind === "week" && day !== previousDay ? `<li class="timeline-day-label">${dateOf(row.start, false, timezone)}</li>` : "";
      previousDay = day;
      const endTime = localDate(row.end, timezone) !== day && row.end === dayStart(row.end, timezone) ? "24:00" : timeOf(row.end, timezone);
      return `${date}<li><span class="timeline-clock-range">${timeOf(row.start, timezone)}–${endTime}</span><span>${escape(row.title || t("历史任务"))}${row.ongoing ? t("（计时中）") : ""}</span></li>`;
    }).join("");
    return `<details class="review-disclosure review-timeline" data-review-inline><summary><span>${t("时间轨迹")}</span><small>${peakLabel}</small></summary>
      <div class="review-timeline-body"><p class="review-peak-duration">${t("该时段累计 ")}<strong>${durationText(peak)}</strong></p>
      <div class="review-hour-chart" aria-hidden="true">${bars}</div><div class="review-hour-axis" aria-hidden="true"><span>${t("0时")}</span><span>${t("6时")}</span><span>${t("12时")}</span><span>${t("18时")}</span><span>${t("24时")}</span></div>
      ${segments ? `<ul class="review-timeline-list" aria-label="${t("计时明细")}">${segments}</ul>` : ""}
      ${rhythm.timelineTruncated ? `<p class="micro">${t("明细仅显示最早的 200 段。上方时段统计包含本期全部计时。")}</p>` : ""}</div></details>`;
  }
  function renderReviewProgress(stats) {
    const records = Array.isArray(stats.progressRecords) ? stats.progressRecords : [];
    if (!records.length) return "";
    const timezone = stats.timezone || accountTimezone();
    const row = record => {
      const label = record.kind === "notes" ? t("备注更新") : t("进展记录");
      const status = record.checkinCount > 0 ? t("已打卡") : t("有推进");
      const characters = Array.from(record.text || "");
      const text = escape(record.text);
      const body = characters.length > 160
        ? `<details class="review-progress-detail" data-review-inline><summary>${escape(characters.slice(0, 160).join(""))}… <span>${t("查看全文")}</span></summary><p class="review-progress-text">${text}</p></details>`
        : `<p class="review-progress-text">${text}</p>`;
      return `<li><div><strong>${escape(record.title || t("历史任务"))}</strong><p class="micro">${escape(record.projectName || t("未分组"))} · ${dateOf(record.at, false, timezone)} · ${label} · ${status}</p>${body}</div></li>`;
    };
    const first = records.slice(0, 3), rest = records.slice(3);
    const more = rest.length ? `<details class="review-disclosure review-more-progress" data-review-inline><summary>${t("其余 {0} 条进展", rest.length)}</summary><ul class="review-fact-list">${rest.map(row).join("")}</ul></details>` : "";
    const limit = stats.omittedProgressRecordCount > 0 ? `<p class="micro">${t("显示本期最近 {0} 条进展。", records.length)}</p>` : "";
    return `<section class="review-facts" aria-labelledby="review-progress-heading"><div class="section-title"><h2 id="review-progress-heading">${t("任务进展")}</h2></div><ul class="review-fact-list">${first.map(row).join("")}</ul>${more}${limit}</section>`;
  }
  function renderReviewProjects(stats) {
    let groups = stats.projectDetails;
    const legacy = !Array.isArray(groups);
    if (legacy) {
      // Old saved packages contain names, not project IDs. Use only their
      // frozen grouping; never join today's project membership to an old report.
      if (!Array.isArray(stats.projects) || !stats.projects.length) return null;
      const byName = new Map();
      const group = name => {
        name = name || t("未分组");
        if (!byName.has(name)) byName.set(name, { key: name, name, seconds: 0, budgets: [], completedTasks: [], progressRecords: [] });
        return byName.get(name);
      };
      for (const project of stats.projects) group(project.name).seconds += Math.max(0, project.seconds || 0);
      for (const task of stats.tasks || []) if (task.checkinCount > 0) group(task.projectName).completedTasks.push(task);
      for (const record of stats.progressRecords || []) group(record.projectName).progressRecords.push(record);
      groups = [...byName.values()];
      const completedCount = groups.flatMap(group => group.completedTasks).reduce((sum, task) => sum + task.checkinCount, 0);
      const totalSeconds = groups.reduce((sum, group) => sum + group.seconds, 0);
      // Preserve the original totals and missing-detail explanations when an
      // older package does not contain enough evidence for a complete grouping.
      if (Number.isFinite(stats.checkinCount) && completedCount !== stats.checkinCount
        || Number.isFinite(stats.totalSeconds) && Math.abs(totalSeconds - stats.totalSeconds) > groups.length) return null;
    }
    if (!legacy) {
      // A report spanning the category-to-project migration contains two
      // historical identities for the SAME preserved budget ID. Join only that
      // explicit lineage contained in this report; names and today's task or
      // project assignments are never evidence for joining frozen records.
      const owners = new Map();
      for (const item of groups) {
        if (!item.key?.startsWith("project:")) continue;
        for (const budget of item.budgets || []) {
          if (budget.kind !== "category" || typeof budget.id !== "string") continue;
          if (!owners.has(budget.id)) owners.set(budget.id, new Set());
          owners.get(budget.id).add(item.key);
        }
      }
      const joined = new Map();
      for (const item of groups) {
        const candidates = item.key?.startsWith("category:") ? owners.get(item.key.slice(9)) : null;
        const key = candidates?.size === 1 ? [...candidates][0] : item.key;
        if (!joined.has(key)) {
          const original = groups.find(row => row.key === key) || item;
          joined.set(key, { ...original, seconds: 0, budgets: [], completedTasks: [], progressRecords: [] });
        }
        const target = joined.get(key);
        target.seconds += Math.max(0, item.seconds || 0);
        for (const budget of item.budgets || []) {
          const existing = target.budgets.find(row => row.kind === budget.kind && row.id === budget.id);
          if (existing) for (const field of ["actualSeconds", "goalSeconds", "metDays", "days"]) existing[field] += budget[field] || 0;
          else target.budgets.push({ ...budget });
        }
        for (const completed of item.completedTasks || []) {
          const existing = target.completedTasks.find(row => row.id === completed.id);
          if (existing) existing.checkinCount += completed.checkinCount || 0;
          else target.completedTasks.push({ ...completed });
        }
        target.progressRecords.push(...(item.progressRecords || []));
      }
      groups = [...joined.values()];
    }
    groups = [...groups].sort((a, b) => Number(b.budgets?.length > 0) - Number(a.budgets?.length > 0)
      || Number(a.key === "unassigned") - Number(b.key === "unassigned") || (b.seconds || 0) - (a.seconds || 0));
    const timezone = stats.timezone || accountTimezone();
    const renderProgress = records => records.map(record => {
      const text = String(record.text || ""), characters = Array.from(text);
      const body = characters.length > 160
        ? `<details class="review-progress-detail" data-review-inline><summary>${escape(characters.slice(0, 160).join(""))}… <span>${t("查看全文")}</span></summary><p class="review-progress-text">${escape(text)}</p></details>`
        : `<p class="review-progress-text">${escape(text)}</p>`;
      return `<li><div><strong>${escape(record.title || t("历史任务"))}</strong><p class="micro">${dateOf(record.at, false, timezone)} · ${record.kind === "notes" ? t("备注更新") : t("进展记录")}${record.checkinCount > 0 ? "" : t(" · 有推进")}</p>${body}</div></li>`;
    }).join("");
    const renderCompleted = tasks => tasks.map(task => `<li><span>${escape(task.title || t("历史任务"))}</span><strong>${t("{0} 次", Math.floor(task.checkinCount))}</strong></li>`).join("");
    const sections = groups.map(group => {
      const budgets = group.budgets || [], completed = group.completedTasks || [], records = group.progressRecords || [];
      const groupName = group.key === "unassigned" && group.name === "未分配项目" ? t("未分配项目")
        : group.key === "unassigned" && group.name === "其他历史记录" ? t("其他历史记录") : group.name;
      const seconds = Math.max(0, group.seconds || 0);
      const single = budgets.length === 1 && budgets[0].actualSeconds === seconds;
      const time = single ? "" : seconds > 0 ? `<p class="review-project-total">${t("已投入 {0}", durationText(seconds))}</p>` : "";
      const targets = budgets.map(target => {
        const actual = Math.max(0, target.actualSeconds || 0), goal = target.goalSeconds;
        if (!(goal > 0)) return "";
        const reached = target.metDays === target.days;
        const percent = Math.floor(actual / goal * 100);
        const status = `${stats.kind === "week" ? t("达标 {0} / {1} 天", target.metDays, target.days) : reached ? t("已达标") : actual > 0 ? t("已投入") : t("尚无计时")} · ${percent}%`;
        const label = budgets.length === 1 && target.kind === "category" ? t("时间预算") : target.title;
        const amounts = `${goal % 60 ? quotaDuration(actual) : durationText(actual)} / ${quotaDuration(goal)}`;
        return `<li class="review-quota-row${reached ? " reached" : ""}"><div><h4>${escape(label)}</h4><span>${status}</span></div><strong>${amounts}</strong><progress max="${goal}" value="${Math.min(actual, goal)}" aria-label="${t("{0}，{1}：{2}", escape(groupName), escape(label), amounts)}"></progress></li>`;
      }).join("");
      const completeMore = completed.length > 5 ? `<details class="review-disclosure" data-review-inline data-review-expand="${escape(group.key)}:completed"><summary>${t("其余 {0} 项", completed.length - 5)}</summary><ul class="review-fact-list">${renderCompleted(completed.slice(5))}</ul></details>` : "";
      const progressMore = records.length > 3 ? `<details class="review-disclosure" data-review-inline data-review-expand="${escape(group.key)}:progress"><summary>${t("其余 {0} 条进展", records.length - 3)}</summary><ul class="review-fact-list">${renderProgress(records.slice(3))}</ul></details>` : "";
      return `<section class="review-project"><h3>${escape(groupName)}</h3>${time}${targets ? `<ul class="review-quota-list">${targets}</ul>` : ""}${completed.length ? `<h4 class="review-project-label">${t("已完成")}</h4><ul class="review-fact-list">${renderCompleted(completed.slice(0, 5))}</ul>${completeMore}` : ""}${records.length ? `<h4 class="review-project-label">${t("具体推进")}</h4><ul class="review-fact-list">${renderProgress(records.slice(0, 3))}</ul>${progressMore}` : ""}</section>`;
    }).join("");
    const limit = stats.omittedProgressRecordCount > 0 ? `<p class="micro">${t("显示本期最近 {0} 条进展。", (stats.progressRecords || []).length)}</p>` : "";
    return `${legacy ? renderReviewQuotas(stats) : ""}<section class="review-facts review-projects"><div class="section-title"><h2>${t("这些时间，留给了什么")}</h2></div>${sections || `<p class="micro">${t("这段时间还没有投入或完成记录。")}</p>`}${limit}</section>${renderReviewTimeline(stats)}`;
  }
  function renderAnalytics() {
    const result = $("analytics-result");
    if (!analytics) { result.replaceChildren(); result._analyticsMarkup = null; return; }
    const count = Number.isFinite(analytics.checkinCount) && analytics.checkinCount >= 0 ? Math.floor(analytics.checkinCount) : 0;
    const total = Number.isFinite(analytics.totalSeconds) && analytics.totalSeconds > 0 ? analytics.totalSeconds : 0;
    const completed = (Array.isArray(analytics.tasks) ? analytics.tasks : [])
      .filter((task) => Number.isFinite(task?.checkinCount) && task.checkinCount > 0);
    const fixed = selectedReviewBundle()?.analytics === analytics;
    const progress = fixed || Array.isArray(analytics.progressRecords) ? new Map() : reviewProgress(analytics, completed);
    completed.sort((a, b) => (progress.get(b.id)?.at ?? 0) - (progress.get(a.id)?.at ?? 0) || b.checkinCount - a.checkinCount);
    const renderCompleted = (rows) => `<ul class="review-fact-list">${rows.map((task) => {
      const record = progress.get(task.id);
      return `<li><div><span>${escape(task.title || t("历史任务"))}</span>${record ? `<p class="review-progress-note">${record.label} · ${escape(record.text)}</p>` : ""}</div><strong>${t("{0} 次", Math.floor(task.checkinCount))}</strong></li>`;
    }).join("")}</ul>`;
    const featured = completed.slice(0, 5);
    const rest = completed.slice(5);
    const completionList = featured.length ? renderCompleted(featured)
      + (rest.length ? `<details class="review-disclosure review-more-completed" data-review-inline><summary>${t("其余 {0} 项", rest.length)}</summary>${renderCompleted(rest)}</details>` : "")
      : `<p class="micro">${count ? t("这份记录没有保存任务明细。") : t("这段时间还没有完成记录。")}</p>`;
    const categories = (Array.isArray(analytics.categories) ? analytics.categories : [])
      .filter((category) => Number.isFinite(category?.seconds) && category.seconds > 0)
      .sort((a, b) => b.seconds - a.seconds);
    const timeList = categories.length ? `<ul class="review-fact-list">${categories.map((category) => `<li><span>${escape(category.name || t("未分配项目"))}</span><strong>${durationText(category.seconds)}</strong></li>`).join("")}</ul>`
      : `<p class="micro">${total ? t("这份记录没有保存分类明细。") : t("这段时间还没有计时记录。")}</p>`;
    const markup = renderReviewProjects(analytics) ?? `${renderReviewQuotas(analytics)}${renderReviewTimeline(analytics)}<section class="review-facts" aria-labelledby="review-completed-heading"><div class="section-title"><h2 id="review-completed-heading">${t("已完成")}</h2><span>${t("{0} 次", count)}</span></div>${completionList}</section>${renderReviewProgress(analytics)}<section class="review-facts" aria-labelledby="review-time-heading"><div class="section-title"><h2 id="review-time-heading">${t("投入时间")}</h2><span>${durationText(total)}</span></div>${timeList}</section>`;
    if (result._analyticsMarkup === markup) return;
    const expanded = [".review-more-completed", ".review-more-progress", ".review-timeline"].filter(selector => result.querySelector?.(selector)?.open);
    const expandedGroups = [...(result.querySelectorAll?.("[data-review-expand][open]") || [])].map(node => node.dataset.reviewExpand);
    result.innerHTML = markup;
    result._analyticsMarkup = markup;
    for (const selector of expanded) {
      const disclosure = result.querySelector(selector);
      if (disclosure) disclosure.open = true;
    }
    for (const node of result.querySelectorAll?.("[data-review-expand]") || []) if (expandedGroups.includes(node.dataset.reviewExpand)) node.open = true;
  }
  function reviewHasTimeCorrections(bundle) {
    const period = bundle?.analytics;
    if (!Number.isFinite(bundle?.asOf) || !Number.isFinite(period?.start) || !Number.isFinite(period?.end)) return false;
    return (state.sessionChanges || []).some(change => change.at > bundle.asOf && [change.before, change.after].some(record => record && Number.isFinite(record.start) && Number.isFinite(record.end ?? change.at) && record.start < period.end && (record.end ?? change.at) > period.start));
  }
  function reviewInlineText(value, presentationVersion) {
    const text = String(value || "");
    if (![1, 2].includes(presentationVersion)) return escape(text);
    const matches = [...text.matchAll(/\*\*([^*\r\n]+)\*\*/g)];
    if (matches.length !== 1 || (text.match(/\*\*/g) || []).length !== 2) return escape(text);
    const match = matches[0], phrase = match[1];
    if (!phrase.trim() || [...phrase].length > 20 || text.trim() === match[0]) return escape(text);
    return `${escape(text.slice(0, match.index))}<strong>${escape(phrase)}</strong>${escape(text.slice(match.index + match[0].length))}`;
  }
  function renderReview() {
    if (!state) return;
    if (!reviewDate) reviewDate = localDate();
    if (!$("review-date").value && document.activeElement !== $("review-date")) $("review-date").value = reviewDate;
    $("review-date").max = localDate();
    $("review-previous-period").textContent = reviewKind === "week" ? t("‹ 上一周") : t("‹ 上一天");
    $("review-next-period").textContent = reviewKind === "week" ? t("下一周 ›") : t("下一天 ›");
    $("review-next-period").disabled = reviewPeriod(reviewKind, reviewDate).start >= reviewPeriod(reviewKind, localDate()).start;
    $("records-period-label").textContent = reviewKind === "week" ? t("当周记录") : t("当天记录");
    const bundle = selectedReviewBundle();
    const period = Number.isFinite(analytics?.start) && Number.isFinite(analytics?.end) ? analytics : reviewPeriod(reviewKind, bundle?.date || reviewDate);
    const timezone = period.timezone || accountTimezone();
    const start = localDate(period.start, timezone);
    const end = localDate(period.end - 1, timezone);
    const fixed = !globalThis.ThisMomentLocal && !!analytics && bundle?.analytics === analytics;
    const currentWeek = reviewKind === "week" && localDate() >= start && localDate() <= end;
    $("review-period").textContent = reviewKind === "day" ? localizedDate(start) : t("{0}{1} 至 {2}", currentWeek ? t("本周 · ") : "", localizedDate(start), localizedDate(end));
    $("review-period").hidden = reviewKind === "day";
    const cutoff = fixed ? bundle.asOf ?? analytics.asOf : analytics?.asOf ?? analyticsFetchedAt;
    const moment = Number.isFinite(cutoff) ? `${dateOf(cutoff, true, timezone)} ${timeOf(cutoff, timezone)}` : "";
    $("review-status").textContent = analytics && moment
      ? t("{0} · 截至 {1}", fixed ? t("保存时统计") : t("按当前记录汇总"), moment)
      : "";
    $("review-state-note").hidden = !reviewReadError;
    $("review-state-note").textContent = reviewReadError;
    $("review-coverage-note").hidden = bundle?.analytics?.timeRecordCoverage?.complete !== false;
    $("review-coverage-note").textContent = t("本期统计只包含能确认的计时记录。");

  }
  function notificationPermission() { return "Notification" in window ? Notification.permission : "unsupported"; }
  function isIOS() { return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); }
  function isStandalone() { return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true; }
  function canSubscribe() {
    return !!(serviceWorker && state?.push?.publicKey && "PushManager" in window && "Notification" in window && (!isIOS() || isStandalone()) && Notification.permission !== "denied");
  }
  async function maybeOfferReminderNotifications() {
    if (globalThis.ThisMomentLocal) return;
    const scope = pendingReminderPushScope;
    const eligible = () => scope !== null && scope === pendingReminderPushScope && authenticationReady && scope === storageScope()
      && !!state?.push?.publicKey;
    if (!eligible()) return;
    const key = scope ? `${PUSH_SETUP_HINT_KEY}:${scope}` : PUSH_SETUP_HINT_KEY;
    const seen = () => {
      if (seenPushSetupHints.has(key)) return true;
      try { return localStorage.getItem(key) === "1"; } catch { return false; }
    };
    if (seen()) { pendingReminderPushScope = null; return; }
    const canPresent = () => document.visibilityState === "visible" && !document.querySelector("dialog[open]");
    if (!canPresent()) return;
    const installFirst = isIOS() && !isStandalone();
    // Permission alone is not enough: this subscription must belong to
    // the signed-in account. Refresh only when its status is unclear.
    if (!installFirst && notificationPermission() === "granted" && !ownSubscription) await refreshOwnSubscription();
    if (!eligible() || !canPresent()) return;
    pendingReminderPushScope = null;
    if (seen()) return;
    const enabled = !installFirst && ownSubscription && notificationPermission() === "granted";
    seenPushSetupHints.add(key);
    try { localStorage.setItem(key, "1"); } catch { /* Once per page when storage is unavailable. */ }
    if (enabled) return;
    const canEnable = !installFirst && canSubscribe();
    $("reminder-push-install").hidden = !installFirst;
    $("reminder-push-enable").hidden = !canEnable;
    $("reminder-push-copy").textContent = installFirst || canEnable
      ? t("想在锁屏时收到这条提醒？开启通知就可以。")
      : notificationPermission() === "denied"
        ? t("通知已被系统关闭。可在系统设置里允许「此刻」发送通知。")
        : t("这台设备暂时无法开启通知。稍后可到此刻的「设置 → 通知」查看。");
    $("reminder-push-dialog").showModal();
  }
  function renderPush() {
    if (globalThis.ThisMomentLocal) return;
    if (!state) return;
    const permission = notificationPermission();
    const installed = !isIOS() || isStandalone();
    $("install-guide").hidden = !isIOS() || isStandalone();
    $("push-badge").textContent = ownSubscription && permission === "granted" ? t("已开启") : permission === "denied" ? t("系统已关闭") : t("未开启");
    $("enable-push").textContent = t("开启通知");
    $("enable-push").hidden = !!ownSubscription && permission === "granted";
    $("push-explanation").textContent = !state.push?.publicKey
      ? t("通知暂不可用，计时可正常使用。")
      : !installed
        ? t("浏览器标签页中暂时不能开启 iPhone 推送，请从主屏幕打开。")
        : permission === "denied"
          ? t("此设备已拒绝通知。请在系统设置中找到“此刻”并允许通知，再返回此页面。")
          : !("PushManager" in window && "Notification" in window)
            ? t("当前浏览器不支持通知，请换用支持通知的浏览器或更新系统。")
            : ownSubscription
              ? t("此设备已开启通知。")
              : t("轻点下面的按钮，并在系统弹窗中允许通知。");
  }
  function render() {
    if (!state) return;
    renderedDay = localDate();
    renderToday();
    renderTasks();
    renderProjects();
    renderCompletionHistory();
    renderTimer();
    if ($("records-details").open) renderRecords();
    renderPush();
    renderPreferences();
    renderSettings();
    renderReview();
    renderConnection();
    if ($("task-editor").open && editingTaskId) renderTaskActivity();
    if ($("session-editor").open) renderSessionAudit();
    renderControls();
  }
  function showPanel(panel, { fromHistory = false } = {}) {
    if (!fromHistory) closeAllSecondaryPages();
    if (panel === "records") panel = "review";
    if (!["today", "library", "review", "settings"].includes(panel)) panel = "today";
    activePanel = panel;
    if (typeof morningReviewReading !== "undefined" && morningReviewReading && panel !== "review") {
      morningReviewReading = false; queueMicrotask(maybePromptOverdue);
    }
    document.querySelectorAll(".panel").forEach((element) => { element.hidden = element.id !== `panel-${panel}`; });
    document.querySelectorAll("[data-panel]").forEach((button) => {
      button.classList.toggle("active", button.dataset.panel === panel);
      if (button.dataset.panel === panel) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    if (!fromHistory) writeNavigationHistory();
    if (panel === "review" && $("records-details").open) renderRecords();
    if (panel === "review" && state) loadAnalytics();
    if (panel === "settings") refreshOwnSubscription();
    window.scrollTo({ top: 0, behavior: "instant" });
    const heading = $(`panel-${panel}`).querySelector("h1");
    if (heading) { heading.setAttribute("tabindex", "-1"); heading.focus({ preventScroll: true }); }
    updateNavigationTitle();
  }
  async function stopTimer() {
    if (!state?.activeSessionId) return;
    if (await mutate("/api/stop", { expectedRevision: state.revision }, t("这段用时已记录。"))) {
      closeAllSecondaryPages();
      if (activePanel !== "today") showPanel("today");
      $("today-tasks-heading").focus({ preventScroll: true });
    }
  }
  async function startTask(id) {
    if (!taskIsToday(taskFor(id))) {
      renderToday(); renderControls();
      feedback(t("这里只能开始安排在今天的任务。可先在任务库调整日期。"), true);
      return;
    }
    if (completionPending(taskFor(id)) || hasCheckin(id)) { feedback(t("这项任务已打卡或正在确认中，选另一件事吧。")); return; }
    if (activeSession()) {
      closeAllSecondaryPages();
      if (activePanel !== "today") showPanel("today");
      feedback(t("还有一段计时未结束，请先结束这一段。"));
      $("stop-timer").focus({ preventScroll: true });
      $("stop-timer").scrollIntoView({ behavior: "instant", block: "center" });
      return;
    }
    if (await mutate("/api/start", { taskId: id, expectedRevision: state.revision }, t("开始啦，专心做这一件。"))) {
      closeAllSecondaryPages();
      if (activePanel !== "today") showPanel("today");
      $("current-task").focus({ preventScroll: true });
      $("current-task").scrollIntoView({ behavior: "instant", block: "center" });
    }
  }
  function urlBase64ToBytes(value) {
    const base64 = (value + "=".repeat((4 - value.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  }
  async function refreshOwnSubscription() {
    if (globalThis.ThisMomentLocal) return;
    if (!serviceWorker || !state) return;
    let confirmed = null;
    try {
      const subscription = await serviceWorker.pushManager.getSubscription();
      if (subscription && (await api("/api/push/status", { endpoint: subscription.endpoint })).subscribed) {
        confirmed = subscription;
      }
    } catch { /* A failed lookup must not show notifications as enabled. */ }
    if (!state) return;
    ownSubscription = confirmed;
    renderPush();
    renderControls();
  }
  function setupServiceWorker() {
    if (globalThis.ThisMomentLocal) return globalThis.ThisMomentLocal.prepareOffline();
    if (!("serviceWorker" in navigator)) { renderPush(); return; }
    if (serviceWorkerSetup) return serviceWorkerSetup;
    serviceWorkerSetup = (async () => {
      try {
        await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
        serviceWorker = await navigator.serviceWorker.ready;
        await refreshOwnSubscription();
      } catch {
        serviceWorkerSetup = null;
        if (state) feedback(t("此浏览器暂时无法准备通知服务。计时仍可使用，锁屏提醒尚未开启。"), true);
      }
    })();
    return serviceWorkerSetup;
  }
  async function enablePush() {
    if (!canSubscribe() || busy || pendingMutation) return;
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") { renderPush(); renderControls(); return; }
      ownSubscription = await serviceWorker.pushManager.getSubscription() || await serviceWorker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(state.push.publicKey) });
      const saved = await mutate("/api/push/subscribe", { ...ownSubscription.toJSON() }, t("通知已开启，将按你的设置提醒。"));
      await refreshOwnSubscription();
      if (!saved) feedback(t("通知设置尚未确认，请点“重试确认”完成开启。"), true);
    } catch (error) {
      feedback(error.name === "NotAllowedError" ? t("系统没有允许通知。请检查此应用的通知权限。") : t("提醒尚未开启：{0}", error.message), true);
    } finally { renderPush(); renderControls(); }
  }
  async function exportData() {
    try {
      const data = await api("/api/export");
      const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = globalThis.ThisMomentLocal
        ? t("此刻-本机备份-{0}.json", localDate()) : t("此刻-时间记录-{0}.json", localDate());
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return true; // The browser received the request. It may still cancel the save.
    } catch (error) {
      feedback(t("导出尚未完成：{0}", error.message), true);
      return false;
    }
  }

  ensureConnectionUI();
  for (const id of ["task-edit-form", "session-form", "settings-form", "review-settings-form"]) {
    $(id).addEventListener("invalid", event => {
      for (let section = event.target.closest("details"); section; section = section.parentElement?.closest("details")) section.open = true;
    }, true);
  }
  const deviceZone = calendar.canonicalTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";
  let selectedLoginLanguage = null;
  function renderPreferences() {
    const language = globalThis.ThisMomentI18n.getLanguage();
    $("login-language").value = $("interface-language").value = language;
    try { localStorage.setItem("this-moment:interface-language", language); } catch { /* Settings also live on the server. */ }
    const timezone = $("interface-timezone");
    if (!timezone.options.length) {
      const zones = new Set([deviceZone, "UTC", calendar.DEFAULT_TIMEZONE, ...(Intl.supportedValuesOf?.("timeZone") || [
        "America/Los_Angeles", "America/New_York", "Europe/London", "Europe/Paris", "Asia/Tokyo", "Australia/Sydney",
      ])]);
      for (const zone of [...zones].sort()) timezone.add(new Option(zone.replaceAll("_", " "), zone));
    }
    const selected = accountTimezone();
    timezone.value = selected;
    // Older browsers and Workers may spell the same IANA timezone differently.
    if (!timezone.value) timezone.add(new Option(selected.replaceAll("_", " "), selected, false, true));
  }
  async function initializePreferences() {
    if (!state || pendingMutation) return;
    const preferences = {};
    if (!state.settings?.timezone) preferences.timezone = deviceZone;
    if (!state.settings?.language || selectedLoginLanguage && selectedLoginLanguage !== state.settings.language) {
      preferences.language = selectedLoginLanguage || globalThis.ThisMomentI18n.getLanguage();
    }
    selectedLoginLanguage = null;
    if (Object.keys(preferences).length) await mutate("/api/settings", { ...preferences, expectedRevision: state.revision });
  }
  $("login-language").addEventListener("change", event => {
    selectedLoginLanguage = event.target.value;
    $("login-error").textContent = "";
    globalThis.ThisMomentI18n.setLanguage(selectedLoginLanguage);
  });
  for (const key of ["language", "timezone"]) {
    $("interface-" + key).addEventListener("change", async event => {
      const saved = await mutate("/api/settings", { [key]: event.target.value });
      if (state) {
        renderPreferences();
        if (saved) feedback(t("设置已保存。"));
      }
    });
  }
  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    $("login-error").textContent = "";
    try {
      await api("/api/login", { accessCode: $("access-code").value });
      $("access-code").value = "";
      $("login-view").hidden = true;
      authenticationReady = true;
      if (await loadState({ afterSignIn: true })) {
        await initializePreferences();
        refreshOwnSubscription();
      }
    } catch (error) {
      if (needsAccessSetup(error)) return showAccessSetup();
      $("login-error").textContent = error.status === 401 ? t("访问码不正确，请重新输入。")
        : error.status === 429 ? t("尝试过于频繁，请 10 分钟后重试。") : t("暂时无法登录，请检查网络后重试。");
    } finally { button.disabled = false; }
  });
  function leaveWorkspace() {
    clearPrivateCache();
    location.replace("/");
  }
  window.addEventListener("storage", event => {
    if (event.key === "this-moment:signed-out" && state) leaveWorkspace();
  });
  $("sign-out").addEventListener("click", async () => {
    if (!state || busy || pendingMutation) return;
    busy = true;
    renderControls();
    try {
      const worker = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
      const subscription = await worker?.pushManager?.getSubscription().catch(() => null);
      if (subscription) {
        await api("/api/push/disable", { endpoint: subscription.endpoint }).catch(() => {});
        await subscription.unsubscribe().catch(() => {});
      }
      for (const notification of await worker?.getNotifications?.().catch(() => []) || []) notification.close();
      await api("/api/logout", {});
      try { localStorage.setItem("this-moment:signed-out", String(Date.now())); } catch { /* Other tabs recheck on focus. */ }
      leaveWorkspace();
    } catch (error) {
      if (error.status === 401) return leaveWorkspace();
      feedback(t("退出未确认，请检查网络后重试。"), true);
      busy = false;
      renderControls();
    }
  });
  function onTaskAction(event) {
    const start = event.target.closest("[data-start-task]");
    const edit = event.target.closest("[data-edit-task]");
    const complete = event.target.closest("[data-complete-task]");
    const confirm = event.target.closest("[data-confirm-completion]");
    if (start) startTask(start.dataset.startTask);
    if (edit) openTaskEditor(edit.dataset.editTask);
    const note = event.target.closest("[data-edit-notes]");
    if (note) { openTaskEditor(note.dataset.editNotes); $("edit-notes-fold").open = true; $("edit-notes").focus(); $("task-comments-fold").open = true; }
    const plan = event.target.closest("[data-plan-task]");
    if (plan) { if (plan.dataset.planDate === "choose") openReschedule([plan.dataset.planTask]); else rescheduleTasks([plan.dataset.planTask], dateAfter(plan.dataset.planDate === "tomorrow" ? 1 : 0)); }
    if (complete) completeTask(complete.dataset.completeTask);
    if (confirm) completeTask(confirm.dataset.confirmCompletion, true);
    const restore = event.target.closest("[data-restore-task]");
    if (restore) mutate("/api/tasks/restore", { taskId: restore.dataset.restoreTask, expectedRevision: state.revision }, t("任务已恢复。"));
    if (event.target.closest("[data-stop-task]")) stopTimer();
  }
  $("today-task-list").addEventListener("click", onTaskAction);
  $("today-plan-view").addEventListener("click", onTaskAction);
  document.querySelectorAll("[data-today-view]").forEach(button => button.addEventListener("click", () => {
    todayView = button.dataset.todayView;
    if (todayView === "plan") todayProjectId = null;
    renderToday(); renderControls();
  }));
  registerDayPlanEditor();
  $("completion-recovery-list").addEventListener("click", onTaskAction);
  $("task-list").addEventListener("click", onTaskAction);
  document.querySelectorAll("[data-open-projects]").forEach((button) => button.addEventListener("click", () => { showPanel("library"); showLibraryView("projects"); }));
  document.querySelectorAll("[data-library-view]").forEach((button) => button.addEventListener("click", () => showLibraryView(button.dataset.libraryView)));
  for (const id of ["edit-schedule", "edit-frequency", "edit-basis", "edit-interval", "edit-end-date", "edit-month-pattern", "edit-ordinal", "edit-month-weekday"]) $(id).addEventListener("change", () => { taskScheduleDirty = true; updateScheduleFields("edit"); updateNewTaskContext(); });
  document.querySelectorAll("[data-weekday]").forEach(input => input.addEventListener("change", () => { $("edit-weekdays").dataset.dirty = "true"; taskScheduleDirty = true; updateScheduleFields("edit"); updateNewTaskContext(); }));
  $("edit-date").addEventListener("change", () => {
    if (!editingTaskId && $("edit-weekdays").dataset.dirty !== "true" && $("edit-date").value) {
      const weekday = weekdayOf($("edit-date").value) || 7;
      document.querySelectorAll("[data-weekday]").forEach(input => { input.checked = Number(input.value) === weekday; });
    }
  });
  $("new-task").addEventListener("click", () => openTaskEditor(null, { projectId: taskProjectFilter }));
  function setEditorDate(field, value) {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function chooseDateField(id, { returnFocus = document.activeElement, title = t("选择日期"), allowClear = false } = {}) {
    const field = $(id);
    openDatePicker({ value: field.value, min: field.min, max: field.max, returnFocus, title, allowClear,
      onSelect: value => setEditorDate(field, value) });
  }
  $("edit-date-today").addEventListener("click", () => setEditorDate($("edit-date"), dateAfter(0)));
  $("edit-date-tomorrow").addEventListener("click", () => setEditorDate($("edit-date"), dateAfter(1)));
  $("edit-new-date").addEventListener("click", () => {
    chooseDateField("edit-date", { returnFocus: $("edit-new-date"), title: t("安排在哪天"), allowClear: $("edit-schedule").value === "date" });
  });
  for (const id of ["edit-date", "edit-project", "edit-schedule"]) $(id).addEventListener("change", updateNewTaskContext);
  document.querySelectorAll("[data-new-repeat]").forEach(button => button.addEventListener("click", () => {
    const preset = button.dataset.newRepeat;
    if (preset === "other") {
      $("edit-repeat-extra").hidden = !$("edit-repeat-extra").hidden;
      updateNewTaskContext(); return;
    }
    $("edit-repeat-select-field").hidden = true;
    $("edit-repeat-extra").hidden = !["yearly", "custom"].includes(preset);
    $("edit-schedule").value = preset;
    taskScheduleDirty = true;
    updateScheduleFields("edit"); updateNewTaskContext();
  }));
  $("edit-project").addEventListener("change", () => {
    const selected = $("edit-project").value;
    if (selected === "__new_project__") {
      $("edit-project").value = selectedTaskProjectId;
      openProjectEditor(null, { fromTask: true });
    } else selectedTaskProjectId = selected;
    updateNewTaskContext();
  });
  $("today-create-project").addEventListener("click", () => openTaskEditor(null, { today: true }));
  $("today-all-projects").addEventListener("click", () => showTodayProject(null));
  $("category-progress").addEventListener("click", event => {
    const edit = event.target.closest("[data-edit-project]");
    if (edit) { openProjectEditor(edit.dataset.editProject); return; }
    const button = event.target.closest("[data-today-project]");
    if (button) showTodayProject(button.dataset.todayProject);
  });
  $("project-quota").addEventListener("input", updateBudgetOptions);
  document.querySelectorAll("[data-budget-minutes]").forEach(button => button.addEventListener("click", () => {
    if (button.dataset.budgetMinutes === "custom") $("project-quota").focus();
    else $("project-quota").value = button.dataset.budgetMinutes;
    updateBudgetOptions();
  }));
  $("close-project-editor").addEventListener("click", () => $("project-editor").close());
  $("project-editor").addEventListener("close", () => {
    const editor = $("project-editor"), projectId = editor._budgetReturnProjectId;
    if (editor.open || !projectId) return;
    delete editor._budgetReturnProjectId;
    if ($("panel-today").hidden) return;
    const trigger = [...$("category-progress").querySelectorAll("[data-edit-project]")]
      .find(button => button.dataset.editProject === projectId);
    trigger?.focus({ preventScroll: true });
  });
  $("project-list").addEventListener("click", event => {
    const tasks = event.target.closest("[data-project-tasks]");
    if (tasks) {
      taskProjectFilter = tasks.dataset.projectTasks;
      taskFilter = "all"; taskDateFilter = "all"; taskFilterDate = ""; taskLimit = 50;
      $("task-search").value = "";
      showLibraryView("tasks"); renderTasks(); renderControls();
      $("task-project-name").focus({ preventScroll: false });
      return;
    }
    const button = event.target.closest("[data-edit-project]");
    if (button) openProjectEditor(button.dataset.editProject);
  });
  $("archived-project-list").addEventListener("click", async event => { const button = event.target.closest("[data-restore-project]"); if (button) await mutate("/api/projects/update", { projectId: button.dataset.restoreProject, archived: false, expectedRevision: state.revision }, t("项目已恢复。")); });
  $("project-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (editingProjectId && JSON.stringify((state.projects || []).find(project => project.id === editingProjectId)) !== editingProjectBaseline) {
      $("project-error").textContent = t("项目已在别处更新，请重新打开后核对；当前草稿仍保留。");
      return;
    }
    const quotaMinutes = $("project-quota").value.trim() ? Number($("project-quota").value) : 0;
    if (!Number.isFinite(quotaMinutes) || quotaMinutes !== 0 && (quotaMinutes < 0.25 || quotaMinutes > 1440)
      || Math.abs(quotaMinutes * 60 - Math.round(quotaMinutes * 60)) > 1e-8) {
      $("project-error").textContent = t("请填写有效的每日时间预算。");
      return;
    }
    const body = { name: $("project-name").value.trim(), quotaMinutes, expectedRevision: state.revision };
    if (editingProjectId) body.projectId = editingProjectId;
    const previousIds = new Set((state.projects || []).map(project => project.id));
    const fromTask = !!projectTaskDraft;
    const operation = mutate(body.projectId ? "/api/projects/update" : "/api/projects", body, t("项目已保存。"));
    if (fromTask && pendingMutation?.path === "/api/projects") projectTaskDraft.requestId = pendingMutation.body.requestId;
    if (await operation) {
      $("project-editor").close();
      if (fromTask) reconcileTaskProjectDraft();
      else if (!body.projectId) {
        const added = (state.projects || []).filter(project => !previousIds.has(project.id) && project.name === body.name && !project.archived);
        if (added.length === 1) showTodayProject(added[0].id);
        else { showPanel("library"); showLibraryView("projects"); }
      }
    }
    else $("project-error").textContent = pendingMutation ? t("保存结果待确认，请先确认页面顶部的上次操作。") : t("项目尚未保存，请检查填写内容和页面提示。");
  });
  $("archive-project").addEventListener("click", async () => { const project = (state.projects || []).find(item => item.id === editingProjectId); if (project && await mutate("/api/projects/update", { projectId: project.id, archived: !project.archived, expectedRevision: state.revision }, project.archived ? t("项目已恢复。") : t("项目已归档，历史记录保留。"))) $("project-editor").close(); });
  $("history-search").addEventListener("input", () => { historyLimit = 50; renderCompletionHistory(); renderControls(); });
  $("show-more-history").addEventListener("click", () => { historyLimit += 50; renderCompletionHistory(); renderControls(); });
  $("completion-history").addEventListener("click", async event => { const button = event.target.closest("[data-reopen-task]"); if (button) await mutate("/api/tasks/reopen", { taskId: button.dataset.reopenTask, checkinId: button.dataset.checkinId, expectedRevision: state.revision }, t("已撤销这次完成，原有计时保留。")); });
  $("edit-notes").addEventListener("input", () => { $("edit-notes-summary").textContent = $("edit-notes").value ? t("已填写") : ""; });
  $("close-celebration").addEventListener("click", dismissCelebration);
  document.addEventListener("click", dismissCelebrationOutside, { capture: true });
  $("celebration-undo").addEventListener("click", undoCelebration);
  $("celebration-edit-time")?.addEventListener("click", correctEffortReceipt);
  $("celebration-add-progress")?.addEventListener("click", noteEffortProgress);
  $("celebration").addEventListener("focusin", () => clearTimeout(celebrationTimeout));
  $("celebration").addEventListener("focusout", () => queueMicrotask(scheduleCelebrationDismissal));
  $("celebration").addEventListener("pointerenter", event => { if (event.pointerType !== "touch") { celebrationInteracting = true; clearTimeout(celebrationTimeout); } });
  $("celebration").addEventListener("pointerdown", () => { celebrationInteracting = true; clearTimeout(celebrationTimeout); });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) $("celebration").addEventListener(type, event => { celebrationInteracting = type === "pointerup" && event.pointerType === "mouse"; scheduleCelebrationDismissal(); });
  $("close-review-action").addEventListener("click", () => $("review-action-dialog").close());
  $("add-time-record").addEventListener("click", () => openSessionEditor());
  $("task-add-time").addEventListener("click", () => openSessionEditor({ taskId: editingTaskId }));
  $("correct-active-time").addEventListener("click", () => { if (state?.activeSessionId) openSessionEditor({ sessionId: state.activeSessionId }); });
  $("record-list").addEventListener("click", event => { const button = event.target.closest("[data-edit-session]"); if (button) openSessionEditor({ sessionId: button.dataset.editSession }); });
  $("session-task").addEventListener("change", () => { if (!editingSessionId) fillSessionCategories(taskFor($("session-task").value)?.categoryId); });
  $("session-running").addEventListener("change", updateSessionEndField);
  for (const field of ["start", "end"]) for (const part of ["date", "hour"]) {
    $(`session-${field}-${part}`).addEventListener("change", () => clearOffGridSessionMinute(field));
  }
  $("session-form").addEventListener("submit", saveSession);
  $("close-session-editor").addEventListener("click", () => $("session-editor").close());
  function showAllRecords() {
    delete $("records-details").dataset.from;
    delete $("records-details").dataset.to;
    delete $("records-details").dataset.timezone;
    renderRecords();
  }
  $("records-show-all").addEventListener("click", () => {
    showAllRecords();
    $("add-time-record").focus();
  });
  function showReviewRecords() {
    const period = selectedReviewBundle()?.analytics || reviewPeriod(reviewKind, reviewDate);
    const details = $("records-details");
    details.dataset.from = String(period.start);
    details.dataset.to = String(period.end);
    if (period.timezone) details.dataset.timezone = period.timezone;
    else delete details.dataset.timezone;
    renderRecords();
  }
  $("records-details").querySelector("summary").addEventListener("click", showReviewRecords);
  $("records-details").addEventListener("toggle", () => { if ($("records-details").open) renderRecords(); });
  $("clear-task-view").addEventListener("click", () => {
    $("task-search").value = ""; taskFilter = "all"; taskDateFilter = "all"; taskFilterDate = ""; taskProjectFilter = ""; taskLimit = 50;
    renderTasks(); renderControls(); $("task-search").focus({ preventScroll: true });
  });
  $("clear-history-search").addEventListener("click", () => {
    $("history-search").value = ""; historyLimit = 50; renderCompletionHistory(); renderControls();
    $("history-search").focus({ preventScroll: true });
  });
  $("task-search").addEventListener("input", () => { taskLimit = 50; renderTasks(); renderControls(); });
  $("task-status-filter").addEventListener("change", () => {
    taskFilter = $("task-status-filter").value; taskLimit = 50;
    renderTasks(); renderControls();
  });
  $("task-date-filter").addEventListener("change", () => {
    const selected = $("task-date-filter").value;
    if (selected === "date") {
      renderTasks();
      $("task-list-note").tabIndex = -1;
      openDatePicker({ value: taskFilterDate || localDate(), returnFocus: $("task-list-note"), title: t("查看哪天的任务"),
        onSelect(value) {
                taskFilterDate = value; taskDateFilter = "date"; taskLimit = 50;
          $("task-filter-date").value = value; renderTasks(); renderControls();
        } });
      return;
    }
    taskDateFilter = selected; taskLimit = 50;
    renderTasks(); renderControls();
  });
  $("task-filter-date").addEventListener("change", () => {
    taskFilterDate = $("task-filter-date").value; taskLimit = 50; renderTasks(); renderControls();
  });
  $("show-more-tasks").addEventListener("click", () => { taskLimit += 50; renderTasks(); renderControls(); });
  $("reschedule-form").addEventListener("submit", submitReschedule);
  $("close-reschedule").addEventListener("click", () => $("reschedule-editor").close());
  document.querySelectorAll("[data-reschedule-preset]").forEach(button => button.addEventListener("click", () => { $("reschedule-date").value = dateAfter(button.dataset.reschedulePreset === "tomorrow" ? 1 : 0); }));
  $("edit-reschedule").addEventListener("click", () => openReschedule([editingTaskId]));
  $("edit-date").addEventListener("change", updateTaskReminderNote);
  $("overdue-confirm").addEventListener("click", moveOverdueToToday);
  $("morning-review-start").addEventListener("click", () => dismissMorningReview());
  $("close-morning-review").addEventListener("click", () => dismissMorningReview());
  $("morning-review-full").addEventListener("click", openMorningReview);
  $("morning-review-advice").addEventListener("click", showMorningAdjustment);
  $("review-action-dialog").addEventListener("close", restoreMorningReview);
  $("morning-review-dialog").addEventListener("cancel", event => { event.preventDefault(); dismissMorningReview(); });
  $("overdue-keep").addEventListener("click", dismissOverduePrompt);
  $("close-overdue").addEventListener("click", dismissOverduePrompt);
  $("overdue-dialog").addEventListener("cancel", event => { event.preventDefault(); dismissOverduePrompt(); });
  $("edit-due-time").addEventListener("input", updateTaskReminderNote);
  $("edit-reminder").addEventListener("change", updateTaskReminderNote);
  $("task-comment-form").addEventListener("submit", saveTaskComment);
  $("cancel-task-comment").addEventListener("click", resetCommentComposer);
  $("task-comment-list").addEventListener("click", event => {
    const edit = event.target.closest("[data-comment-edit]"), remove = event.target.closest("[data-comment-delete]"), restore = event.target.closest("[data-comment-restore]");
    if (edit) {
      const item = (state.taskComments || []).find(comment => comment.id === edit.dataset.commentEdit && comment.taskId === editingTaskId && comment.source === "local" && !comment.deletedAt);
      if (!item) return;
      editingCommentId = item.id; editingCommentOriginalText = item.text; $("task-comment-text").value = item.text; $("task-comment-label").textContent = t("编辑进展");
      $("save-task-comment").textContent = t("保存记录"); $("cancel-task-comment").hidden = false; $("task-comment-error").textContent = ""; $("task-comment-text").focus();
    }
    if (remove) changeTaskComment(remove.dataset.commentDelete, "delete");
    if (restore) changeTaskComment(restore.dataset.commentRestore, "restore");
  });
  for (const event of ["input", "change", "click"]) $("task-editor").addEventListener(event, () => rememberTaskEditorDraft());
  $("task-editor").addEventListener("close", () => { if (!$("task-editor").open) rememberTaskEditorDraft({ closed: true }); });
  window.addEventListener("pagehide", () => rememberTaskEditorDraft());
  $("discard-task-draft").addEventListener("click", discardTaskEditorDraft);
  $("close-task-editor").addEventListener("click", () => $("task-editor").close());
  $("task-editor").addEventListener("click", (event) => { if (event.target === $("task-editor")) { const rect = event.target.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.target.close(); } });
  $("task-edit-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const timeOpen = $("edit-time-details").open;
    const reportError = message => {
      $("edit-error").textContent = timeOpen ? "" : message;
      $("edit-time-error").textContent = timeOpen ? message : "";
    };
    reportError("");
    const task = editingTaskId ? taskFor(editingTaskId) : null;
    if (editingTaskId && (!task || JSON.stringify(taskEditSnapshot(task)) !== JSON.stringify(editingTaskBaseline))) {
      showTaskDraftNotice(t("未保存的内容仍保留。"));
      reportError(t("这项任务已在别处更新。请先复制要保留的内容，选择“放弃草稿”后核对最新任务。"));
      return;
    }
    const body = { expectedRevision: state.revision };
    if (task) body.taskId = task.id;
    body.title = $("edit-title").value.trim();
    body.notes = $("edit-notes").value;
    const projectId = $("edit-project").value || null;
    if (projectId !== (task?.projectId ?? null)) {
      const projectLock = taskProjectLock(task);
      if (projectLock) { reportError(projectLock); return; }
      body.projectId = projectId;
    }
    try {
      if (!task || taskScheduleDirty) Object.assign(body, taskSchedulePayload(task));
      Object.assign(body, taskTimingPayload(task));
    } catch (error) { reportError(error.message); return; }
    const returnToToday = !task && newTaskReturnsToToday && (!todayProjectId || body.plannedDate === localDate());
    const savedProjectId = $("edit-project").value, saveGeneration = taskEditorGeneration;
    if (await mutate(task ? "/api/tasks/update" : "/api/tasks", body, task ? t("任务安排已保存。") : newTaskNotice(body.plannedDate))) {
      if (taskEditorGeneration !== saveGeneration) return;
      $("task-editor").close();
      if (returnToToday) {
        if (todayProjectId && savedProjectId !== todayProjectId) todayProjectId = null;
        showPanel("today");
        renderToday(); renderControls();
        $("today-tasks-heading").focus();
      }
      else if (!task) {
        $("task-search").value = "";
        taskFilter = "all"; taskDateFilter = "all"; taskFilterDate = ""; taskLimit = 50;
        showPanel("library"); showLibraryView("tasks");
        renderTasks(); renderControls();
      }
    }
    else reportError(pendingMutation ? t("保存结果待确认。关闭此窗口后，点页面顶部“重试确认”。") : $("feedback").textContent || t("尚未保存，请检查内容或网络后重试。"));
  });
  async function finishTaskAction(path, body, message) {
    $("task-actions-error").textContent = "";
    if (await mutate(path, body, message)) {
      clearTaskEditorDraft();
      $("task-editor").close();
    } else {
      $("task-actions-error").textContent = pendingMutation ? t("结果待确认。关闭窗口后，点页面顶部“重试确认”。") : $("feedback").textContent || t("未能保存，请重试。");
    }
  }
  $("archive-task").addEventListener("click", async () => {
    const task = taskFor(editingTaskId);
    if (!task?.archived || task.source !== "manual") return;
    await finishTaskAction("/api/tasks/update", { taskId: task.id, archived: false, expectedRevision: state.revision }, t("任务已恢复。"));
  });
  $("delete-task").addEventListener("click", async () => {
    const task = taskFor(editingTaskId);
    if (task?.source === "manual") await finishTaskAction("/api/tasks/delete", { taskId: task.id, expectedRevision: state.revision }, t("任务已移到回收站，可随时恢复；历史计时保留。"));
  });
  function clearSettingsFeedback(form) {
    for (const field of form.querySelectorAll('[data-settings-invalid]')) {
      field.removeAttribute('aria-invalid'); field.removeAttribute('aria-describedby');
      delete field.dataset.settingsInvalid;
    }
    $("feedback").hidden = true;
    if (typeof clearSecondaryFeedback === "function") clearSecondaryFeedback();
  }
  function settingsError(ids, message) {
    feedback(message, true);
    const description = navigationStack.at(-1)?.feedbackText?.id || "feedback";
    for (const id of ids) {
      $(id).setAttribute('aria-invalid', 'true');
      $(id).setAttribute('aria-describedby', description);
      $(id).dataset.settingsInvalid = 'true';
    }
    $(ids[0])?.focus();
  }
  $("settings-form").addEventListener("input", () => { settingsDirty = true; clearSettingsFeedback($("settings-form")); });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const quotaDeadline = $("quota-deadline").value;
    const reminderTime = $("reminder-time").value;
    if (!quotaDeadline || !reminderTime || reminderTime >= quotaDeadline) { settingsError(["reminder-time", "quota-deadline"], t("提醒时间需要早于预算达标时间。")); return; }
    if (await mutate("/api/settings", { quotaDeadline, reminderTime }, t("每日节奏已保存：{0} 提醒，{1} 前完成预算。", reminderTime, quotaDeadline))) {
      settingsDirty = false; renderSettings(); analytics = null; if (activePanel === "review") loadAnalytics();
    }
  });
  $("review-settings-form").addEventListener("input", () => { $("review-settings-form").dataset.dirty = "true"; clearSettingsFeedback($("review-settings-form")); renderReviewSchedulePreview(); });
  $("review-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (Number.isFinite(state?.reviewSchedule?.editableAt) && state.reviewSchedule.editableAt > now()) { feedback(t("本周已修改过复盘时间，请在下次可修改时间后再调整。"), true); return; }
    const dailyReviewTime = $("daily-review-time").value, weeklyReviewTime = $("weekly-review-time").value, weekStart = Number($("week-start").value);
    const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!timePattern.test(dailyReviewTime) || !timePattern.test(weeklyReviewTime) || !Number.isInteger(weekStart) || weekStart < 1 || weekStart > 7) { settingsError(["daily-review-time", "weekly-review-time", "week-start"], t("请填写有效的复盘时间和一周起始日。")); return; }
    if (await mutate("/api/settings", { dailyReviewTime, weeklyReviewTime, weekStart }, t("复盘时间已保存，到点自动准备；已保存复盘保持不变。"))) {
      $("review-settings-form").dataset.dirty = "false"; renderSettings(); renderControls();
      if (activePanel === "review") loadAnalytics();
    }
  });
  $("review-previous-period").addEventListener("click", () => moveReviewPeriod(-1));
  $("review-next-period").addEventListener("click", () => moveReviewPeriod(1));
  document.querySelectorAll("[data-review-kind]").forEach((button) => button.addEventListener("click", () => {
    if (button.dataset.reviewKind === reviewKind) return;
    reviewKind = button.dataset.reviewKind;
    document.querySelectorAll("[data-review-kind]").forEach((item) => { item.classList.toggle("selected", item === button); item.setAttribute("aria-pressed", String(item === button)); });
    resetReviewPeriod();
    renderReview();
    loadAnalytics();
  }));
  $("review-date").addEventListener("change", () => {
    const date = $("review-date").value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    reviewDate = date;
    reviewDateExplicit = true;
    resetReviewPeriod();
    renderReview();
    loadAnalytics();
  });
  document.querySelectorAll("[data-panel]").forEach((button) => button.addEventListener("click", () => showPanel(button.dataset.panel)));
  $("stop-timer").addEventListener("click", stopTimer);
  $("active-timer-card").addEventListener("click", onTaskAction);
  $("today-add-task").addEventListener("click", () => openTaskEditor(null, { today: true, projectId: todayProjectId || "" }));
  $("today-empty-action").addEventListener("click", () => { showPanel("library"); showLibraryView("tasks"); });
  $("refresh-records").addEventListener("click", () => loadState({ manual: true }));
  $("retry-state").addEventListener("click", () => loadState({ manual: true }));
  $("retry-initial-state").addEventListener("click", () => loadState({ manual: true }));
  $("reload-page").addEventListener("click", reloadPage);
  $("reload-app").addEventListener("click", reloadPage);
  $("retry-mutation").addEventListener("click", sendPendingMutation);
  $("enable-push").addEventListener("click", enablePush);
  $("reminder-push-enable").addEventListener("click", () => {
    $("reminder-push-dialog").close();
    void enablePush();
  });
  $("reminder-push-dialog").addEventListener("click", event => {
    const dialog = $("reminder-push-dialog");
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  document.addEventListener("close", () => void maybeOfferReminderNotifications(), true);
  if (!globalThis.ThisMomentLocal) $("export-data").addEventListener("click", exportData);
  if (!globalThis.ThisMomentLocal) window.addEventListener("offline", () => { connected = false; renderConnection(); renderControls(); });
  if (!globalThis.ThisMomentLocal) window.addEventListener("online", () => loadState({ quiet: true }));
  window.addEventListener("hashchange", () => { if (location.hash.slice(1) !== activePanel) showPanel(location.hash.slice(1)); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void maybeOfferReminderNotifications();
      renderTimer();
      if (activePanel === "review" && state) renderReview();
      loadState({ quiet: true }).then(() => { if (activePanel === "review") loadAnalytics(); });
      refreshOwnSubscription();
    }
  });
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", () => loadState({ quiet: true }));
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    renderTimer();
    if (activePanel === "review" && $("records-details").open) renderRecords();
  }, 1000);
  setInterval(() => { if (state && document.visibilityState === "visible" && !busy) loadState({ quiet: true }); }, 30_000);

  // Secondary pages retain the original form nodes and their drafts.
  const navigationStack = [];
  function showSecondaryFeedback(message, isError) {
    const entry = navigationStack.at(-1);
    if (!entry?.pageFeedback) return;
    entry.pageFeedback.setAttribute('role', isError ? 'alert' : 'status');
    entry.pageFeedback.classList.toggle('warning', isError);
    entry.pageFeedback.hidden = false;
    entry.feedbackText.textContent = message;
    renderSecondaryConnection();
  }
  function clearSecondaryFeedback() {
    const entry = navigationStack.at(-1);
    if (entry?.pageFeedback && !pendingMutation) entry.pageFeedback.hidden = true;
  }
  function renderSecondaryConnection() {
    const entry = navigationStack.at(-1);
    if (!entry?.feedbackRetry) return;
    entry.feedbackRetry.hidden = !pendingMutation && connected && !isOffline();
    entry.feedbackRetry.textContent = pendingMutation ? t("重试确认") : t("重新连接");
    entry.feedbackRetry.disabled = busy || isOffline() || fetching;
  }
  const navigationSelector = '#panel-settings details, #panel-review details:not([data-review-inline]), #task-editor details:not(#edit-notes-fold):not([data-form-inline]), #panel-library details, details[data-navigation]';
  const navigationSession = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const navigationPositions = new WeakMap();
  let navigationNodeSequence = 0, navigationHistoryPending = null, navigationReplaying = false;
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  function navigationPath() { return navigationStack.map(entry => entry.node.id); }
  function navigationSnapshot(path = navigationPath()) {
    return { ...history.state, thisMomentNavigation: { session: navigationSession, panel: activePanel, path }, secondaryDepth: path.length };
  }
  function readNavigationSnapshot(value) {
    const snapshot = value?.thisMomentNavigation;
    return snapshot?.session === navigationSession && Array.isArray(snapshot.path) && snapshot.path.every(id => typeof id === 'string') ? snapshot : null;
  }
  function writeNavigationHistory({ push = false } = {}) {
    if (navigationReplaying || navigationHistoryPending) return;
    history[push ? 'pushState' : 'replaceState'](navigationSnapshot(), '', `#${activePanel}`);
  }
  function updateNavigationTitle() {
    const title = navigationStack.at(-1)?.title || $(`panel-${activePanel}`)?.querySelector('h1')?.textContent || t("今日");
    document.title = t("{0} · 此刻", title.trim());
  }
  function captureNavigationScroll() {
    return { left: window.scrollX, top: window.scrollY, pages: navigationStack.map(({ node }) => ({ node, left: node.scrollLeft, top: node.scrollTop })) };
  }
  function restoreNavigationScroll(position) {
    for (const page of position.pages) { page.node.scrollLeft = page.left; page.node.scrollTop = page.top; }
    window.scrollTo({ left: position.left, top: position.top, behavior: 'instant' });
  }
  function collapseNavigationHistory(depth) {
    if (navigationReplaying) return;
    if (navigationHistoryPending) { navigationHistoryPending.depth = Math.min(navigationHistoryPending.depth, depth); return; }
    const snapshot = readNavigationSnapshot(history.state);
    if (!snapshot || snapshot.path.length <= depth) { writeNavigationHistory(); return; }
    // Existing callers close synchronously before changing panel or focusing a
    // timer. Keep that visible result while the browser traverses its entries.
    navigationHistoryPending = { depth };
    history.go(depth - snapshot.path.length);
  }
  function closeSecondaryPage({ updateHistory = true } = {}) {
    const entry = navigationStack.pop();
    if (!entry) return;
    if (entry.node.id === "task-comments-fold") delete entry.node._effortReturn;
    navigationPositions.set(entry.node, { left: entry.node.scrollLeft, top: entry.node.scrollTop });
    entry.errorObserver?.disconnect(); entry.pageError?.remove();
    for (const [element,inert] of entry.siblings) element.inert=inert;
    entry.node.open = false; entry.node.classList.remove('is-navigation-open');
    for (const [name, value] of entry.attributes) { if (value === null) entry.node.removeAttribute(name); else entry.node.setAttribute(name, value); }
    entry.header.remove(); entry.node.scrollTop = 0;
    if (!navigationStack.length) document.body.classList.remove('has-secondary-page');
    restoreNavigationScroll(entry.returnScroll);
    entry.returnFocus.focus({preventScroll:true});
    updateNavigationTitle();
    if (typeof placeCelebration === "function") placeCelebration();
    if (updateHistory) collapseNavigationHistory(navigationStack.length);
    if (typeof maybePromptOverdue === "function") queueMicrotask(maybePromptOverdue);
  }
  function closeAllSecondaryPages() {
    if (!navigationStack.length) return;
    while (navigationStack.length) closeSecondaryPage({ updateHistory: false });
    collapseNavigationHistory(0);
  }
  function openSecondaryPage(node, { updateHistory = true, restorePosition = false, returnFocus = null } = {}) {
    if (!node || node.classList.contains('is-navigation-open')) return;
    const summary=node.querySelector(':scope > summary'); if(!summary) return;
    if (!node.id) { let id; do { id = `secondary-page-${++navigationNodeSequence}`; } while ($(id)); node.id = id; }
    const returnScroll = captureNavigationScroll();
    const attributes = ['role', 'aria-label'].map(name => [name, node.getAttribute(name)]);
    const header = document.createElement('div'); header.className = 'secondary-heading';
    const title = node.dataset.pageTitle || summary.querySelector('strong,h2')?.textContent || summary.textContent.replace(/[⌄＋›]/g,'').trim();
    const backButton = document.createElement('button'); backButton.type='button'; backButton.className='page-back'; backButton.dataset.pageBack=''; backButton.textContent=t("‹ 返回");
    const heading = document.createElement('h2'); heading.textContent = title;
    const pageFeedback = document.createElement('div'); pageFeedback.className = 'notice secondary-feedback';
    pageFeedback.setAttribute('role', 'status'); pageFeedback.hidden = true;
    const feedbackText = document.createElement('span'); feedbackText.id = `${node.id}-feedback`;
    const feedbackRetry = document.createElement('button'); feedbackRetry.type = 'button'; feedbackRetry.className = 'text-button'; feedbackRetry.hidden = true;
    feedbackRetry.addEventListener('click', () => { if (pendingMutation) void sendPendingMutation(); else void loadState({ manual: true }); });
    pageFeedback.append(feedbackText, feedbackRetry);
    header.append(backButton, heading, pageFeedback); node.insertBefore(header, summary);
    const siblings=[];
    for(let branch=node;branch.parentElement && branch!==document.body;branch=branch.parentElement) {
      for(const sibling of branch.parentElement.children) if(sibling!==branch && !['SCRIPT','STYLE','DIALOG'].includes(sibling.tagName)) {siblings.push([sibling,sibling.inert]);sibling.inert=true;}
    }
    node.classList.add('navigation-page','is-navigation-open'); node.open=true;
    node.setAttribute('role','region'); node.setAttribute('aria-label',title);
    const form = node.closest('form');
    const errorSource = form?.querySelector('.form-error');
    let pageError = null, errorObserver = null;
    if (errorSource && !node.contains(errorSource)) {
      pageError = document.createElement('p'); pageError.className='form-error'; pageError.setAttribute('role','alert');
      pageError.textContent=errorSource.textContent; node.append(pageError);
      errorObserver = new MutationObserver(()=>{pageError.textContent=errorSource.textContent;});
      errorObserver.observe(errorSource,{childList:true,characterData:true,subtree:true});
    }
    navigationStack.push({node,returnFocus:returnFocus || summary,header,siblings,pageError,errorObserver,title,returnScroll,attributes,pageFeedback,feedbackText,feedbackRetry});
    document.body.classList.add('has-secondary-page');
    const position = restorePosition && navigationPositions.get(node);
    node.scrollLeft = position?.left || 0; node.scrollTop = position?.top || 0;
    backButton.focus({preventScroll:true});
    updateNavigationTitle();
    if (typeof placeCelebration === "function") placeCelebration();
    if (updateHistory) writeNavigationHistory({ push: true });
  }
  document.addEventListener('click', event => {
    if (event.target.closest('[data-page-back]')) { event.preventDefault(); closeSecondaryPage(); return; }
    const node=event.target.closest('summary')?.parentElement;
    if(node?.matches(navigationSelector)) {event.preventDefault();openSecondaryPage(node);}
  });
  window.addEventListener('popstate', event => {
    const snapshot = readNavigationSnapshot(event.state);
    if (navigationHistoryPending) {
      const depth = snapshot?.path.length || 0;
      if (depth > navigationHistoryPending.depth) { history.go(navigationHistoryPending.depth - depth); return; }
      navigationHistoryPending = null;
      // A new page can have opened while a programmatic close was traversing.
      // Rebuild only that new suffix, without duplicating the retained parent.
      const path = navigationPath(), retained = Math.min(depth, path.length);
      history.replaceState(navigationSnapshot(path.slice(0, retained)), '', `#${activePanel}`);
      for (let length = retained + 1; length <= path.length; length++) history.pushState(navigationSnapshot(path.slice(0, length)), '', `#${activePanel}`);
      return;
    }
    navigationReplaying = true;
    try {
      const panel = snapshot?.panel || location.hash.slice(1);
      if (panel !== activePanel) {
        while (navigationStack.length) closeSecondaryPage({ updateHistory: false });
        showPanel(panel, { fromHistory: true });
      }
      const nodes = [];
      for (const id of snapshot?.path || []) {
        const node = $(id), dialog = node?.closest('dialog');
        // A saved or dismissed editor must not be resurrected by Forward.
        if (!node?.matches(navigationSelector) || node.closest('[hidden]') || (dialog && !dialog.open)) break;
        nodes.push(node);
      }
      let common = 0;
      while (common < nodes.length && navigationStack[common]?.node === nodes[common]) common++;
      while (navigationStack.length > common) closeSecondaryPage({ updateHistory: false });
      for (const node of nodes.slice(common)) openSecondaryPage(node, { updateHistory: false, restorePosition: true });
      updateNavigationTitle();
    } finally { navigationReplaying = false; }
    // Drop paths whose content is no longer available, retaining all form nodes.
    writeNavigationHistory();
  });
  document.addEventListener('invalid',event=>{
    const field=event.target;
    if(navigationStack.length && !navigationStack.at(-1).node.contains(field)) {
      closeAllSecondaryPages();
      field.focus({preventScroll:false});
    }
  },true);
  document.addEventListener('keydown', event => {
    if ($("date-picker-dialog")?.open) return;
    const entry=navigationStack.at(-1);if(!entry)return;
    const modal=document.querySelector('dialog[open]'); if(modal&&!modal.contains(entry.node))return;
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeSecondaryPage();}
    if(event.key==='Tab') {
      const focusable=[...entry.node.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],summary')].filter(e=>e.getClientRects().length&&!e.closest('[inert]'));
      const first=focusable[0],last=focusable.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
    }
  },true);
  document.querySelectorAll('dialog').forEach(dialog => {
    dialog.addEventListener('close', () => { if (typeof maybePromptOverdue === "function") queueMicrotask(maybePromptOverdue); });
    dialog.addEventListener('cancel',event=>{if(navigationStack.some(entry=>dialog.contains(entry.node))){event.preventDefault();closeSecondaryPage();}});
    dialog.addEventListener('close',()=>{while(navigationStack.some(entry=>dialog.contains(entry.node)))closeSecondaryPage();});
  });
  // DATE_PICKER_COMPONENT_START — local-only shared calendar, independent of form saves.
  let datePickerState = null;
  function datePickerUtc(year, month, day) {
    const value = new Date(0);
    value.setUTCFullYear(year, month, day); value.setUTCHours(12, 0, 0, 0);
    return value.getTime();
  }
  function datePickerParse(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0001-01-01" || value > "9999-12-31") return null;
    const [year, month, day] = value.split("-").map(Number), stamp = datePickerUtc(year, month - 1, day);
    return new Date(stamp).toISOString().slice(0, 10) === value ? stamp : null;
  }
  function datePickerKey(stamp) { return new Date(stamp).toISOString().slice(0, 10); }
  function datePickerClamp(value) { return value < datePickerState.min ? datePickerState.min : value > datePickerState.max ? datePickerState.max : value; }
  function datePickerOffset(value, days) {
    const stamp = datePickerParse(value) + days * 86400000;
    return datePickerKey(Math.max(datePickerParse(datePickerState.min), Math.min(datePickerParse(datePickerState.max), stamp)));
  }
  function datePickerShiftMonth(value, amount) {
    const from = new Date(datePickerParse(value));
    const target = new Date(datePickerUtc(from.getUTCFullYear(), from.getUTCMonth() + amount, 1));
    if (target.getUTCFullYear() < 1) return "0001-01-01";
    if (target.getUTCFullYear() > 9999) return "9999-12-31";
    const last = new Date(datePickerUtc(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    return datePickerKey(datePickerUtc(target.getUTCFullYear(), target.getUTCMonth(), Math.min(from.getUTCDate(), last)));
  }
  function renderDatePicker({ focus = false } = {}) {
    const picker = datePickerState;
    if (!picker) return;
    const date = new Date(datePickerParse(picker.focused)), year = date.getUTCFullYear(), month = date.getUTCMonth();
    const first = datePickerUtc(year, month, 1), offset = (new Date(first).getUTCDay() - picker.weekStart + 7) % 7;
    const names = [t("日"), t("一"), t("二"), t("三"), t("四"), t("五"), t("六")];
    $("date-picker-month-label").textContent = globalThis.ThisMomentI18n?.getLanguage() === "en"
      ? new Intl.DateTimeFormat("en", { timeZone: "UTC", year: "numeric", month: "long" }).format(date)
      : t("{0} 年 {1} 月", year, month + 1);
    $("date-picker-year").value = year;
    $("date-picker-month").value = month + 1;
    $("date-picker-year").min = Number(picker.min.slice(0, 4)); $("date-picker-year").max = Number(picker.max.slice(0, 4));
    $("date-picker-prev").disabled = picker.focused.slice(0, 7) <= picker.min.slice(0, 7);
    $("date-picker-next").disabled = picker.focused.slice(0, 7) >= picker.max.slice(0, 7);
    $("date-picker-today").disabled = picker.today < picker.min || picker.today > picker.max;
    let markup = `<thead><tr>${Array.from({ length: 7 }, (_, index) => `<th scope="col"><abbr title="${t("星期{0}", names[(picker.weekStart + index) % 7])}">${names[(picker.weekStart + index) % 7]}</abbr></th>`).join("")}</tr></thead><tbody>`;
    for (let row = 0; row < 6; row++) {
      markup += "<tr>";
      for (let column = 0; column < 7; column++) {
        const stamp = first + (row * 7 + column - offset) * 86400000, cell = new Date(stamp), key = datePickerKey(stamp);
        const unavailable = datePickerParse(key) === null || key < picker.min || key > picker.max;
        const selected = key === picker.selected, today = key === picker.today;
        const label = globalThis.ThisMomentI18n?.getLanguage() === "en"
          ? new Intl.DateTimeFormat("en", { timeZone: "UTC", dateStyle: "full" }).format(cell) + (today ? t("，今天") : "") + (selected ? t("，已选") : "")
          : t("{0}年{1}月{2}日，星期{3}{4}{5}", cell.getUTCFullYear(), cell.getUTCMonth() + 1, cell.getUTCDate(), names[cell.getUTCDay()], today ? t("，今天") : "", selected ? t("，已选") : "");
        markup += `<td role="gridcell" aria-selected="${selected}"><button type="button" class="date-picker-day${cell.getUTCMonth() !== month ? " is-outside-month" : ""}${selected ? " is-selected" : ""}" data-picker-date="${key}" tabindex="${key === picker.focused ? "0" : "-1"}" aria-label="${label}"${today ? ' aria-current="date"' : ""}${unavailable ? " disabled" : ""}>${cell.getUTCDate()}${today ? '<span class="date-picker-today-dot" aria-hidden="true"></span>' : ""}</button></td>`;
      }
      markup += "</tr>";
    }
    $("date-picker-grid").innerHTML = markup + "</tbody>";
    if (focus) $("date-picker-grid").querySelector(`[data-picker-date="${picker.focused}"]`)?.focus({ preventScroll: true });
  }
  function closeDatePicker(value) {
    const picker = datePickerState;
    if (!picker) return;
    datePickerState = null;
    $("date-picker-dialog").close();
    const trigger = picker.returnFocus;
    if (trigger?.isConnected !== false && !trigger?.disabled && !trigger?.closest?.("[hidden], [inert]")) trigger?.focus?.({ preventScroll: true });
    if (value !== undefined) picker.onSelect?.(value);
  }
  function chooseDatePicker(value) {
    const picker = datePickerState;
    if (!picker || value === "" && !picker.allowClear || value !== "" && (datePickerParse(value) === null || value < picker.min || value > picker.max)) return;
    closeDatePicker(value);
  }
  function openDatePicker({ value = "", onSelect, returnFocus = document.activeElement, title = t("选择日期"), allowClear = false, min, max } = {}) {
    const lower = datePickerParse(min) !== null ? min : "0001-01-01", upper = datePickerParse(max) !== null ? max : "9999-12-31";
    if (lower > upper) return false;
    if (datePickerState) closeDatePicker();
    const today = localDate(), selected = datePickerParse(value) !== null ? value : "";
    datePickerState = { selected, focused: selected || today, today, onSelect, returnFocus, allowClear, min: lower, max: upper,
      weekStart: Number.isInteger(Number(state?.settings?.weekStart)) && Number(state.settings.weekStart) >= 1 && Number(state.settings.weekStart) <= 7 ? Number(state.settings.weekStart) % 7 : 1 };
    datePickerState.focused = datePickerClamp(datePickerState.focused);
    $("date-picker-title").textContent = title;
    $("date-picker-clear").hidden = !allowClear;
    renderDatePicker();
    $("date-picker-dialog").showModal();
    $("date-picker-grid").querySelector(`[data-picker-date="${datePickerState.focused}"]`)?.focus({ preventScroll: true });
    return true;
  }
  function moveDatePickerMonth(amount) {
    if (!datePickerState) return;
    const previousFocus = document.activeElement;
    datePickerState.focused = datePickerClamp(datePickerShiftMonth(datePickerState.focused, amount));
    renderDatePicker();
    if ((previousFocus === $("date-picker-prev") || previousFocus === $("date-picker-next")) && previousFocus.disabled) {
      $("date-picker-grid").querySelector(`[data-picker-date="${datePickerState.focused}"]`)?.focus({ preventScroll: true });
    }
  }
  function jumpDatePickerMonth() {
    if (!datePickerState) return;
    const year = Number($("date-picker-year").value), month = Number($("date-picker-month").value);
    if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) { renderDatePicker(); return; }
    const current = new Date(datePickerParse(datePickerState.focused));
    const amount = (year - current.getUTCFullYear()) * 12 + month - 1 - current.getUTCMonth();
    datePickerState.focused = datePickerClamp(datePickerShiftMonth(datePickerState.focused, amount));
    renderDatePicker();
  }
  $("date-picker-prev").addEventListener("click", () => moveDatePickerMonth(-1));
  $("date-picker-next").addEventListener("click", () => moveDatePickerMonth(1));
  $("date-picker-month").addEventListener("change", jumpDatePickerMonth);
  $("date-picker-year").addEventListener("change", jumpDatePickerMonth);
  $("date-picker-year").addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); jumpDatePickerMonth(); renderDatePicker({ focus: true }); } });
  $("date-picker-close").addEventListener("click", () => closeDatePicker());
  $("date-picker-clear").addEventListener("click", () => chooseDatePicker(""));
  $("date-picker-today").addEventListener("click", () => { if (datePickerState) chooseDatePicker(datePickerState.today); });
  $("date-picker-grid").addEventListener("click", event => {
    const button = event.target.closest("[data-picker-date]");
    if (button && !button.disabled) chooseDatePicker(button.dataset.pickerDate);
  });
  $("date-picker-grid").addEventListener("keydown", event => {
    const picker = datePickerState, button = event.target.closest("[data-picker-date]");
    if (!picker || !button || button.disabled) return;
    const key = button.dataset.pickerDate, stamp = datePickerParse(key);
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); chooseDatePicker(key); return; }
    let next;
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) next = datePickerOffset(key, ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 })[event.key]);
    else if (event.key === "Home" || event.key === "End") {
      const offset = (new Date(stamp).getUTCDay() - picker.weekStart + 7) % 7;
      next = datePickerOffset(key, (event.key === "Home" ? 0 : 6) - offset);
    } else if (event.key === "PageUp" || event.key === "PageDown") next = datePickerShiftMonth(key, (event.key === "PageUp" ? -1 : 1) * (event.shiftKey ? 12 : 1));
    else return;
    event.preventDefault();
    picker.focused = datePickerClamp(next);
    renderDatePicker({ focus: true });
  });
  $("date-picker-dialog").addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeDatePicker(); } });
  $("date-picker-dialog").addEventListener("cancel", event => { event.preventDefault(); closeDatePicker(); });
  $("date-picker-dialog").addEventListener("close", () => { if (!$("date-picker-dialog").open) closeDatePicker(); });
  $("date-picker-dialog").addEventListener("click", event => {
    if (event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDatePicker();
  });
  // DATE_PICKER_COMPONENT_END
  async function boot() {
    // Updating the shell must not depend on a successful records request.
    setupServiceWorker();
    authenticationReady = true;
    if (globalThis.ThisMomentLocal) {
      globalThis.ThisMomentLocal.mount({
        current: () => state,
        locked: () => busy || !!pendingMutation || completingTasks.size > 0 || !!Object.keys(completionRequests).length,
        refresh: () => loadState({ quiet: true }), feedback, exportData, isIOS, isStandalone
      });
    } else loadLegacyStorage();
    showPanel(location.hash.slice(1));
    if (await loadState()) {
      await initializePreferences();
      refreshOwnSubscription();
    }
  }
  document.addEventListener("this-moment-language", () => {
    for (const entry of navigationStack) {
      entry.title = entry.node.dataset.pageTitle || entry.title;
      entry.header.querySelector("h2")?.replaceChildren(entry.title);
      entry.node.setAttribute("aria-label", entry.title);
      const back = entry.node.querySelector("[data-page-back]");
      if (back) back.textContent = t("‹ 返回");
    }
    if (state) { render(); renderAnalytics(); }
    updateNavigationTitle();
  });
  const preferred = globalThis.ThisMomentI18n.preferredLanguage();
  let initialLanguage = preferred;
  try { initialLanguage = localStorage.getItem("this-moment:interface-language") || preferred; } catch { /* Use the device default. */ }
  $("login-language").value = initialLanguage === "en" ? "en" : "zh";
  globalThis.ThisMomentI18n.setLanguage($("login-language").value);
  boot();
})();
