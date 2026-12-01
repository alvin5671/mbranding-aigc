// ===== T-25c: 注册时由服务端（register-pending-code）核对激活码并存码；下面的开关仅作记录，前端不再直连 HeyAIGC =====
// ===== T-22d: HeyAIGC 激活码核对（注册前）环境开关 =====
// 只改下面这一行即可切换：
//   "staging"    -> https://staging-management-api.heyaigc.com （测试；真实学员的码在这里核对不过，会全部被挡）
//   "production" -> https://management-api.heyaigc.com         （正式；HeyAIGC 说 Stripe account 设置完成后才可用）
// 上线给真实学员前，必须先确认正式接口可用，再改成 "production"。
window.HEYAIGC_ENV = "production";
window.HEYAIGC_BASES = {
  staging: "https://staging-management-api.heyaigc.com",
  production: "https://management-api.heyaigc.com"
};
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
  // Course access = server-side enrollment row (Edge Function activate-course -> HeyAIGC -> claim_activation_and_enroll).
  // T-25: no activation page any more. The code checked at sign-up is redeemed silently by ensureEnrollment().
  // Elvin 11-30: one message for every activation failure; the real reason is only in server logs.
  // T-22c: still ONE message for every activation failure (server returns one generic code).
  window.ACT_FAIL_MSG = "激活码不正确或与付款 Email 不符，请联系客服";
  window.ACT_ALREADY_MSG = "已开通，直接进入课程";
  // T-25b: only shown after the HeyAIGC check passed (signUp is never called otherwise).
  window.EXISTING_EMAIL_MSG = "这个 Email 已注册，激活码已核对通过，请直接登录进入课程。";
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
  // T-22c/T-25: activation code is collected (and checked with HeyAIGC) at sign-up; the server redeems it silently.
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

  // T-25c: the e-mail + code are checked BEFORE creating the account by OUR server (Edge Function
  // register-pending-code), which asks HeyAIGC production and, only on status:true, stores {email, code} server-side
  // so activate-course can open the course after login on ANY device. The code is never sent back to the browser.
  // (HEYAIGC_ENV above is kept for reference only; the server decides the HeyAIGC environment.)
  window.VERIFY_FAIL_MSG = "激活码不正确或与付款 Email 不符，请核对后再试。";
  window.VERIFY_UNAVAILABLE_MSG = "暂时无法核对激活码，请稍后再试或联系客服。";
  window.VERIFY_TIMEOUT_MS = 15000;
  window.REGISTER_ENDPOINT = cfg.REGISTER_ENDPOINT || (String(cfg.SUPABASE_URL || "").replace(/\/+$/, "") + "/functions/v1/register-pending-code");
  window.verifyActivationCode = async function (email, code) {
    const unavailable = () => { const e = new Error(window.VERIFY_UNAVAILABLE_MSG); e.kind = "unavailable"; return e; };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), window.VERIFY_TIMEOUT_MS);
    let res, data = null;
    try {
      res = await fetch(window.REGISTER_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: cfg.SUPABASE_PUBLISHABLE_KEY },
        body: JSON.stringify({ email: email, code: code }),
        signal: ctrl.signal
      });
      data = await res.json().catch(() => null);
    } catch (_) {
      throw unavailable(); // network error, timeout, CORS failure
    } finally {
      clearTimeout(timer);
    }
    if (res.ok && data && data.ok === true) return true;
    if (res.status === 400 && data && data.code === "INVALID") {
      const e = new Error(window.VERIFY_FAIL_MSG); e.kind = "invalid"; throw e;
    }
    throw unavailable(); // 5xx / 503 UNAVAILABLE (incl. rate limit) / anything unexpected
  };

  // T-25: emailRedirectTo stays activate.html on purpose: it is already in the Supabase redirect allow-list,
  // and activate.html now only forwards to index.html (keeping the #session hash).
  window.signUpAccount = async function ({ email, password, activationCode, onStage }) {
    const code = window.normalizeActCode(activationCode);
    if (!code) throw new Error("请输入激活码。");
    const cleanEmail = (email || "").trim().toLowerCase();
    if (onStage) onStage("verify");
    await window.verifyActivationCode(cleanEmail, code); // throws -> registration blocked, signUp NOT called
    // T-25b: remember the verified {email, code} on this device BEFORE signUp, so an e-mail that is already
    // registered (Supabase "repeated signup": nothing saved in user_metadata) can still be opened after login.
    // Only used for the same logged-in e-mail; the server re-verifies with HeyAIGC before any enrollment.
    window.savePendingCode(cleanEmail, code);
    if (onStage) onStage("signup");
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
    // T-25b: a real server answer of "activation failed" (HTTP 400) is definitive; network errors / 5xx are not.
    e.definitive = res.status === 400 && data.code === "ACTIVATION_FAILED";
    throw e;
  };
  window.setBtnLoading = function (btn, loading, text) {
    btn.disabled = !!loading;
    btn.classList.toggle("is-loading", !!loading);
    btn.setAttribute("aria-busy", loading ? "true" : "false");
    if (text) btn.textContent = text;
  };
  // T-25 / T-25c: open the course with no activation page. If the logged-in user has no active enrollment yet,
  // silently ask the server (activate-course) to redeem the code saved at sign-up. The SERVER re-verifies the
  // code with HeyAIGC for the JWT's confirmed e-mail and writes the enrollment; the browser never grants access.
  // At most one automatic try per login/tab (activate-course is rate limited: 5 per 15 min).
  // Returns { session, enrollment, state: "none" | "active" | "auth" | "failed" }.
  window.COURSE_OPEN_FAIL_MSG = "课程暂时无法开通，请联系客服并附上付款 Email 和订单截图";
  window.ensureEnrollment = async function () {
    const first = await window.checkActiveEnrollment();
    if (!first.session) return { session: null, enrollment: null, state: "none" };
    if (first.enrollment) return { session: first.session, enrollment: first.enrollment, state: "active" };
    const session = first.session;
    // T-25c: even with no code on this device, ask the server: it also tries the code it stored at sign-up
    // for this account's confirmed e-mail (and re-verifies it with HeyAIGC before enrolling).
    const code = window.getPendingCode(session);
    if (!window.autoActivateAllowed(session.user.id)) return { session, enrollment: null, state: "failed" };
    window.markAutoActivateTried(session.user.id);
    try {
      await window.activateCourse(code);
      window.clearPendingCode();
    } catch (err) {
      if (err && err.reason === "auth") {
        try { await window.sb.auth.signOut(); } catch (_) {}
        return { session: null, enrollment: null, state: "auth" };
      }
      if (err && err.definitive) window.clearPendingCode(); // T-25b: drop a code the server refused
      return { session, enrollment: null, state: "failed" };
    }
    const again = await window.checkActiveEnrollment();
    return { session: again.session, enrollment: again.enrollment, state: again.enrollment ? "active" : "failed" };
  };
  // T-25: plain message (no form) when the course could not be opened for a logged-in user.
  window.renderCourseOpenFail = function (host, email) {
    const cfgc = window.COURSE_CONFIG || {};
    host.innerHTML = "";
    const box = document.createElement("div");
    box.className = "course-open-fail";
    box.setAttribute("role", "alert");
    box.style.cssText = "max-width:420px;margin:0 auto;padding:28px 24px;text-align:center;line-height:1.8;letter-spacing:.02em;font-family:'Noto Sans SC',sans-serif;font-size:15px";
    const p1 = document.createElement("p");
    p1.textContent = window.COURSE_OPEN_FAIL_MSG + "：";
    const a = document.createElement("a");
    a.className = "support-link"; a.style.color = "inherit";
    a.href = cfgc.SUPPORT_URL || "#"; a.target = "_blank"; a.rel = "noopener noreferrer";
    a.textContent = "WhatsApp " + (cfgc.SUPPORT_LABEL || "");
    p1.appendChild(a);
    const p2 = document.createElement("p");
    p2.style.cssText = "font-size:13px;opacity:.8;margin-top:8px";
    p2.textContent = email ? ("当前账号：" + email) : "";
    const out = document.createElement("button");
    out.type = "button"; out.id = "openFailLogout"; out.textContent = "退出登录";
    out.style.cssText = "margin-top:16px;padding:8px 18px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font:inherit";
    out.addEventListener("click", async () => { try { await window.sb.auth.signOut(); } catch (_) {} location.replace("./index.html"); });
    box.append(p1, p2, out);
    host.appendChild(box);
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
