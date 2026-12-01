(function () {
  const cfg = window.COURSE_CONFIG;
  if (!window.supabase || !cfg) {
    console.error("Supabase SDK or COURSE_CONFIG missing");
    return;
  }
  window.sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    }
  });

  // T-15b: account = email + self-set password (Supabase Auth).
  // Course access = server-side activation (Edge Function activate-course -> HeyAIGC).
  // Elvin 11-30: one message for every activation failure; the real reason is only in server logs.
  // T-22c: still ONE message for every activation failure (server returns one generic code).
  window.ACT_FAIL_MSG = "激活码不正确或与付款 Email 不符，请联系客服";
  window.ACT_ALREADY_MSG = "已开通，直接进入课程";
  window.EXISTING_EMAIL_MSG = "这个 Email 已注册，请直接登录（忘记密码可以重设）。";
  // T-22c: map Supabase Auth error codes to clear Chinese messages (sign-up).
  window.authErrorMsg = function (error) {
    const code = String((error && (error.code || error.error_code)) || "").toLowerCase();
    const m = String((error && (error.message || error.msg)) || "").toLowerCase();
    if (code === "email_address_invalid" || code === "validation_failed" && m.includes("email") || /email address .* is invalid|invalid format/.test(m))
      return "Email 无效，请使用付款时的 Email。";
    if (code === "user_already_exists" || code === "email_exists" || m.includes("already registered"))
      return window.EXISTING_EMAIL_MSG;
    if (code === "weak_password" || m.includes("password"))
      return "密码太弱：至少 8 位，建议字母加数字，不要用常见密码。";
    if (code === "over_email_send_rate_limit")
      return "发送太频繁，请稍后再试。";
    if (code === "over_request_rate_limit" || m.includes("rate") || (error && error.status === 429))
      return "操作太频繁，请稍后再试。";
    if (code === "signup_disabled" || code === "email_provider_disabled")
      return "暂时无法注册，请联系客服。";
    return "注册失败，请稍后再试。";
  };
  window.pageUrl = function (name) { return new URL(name, location.href).href.split("#")[0].split("?")[0]; };
  // T-22c: activation code is collected at sign-up and redeemed automatically on first login.
  // Codes are case-sensitive: only trim, never change case (same as activateCourse / activate-course).
  window.normalizeActCode = function (v) { return String(v || "").trim(); };
  const PENDING_KEY = "mb_pending_activation";
  window.savePendingCode = function (email, code) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify({ email: String(email || "").trim().toLowerCase(), code: window.normalizeActCode(code) })); } catch (_) {}
  };
  window.clearPendingCode = function () { try { localStorage.removeItem(PENDING_KEY); } catch (_) {} };
  // Code saved at sign-up: user_metadata first (works on any device), then same-device localStorage backup.
  window.getPendingCode = function (session) {
    const meta = (session && session.user && session.user.user_metadata) || {};
    const fromMeta = window.normalizeActCode(meta.activation_code);
    if (fromMeta) return fromMeta;
    try {
      const o = JSON.parse(localStorage.getItem(PENDING_KEY) || "null");
      const email = ((session && session.user && session.user.email) || "").toLowerCase();
      if (o && o.code && o.email === email) return window.normalizeActCode(o.code);
    } catch (_) {}
    return "";
  };
  // At most ONE automatic activation attempt per login (activate-course is rate limited: 5 per 15 min).
  const AUTO_FLAG = "mb_auto_act_tried";
  window.markFreshLogin = function () { try { sessionStorage.removeItem(AUTO_FLAG); } catch (_) {} };
  window.autoActivateAllowed = function (userId) {
    try { return sessionStorage.getItem(AUTO_FLAG) !== String(userId); } catch (_) { return true; }
  };
  window.markAutoActivateTried = function (userId) { try { sessionStorage.setItem(AUTO_FLAG, String(userId)); } catch (_) {} };

  window.signUpAccount = async function ({ email, password, activationCode }) {
    const code = window.normalizeActCode(activationCode);
    if (!code) throw new Error("请输入激活码。");
    const cleanEmail = (email || "").trim().toLowerCase();
    const { data, error } = await window.sb.auth.signUp({
      email: cleanEmail,
      password,
      options: { emailRedirectTo: window.pageUrl("activate.html"), data: { activation_code: code } }
    });
    if (error) {
      const e = new Error(window.authErrorMsg(error));
      e.code = error.code || "";
      throw e;
    }
    // Supabase returns an obfuscated user with no identities when the e-mail is already registered.
    const existing = !!(data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0);
    if (!existing) window.savePendingCode(cleanEmail, code);
    return { needsConfirm: !data.session, existing };
  };
  // Returns { ok: true, already?: boolean }. Throws Error with .reason "auth" (re-login) or "fail" (generic).
  window.activateCourse = async function (code) {
    const { data: { session } } = await window.sb.auth.getSession();
    if (!session) { const e = new Error("登录已过期，请重新登录"); e.reason = "auth"; throw e; }
    let res, data = {};
    try {
      res = await fetch(cfg.ACTIVATE_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.SUPABASE_PUBLISHABLE_KEY,
          Authorization: "Bearer " + session.access_token
        },
        // Codes are case-sensitive: only trim leading/trailing spaces, never change case.
        body: JSON.stringify({ code: String(code || "").trim() })
      });
      data = await res.json().catch(() => ({}));
    } catch (_) {
      data = {}; res = { ok: false, status: 0 };
    }
    if (res.ok && data.ok === true) return data;
    const e = new Error(window.ACT_FAIL_MSG);
    e.reason = data.code === "AUTH_REQUIRED" ? "auth" : "fail";
    throw e;
  };
  window.setBtnLoading = function (btn, loading, text) {
    btn.disabled = !!loading;
    btn.classList.toggle("is-loading", !!loading);
    btn.setAttribute("aria-busy", loading ? "true" : "false");
    if (text) btn.textContent = text;
  };
  window.checkActiveEnrollment = async function () {
    const { data: { session } } = await window.sb.auth.getSession();
    if (!session) return { session: null, enrollment: null };
    const { data: enrollment, error } = await window.sb
      .from("enrollments")
      .select("user_id, email, status, enrolled_at")
      .eq("user_id", session.user.id)
      .maybeSingle();
    if (error || !enrollment || enrollment.status !== "active") {
      return { session, enrollment: null };
    }
    return { session, enrollment };
  };
})();

/* T-23: password visibility toggle. Independent of Supabase. */
(function () {
  var EYE_SHOW = '<svg class="pwd-icon-show" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_HIDE = '<svg class="pwd-icon-hide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.58 10.58a3 3 0 1 0 4.24 4.24"/><path d="M9.36 5.24A9.8 9.8 0 0 1 12 5c6.5 0 10 7 10 7a18.3 18.3 0 0 1-2.16 3.19"/><path d="M6.61 6.61C3.94 8.39 2 12 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.39-1.61"/></svg>';

  window.initPasswordToggles = function (root) {
    (root || document).querySelectorAll('input[type="password"]').forEach(function (input) {
      if (input.closest(".pwd-wrap")) return;
      var wrap = document.createElement("div");
      wrap.className = "pwd-wrap";
      input.parentNode.insertBefore(wrap, input);
      wrap.appendChild(input);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pwd-toggle";
      btn.setAttribute("aria-label", "显示密码");
      btn.setAttribute("aria-pressed", "false");
      btn.innerHTML = EYE_SHOW + EYE_HIDE;
      btn.addEventListener("mousedown", function (e) { e.preventDefault(); });
      btn.addEventListener("click", function () {
        var show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.classList.toggle("is-on", show);
        btn.setAttribute("aria-label", show ? "隐藏密码" : "显示密码");
        btn.setAttribute("aria-pressed", show ? "true" : "false");
      });
      wrap.appendChild(btn);
    });
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { window.initPasswordToggles(); });
  } else {
    window.initPasswordToggles();
  }
})();
