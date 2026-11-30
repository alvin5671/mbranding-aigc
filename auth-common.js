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
  window.ACT_FAIL_MSG = "激活码无效或已过期，请联系客服";
  window.ACT_ALREADY_MSG = "已开通，直接进入课程";
  window.EXISTING_EMAIL_MSG = "这个 Email 已经注册过，请直接登录（忘记密码可以重设）。";
  window.pageUrl = function (name) { return new URL(name, location.href).href.split("#")[0].split("?")[0]; };
  window.signUpAccount = async function ({ email, password }) {
    const { data, error } = await window.sb.auth.signUp({
      email: (email || "").trim().toLowerCase(),
      password,
      options: { emailRedirectTo: window.pageUrl("activate.html") }
    });
    if (error) {
      const m = (error.message || "").toLowerCase();
      if (m.includes("password")) throw new Error("密码不符合要求：至少 8 位。");
      if (m.includes("rate") || error.status === 429) throw new Error("操作太频繁，请稍后再试。");
      throw new Error("注册失败，请稍后再试。");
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
