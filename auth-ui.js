/* 登录态展示与登出（在已鉴权页面加载） */
(function () {
  "use strict";
  fetch("/api/auth/me").then((r) => r.json()).then((d) => {
    if (!d.authenticated) { location.href = "/login.html"; return; }
    const user = d.user;
    const box = document.createElement("div");
    box.className = "auth-user";
    const initial = (user.displayName || user.username || "U").slice(0, 1).toUpperCase();
    box.innerHTML =
      '<span class="auth-avatar">' + initial + "</span>" +
      '<span class="auth-name">' + (user.displayName || user.username) + "</span>" +
      '<button class="auth-logout" title="退出登录" aria-label="退出登录">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>' +
      "</button>";
    box.querySelector(".auth-logout").addEventListener("click", async () => {
      await fetch("/api/auth/logout", { method: "POST" });
      location.href = "/login.html";
    });
    const target = document.querySelector(".topbar-actions") || document.querySelector(".cb-topbar-right");
    if (target) target.insertBefore(box, target.firstChild);
  }).catch(() => {});
})();
