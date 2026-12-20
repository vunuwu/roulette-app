(() => {
  const incoming = new URLSearchParams(location.search).get("quizReward");
  const app = window.Telegram?.WebApp;
  if (!app?.initData && !incoming) return;
  const money = value => new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 }).format(value / 100);
  const managerUrl = (reward, product) => "https://t.me/honestitg?text=" + encodeURIComponent(
    "Здравствуйте! Хочу использовать скидку " + money(reward.amountKopecks) + " за игру. Код: " + reward.code + "." +
    (product ? " Товар: " + product.name + ". Ссылка: " + location.origin + "/shop.html?product=" + product.id : " Минимальный заказ: " + money(reward.minOrderKopecks) + ".")
  );
  fetch("/api/quiz/status", { headers: { "X-Telegram-Init-Data": app?.initData || "" } })
    .then(async response => { if (!response.ok) return null; return response.json(); })
    .then(state => {
      if (!state) return;
      if (state.canManage) {
        const admin = document.createElement("a");
        admin.href = "/quiz.html#admin"; admin.textContent = "🎯 Игра, скидки и возврат рулетки"; admin.className = "admin-launch";
        admin.style.cssText = "display:block;text-align:center;text-decoration:none";
        document.getElementById("adminLaunch").after(admin);
      }
      const rewards = (state.rewards || []).filter(reward => reward.status === "active");
      const reward = incoming ? rewards.find(item => item.code === incoming) : rewards[0];
      if (!reward) return;
      const banner = document.createElement("section");
      banner.className = "quiz-reward-banner";
      banner.style.cssText = "margin:12px 0;padding:16px;border:1px solid rgba(247,228,175,.3);border-radius:16px;background:rgba(247,228,175,.055)";
      const title = document.createElement("strong"); title.textContent = "Твоя скидка за игру: " + money(reward.amountKopecks);
      const conditions = document.createElement("p");
      conditions.textContent = "От " + money(reward.minOrderKopecks) + " · один заказ через менеджера · код " + reward.code;
      conditions.style.cssText = "margin:7px 0 0;font-size:12px;color:#bdd2c8";
      banner.append(title, conditions);
      document.querySelector(".catalog-toolbar").before(banner);
      const content = document.getElementById("mContent");
      function offerReward() {
        const row = content.querySelector(".mgr-row");
        if (!row || content.querySelector(".quiz-product-reward") || typeof products === "undefined" || typeof openedId === "undefined") return;
        const product = products.find(item => String(item.id) === String(openedId));
        if (!product) return;
        const block = document.createElement("div"); block.className = "quiz-product-reward";
        block.style.cssText = "padding:12px 0;color:#f7e4af;font-size:13px";
        const eligible = product.quantity > 0 && product.priceKopecks >= reward.minOrderKopecks;
        const text = document.createElement("p");
        text.textContent = eligible ? "Со скидкой за игру: " + money(product.priceKopecks - reward.amountKopecks) + " при покупке через менеджера." : "Скидка за игру действует на заказ от " + money(reward.minOrderKopecks) + ".";
        block.append(text);
        if (eligible) {
          const link = document.createElement("a"); link.href = managerUrl(reward, product); link.className = "mgr";
          link.textContent = "Купить со скидкой " + money(reward.amountKopecks); link.style.cssText = "display:block;text-align:center;text-decoration:none;margin-top:10px";
          block.append(link);
        }
        row.before(block);
      }
      new MutationObserver(offerReward).observe(content, { childList: true, subtree: true });
      offerReward();
    }).catch(() => {});
})();
