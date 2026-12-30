(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const tg = window.Telegram?.WebApp;
  const money = value => new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 }).format(value / 100);
  const params = new URLSearchParams(location.search);
  const startParam = tg?.initDataUnsafe?.start_param || params.get("tgWebAppStartParam") || "";
  const incomingRef = params.get("ref") || /^quiz_ref_([a-f0-9]{16})$/.exec(startParam)?.[1] || "";
  let ref = /^[a-f0-9]{16}$/.test(incomingRef) ? incomingRef : "";
  try { if (ref) sessionStorage.setItem("honesti-quiz-ref", ref); else ref = sessionStorage.getItem("honesti-quiz-ref") || ""; } catch {}
  $("telegramPlay").href = "https://t.me/HonestiStore_bot?start=" + (ref ? "quiz_ref_" + ref : "quiz");
  let state, shownQuestion, imageReady = false, answering = false, selectedChoice = null, checkedReward = null;

  async function api(url, body) {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Telegram-Init-Data": tg?.initData || "", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || "Не удалось выполнить запрос."), { status: response.status });
    return data;
  }

  function message(text = "") { $("status").textContent = text; }
  function referralLink() {
    return state?.referralCode ? "https://t.me/HonestiStore_bot?start=quiz_ref_" + state.referralCode : $("telegramPlay").href;
  }
  function share(text) {
    const url = "https://t.me/share/url?" + new URLSearchParams({ url: referralLink(), text });
    if (tg?.openTelegramLink) tg.openTelegramLink(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  }
  function appendText(tag, text, parent, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text;
    parent.append(node);
    return node;
  }

  function showRewardPolicy() {
    const policy = state.rewardPolicy;
    $("rewardPromise").hidden = !policy?.enabled || policy.trigger === "referral";
    $("referralReward").hidden = !policy?.enabled || policy.trigger !== "referral";
    let text = "";
    if (policy?.enabled) {
      const trigger = policy.trigger === "perfect" ? "За результат 10 из 10" : policy.trigger === "first_finish" ? "За первое полное прохождение" : "За каждого друга, который впервые закончил игру";
      text = trigger + " — скидка " + money(policy.amountKopecks) + " на заказ от " + money(policy.minOrderKopecks) + ".";
      if (policy.trigger !== "referral") text += " Один раз на пользователя.";
      $(policy.trigger === "referral" ? "referralReward" : "rewardPromise").textContent = text;
    }
    $("rewardRules").textContent = text ? text + " Скидка применяется при покупке через менеджера; код привязан к вашему Telegram ID. С другими скидками за игру не суммируется." : "";
  }

  function showRewards() {
    const rewards = state.rewards || [];
    $("rewards").hidden = rewards.length === 0;
    $("rewardList").replaceChildren();
    for (const reward of rewards) {
      const block = document.createElement("div");
      block.className = "reward-item" + (reward.status === "used" ? " used" : "");
      appendText("strong", "−" + money(reward.amountKopecks), block);
      appendText("code", reward.code, block);
      appendText("p", "Заказ от " + money(reward.minOrderKopecks) + " · " + (reward.status === "used" ? "Использована" : "Доступна"), block);
      if (reward.status === "active") {
        const link = appendText("a", "Выбрать товар со скидкой →", block, "secondary");
        link.href = "/shop.html?quizReward=" + encodeURIComponent(reward.code);
        const manager = appendText("a", "Написать менеджеру", block, "secondary");
        manager.href = "https://t.me/honestitg?text=" + encodeURIComponent("Здравствуйте! Хочу использовать скидку " + money(reward.amountKopecks) + " за 10/10 в «Угадай скин». Код: " + reward.code + ". Заказ от " + money(reward.minOrderKopecks) + ".");
      }
      $("rewardList").append(block);
    }
  }

  function applyState(next, render = true) {
    state = next;
    $("totalPoints").textContent = state.points;
    $("streak").textContent = state.streak;
    $("friendCount").textContent = state.qualifiedFriends;
    $("friends").hidden = !state.referralCode;
    $("inviteLink").value = referralLink();
    $("adminButton").hidden = !state.canManage;
    if (!state.canManage) { $("admin").hidden = true; $("admin").open = false; }
    if (state.canManage) {
      $("gameMode").value = state.mode;
      $("gameMode").disabled = Boolean(state.modeLocked);
      if (location.hash === "#admin") { $("admin").hidden = false; $("admin").open = true; }
    }
    $("login").hidden = true;
    showRewardPolicy(); showRewards();
    if (render) renderState();
  }

  function renderState() {
    document.body.classList.remove("is-playing", "has-result");
    $("lobby").hidden = false; $("game").hidden = true; $("result").hidden = true;
    $("start").disabled = false;
    $("challengeNotice").hidden = state.challengeScore === null;
    if (state.challengeScore !== null) $("challengeNotice").textContent = "Тебе бросили вызов: " + state.challengeScore + " из 10. Сможешь больше?";
    if (state.mode !== "quiz") {
      $("lobbyTitle").textContent = "Открыть основную игру";
      $("start").textContent = "Перейти к игре →";
      return;
    }
    if (state.run?.state === "completed") { showResult(); return; }
    if (state.run?.state === "playing") { showQuestion(); return; }
    $("lobbyTitle").textContent = "Твоя подборка на сегодня";
    $("start").textContent = "Начать игру →";
  }

  function enableChoices() {
    for (const button of $("choices").children) button.disabled = !imageReady || answering || selectedChoice !== null;
  }

  function showQuestion() {
    shownQuestion = state.run.question;
    if (!shownQuestion) return;
    document.body.classList.add("is-playing");
    $("lobby").hidden = true; $("game").hidden = false; $("result").hidden = true;
    $("questionNumber").textContent = "Задание " + (shownQuestion.index + 1) + " / " + shownQuestion.total;
    $("questionMode").textContent = shownQuestion.mode === "silhouette" ? "Силуэт" : "Фрагмент";
    $("questionTitle").textContent = shownQuestion.mode === "silhouette" ? "Чей это силуэт?" : "Узнаешь по фрагменту?";
    $("progress").replaceChildren(...Array.from({ length: shownQuestion.total }, (_, index) => {
      const part = document.createElement("span"); if (index < shownQuestion.index) part.className = "done"; return part;
    }));
    $("picture").className = "picture " + shownQuestion.mode;
    $("feedback").textContent = ""; $("feedback").className = "feedback"; $("next").hidden = true;
    $("retryImage").hidden = true; $("choices").replaceChildren();
    imageReady = false; answering = false; selectedChoice = null;
    for (const choice of shownQuestion.choices) {
      const button = document.createElement("button");
      button.className = "choice"; button.type = "button"; button.dataset.choice = choice.id; button.disabled = true;
      appendText("span", choice.name, button);
      if (choice.nameEn !== choice.name) appendText("small", choice.nameEn, button);
      button.onclick = () => answer(choice.id);
      $("choices").append(button);
    }
    const image = $("skinImage");
    image.onload = () => { imageReady = true; $("retryImage").hidden = true; enableChoices(); };
    image.onerror = () => { imageReady = false; $("retryImage").hidden = false; message("Изображение не загрузилось. Повторите загрузку — ответ пока не засчитан."); enableChoices(); };
    image.src = shownQuestion.image;
    $("questionTitle").focus({ preventScroll: true });
  }

  async function answer(choiceId) {
    if (answering || !imageReady || selectedChoice !== null) return;
    answering = true; enableChoices(); message();
    try {
      const next = await api("/api/quiz/answer", { runId: state.run.id, index: shownQuestion.index, choiceId });
      applyState(next, false);
      selectedChoice = choiceId;
      const feedback = next.feedback;
      $("picture").classList.add("revealed");
      for (const button of $("choices").children) {
        const id = Number(button.dataset.choice);
        if (id === feedback.correctChoice) button.classList.add("correct");
        else if (id === choiceId) button.classList.add("wrong");
      }
      $("feedback").textContent = feedback.correct ? "Верно! Это " + feedback.name + "." : "Это " + feedback.name + ". Запомним к следующей игре.";
      $("feedback").classList.toggle("incorrect", !feedback.correct);
      $("next").textContent = next.run.state === "completed" ? "Посмотреть результат →" : "Следующий скин →";
      $("next").hidden = false;
    } catch (error) {
      message(error.message);
      if (error.status === 409 || error.status === 410) await load();
    } finally { answering = false; enableChoices(); }
  }

  function showResult() {
    const result = state.run.result;
    document.body.classList.remove("is-playing"); document.body.classList.add("has-result");
    $("lobby").hidden = true; $("game").hidden = true; $("result").hidden = false;
    $("score").textContent = result.score;
    $("resultTitle").textContent = result.score === 10 ? "Все скины узнаны!" : result.score >= 7 ? "Ты знаешь Fortnite" : "Продолжим завтра?";
    $("resultPoints").textContent = "+" + result.points + " игровых очков · серия " + state.streak + " дн." +
      (result.score === result.total ? " · Дополнительная бесплатная прокрутка начислена" : "");
    $("resultDots").replaceChildren(...result.skins.map(skin => { const dot = document.createElement("span"); if (skin.correct) dot.className = "correct"; return dot; }));
    $("answerList").replaceChildren();
    for (const skin of result.skins) {
      const row = document.createElement("li");
      appendText("span", (skin.correct ? "✓ " : "· ") + skin.name, row);
      const link = appendText("a", "Поиск в магазине ↗", row);
      link.href = "/shop.html?search=" + encodeURIComponent(skin.nameEn || skin.name);
      $("answerList").append(row);
    }
    updateCountdown();
    $("resultTitle").focus({ preventScroll: true });
  }

  function updateCountdown() {
    if (!state?.nextAt) return;
    const seconds = Math.max(0, Math.ceil((state.nextAt - Date.now()) / 1000));
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
    $("nextDay").textContent = seconds ? "Новая подборка через " + hours + " ч " + minutes + " мин" : "Новая подборка уже доступна. Обновите игру.";
  }

  async function load() {
    try {
      const next = await api("/api/quiz/status?ref=" + encodeURIComponent(ref));
      applyState(next); message();
    } catch (error) {
      $("start").disabled = true;
      if (error.status === 401) { $("login").hidden = false; $("lobby").hidden = true; message(); }
      else { message(error.message); $("start").disabled = false; $("start").textContent = "Повторить загрузку"; }
    }
  }

  $("start").onclick = async () => {
    if (!state) return load();
    if (state.mode !== "quiz") { location.assign("/roulette.html"); return; }
    $("start").disabled = true; message("Готовим сегодняшние скины…");
    try { applyState(await api("/api/quiz/start", { ref })); message(); }
    catch (error) { message(error.message); $("start").disabled = false; }
  };
  $("next").onclick = () => { renderState(); $(state.run.state === "completed" ? "result" : "game").scrollIntoView({ block: "start", behavior: "instant" }); };
  $("retryImage").onclick = () => { message(); $("skinImage").src = shownQuestion.image + (shownQuestion.image.includes("?") ? "&" : "?") + "retry=" + Date.now(); };
  $("invite").onclick = () => share("Узнаешь скины Fortnite по силуэту? Пройди 10 заданий и сравним результат.");
  $("shareResult").onclick = () => share("Я узнал " + state.run.result.score + " из 10 скинов Fortnite. Сможешь больше? Сегодняшняя подборка в HonestiStore:");
  $("copyInvite").onclick = async () => {
    try { await navigator.clipboard.writeText(referralLink()); message("Ссылка скопирована."); }
    catch { $("inviteLink").hidden = false; $("inviteLink").select(); message("Скопируйте выделенную ссылку."); }
  };
  $("downloadCard").onclick = () => {
    const result = state.run.result, canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 1350;
    const ctx = canvas.getContext("2d");
    const background = ctx.createLinearGradient(0, 0, 1080, 1350);
    background.addColorStop(0, "#214c43"); background.addColorStop(1, "#091a26"); ctx.fillStyle = background; ctx.fillRect(0, 0, 1080, 1350);
    ctx.strokeStyle = "#618a77"; ctx.lineWidth = 2; ctx.strokeRect(48, 48, 984, 1254);
    ctx.fillStyle = "#d1f8df"; ctx.font = "bold 38px Onest, sans-serif"; ctx.fillText("✳ HonestiStore", 90, 135);
    ctx.font = "bold 88px Onest, sans-serif"; ctx.fillText("УГАДАЙ СКИН", 85, 315);
    ctx.fillStyle = "#b4cfc4"; ctx.font = "30px Onest, sans-serif"; ctx.fillText("FORTNITE · " + result.day, 90, 385);
    ctx.fillStyle = "#d1f8df"; ctx.font = "bold 330px Onest, sans-serif"; ctx.fillText(String(result.score), 75, 760);
    ctx.fillStyle = "#abc4bd"; ctx.font = "80px Onest, sans-serif"; ctx.fillText("из 10", result.score === 10 ? 535 : 340, 747);
    result.skins.forEach((skin, index) => { ctx.fillStyle = skin.correct ? "#c6f8dd" : "#61716c"; ctx.beginPath(); ctx.arc(110 + index * 92, 875, 22, 0, Math.PI * 2); ctx.fill(); });
    ctx.fillStyle = "#eefaf3"; ctx.font = "bold 48px Onest, sans-serif"; ctx.fillText("А сколько узнаешь ты?", 90, 1020);
    ctx.fillStyle = "#b4cfc4"; ctx.font = "30px Onest, sans-serif"; ctx.fillText("Бесплатная игра в @HonestiStore_bot", 90, 1090);
    ctx.font = "22px Onest, sans-serif"; ctx.fillText(referralLink().replace("https://", ""), 90, 1190, 890);
    const link = document.createElement("a"); link.href = canvas.toDataURL("image/png"); link.download = "honesti-fortnite-" + result.day + ".png"; link.click();
    message("Карточка готова. Кнопка «Бросить вызов другу» отправляет текст и вашу ссылку.");
  };

  $("loginStart").onclick = async () => {
    $("loginStart").disabled = true;
    try { const data = await api("/api/browser-login/start", {}); $("loginLink").href = data.botUrl; $("loginForm").hidden = false; message("Откройте бота по ссылке и введите код из его сообщения."); }
    catch (error) { message(error.message); }
    finally { $("loginStart").disabled = false; }
  };
  $("loginForm").onsubmit = async event => {
    event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true;
    try { await api("/api/browser-login/verify", { code: event.currentTarget.elements.code.value }); await load(); }
    catch (error) { message(error.message); } finally { button.disabled = false; }
  };

  $("adminButton").onclick = () => {
    if (!state?.canManage) return;
    const panel = $("admin");
    panel.hidden = false;
    panel.open = !panel.open;
    if (panel.open) { panel.scrollIntoView({ block: "start" }); panel.querySelector("summary").focus({ preventScroll: true }); }
  };
  $("admin").addEventListener("toggle", async () => {
    $("adminButton").setAttribute("aria-expanded", String($("admin").open));
    if (!$("admin").open || !state?.canManage) return;
    try {
      const data = await api("/api/admin/quiz/metrics");
      $("adminMetrics").textContent = "Игроков: " + data.players + " · завершений: " + data.completedGames + " · активных приглашений: " + data.qualifiedFriends + " · скидок выдано: " + data.rewardsIssued + ", использовано: " + data.rewardsUsed;
      const table = document.createElement("table"), header = document.createElement("tr");
      for (const text of ["День", "Начали", "Закончили"]) appendText("th", text, header); table.append(header);
      for (const day of data.days) { const row = document.createElement("tr"); for (const value of [day.day, day.started, day.completed]) appendText("td", value, row); table.append(row); }
      $("adminDays").replaceChildren(table);
      if (state.modeLocked) $("adminStatus").textContent = "Режим задан переменной DAILY_GAME_MODE на сервере. Для переключения здесь её нужно убрать.";
    } catch (error) { $("adminStatus").textContent = error.message; }
  });
  $("modeForm").onsubmit = async event => {
    event.preventDefault();
    try { await api("/api/admin/quiz/mode", { mode: $("gameMode").value }); location.assign("/roulette.html"); }
    catch (error) { $("adminStatus").textContent = error.message; }
  };
  $("rewardCheckForm").onsubmit = async event => {
    event.preventDefault(); checkedReward = null; $("rewardRedeemForm").hidden = true;
    try {
      checkedReward = await api("/api/admin/quiz/rewards/check", { code: $("rewardCode").value });
      $("rewardCheckResult").textContent = "Telegram ID: " + checkedReward.userId + " · скидка " + money(checkedReward.amountKopecks) + " · заказ от " + money(checkedReward.minOrderKopecks) + " · " + (checkedReward.status === "active" ? "доступна" : "уже использована");
      $("rewardBuyer").value = "";
      $("rewardRedeemForm").hidden = checkedReward.status !== "active";
    } catch (error) { $("rewardCheckResult").textContent = error.message; }
  };
  $("rewardRedeemForm").onsubmit = async event => {
    event.preventDefault(); if (!checkedReward) return;
    const button = event.currentTarget.querySelector("button"); button.disabled = true;
    try {
      const amount = $("rewardOrderAmount").value;
      if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) throw Error("Укажите сумму заказа с точностью до копеек.");
      const data = await api("/api/admin/quiz/rewards/redeem", { code: checkedReward.code, buyerId: $("rewardBuyer").value.trim(), orderKopecks: Math.round(Number(amount) * 100), orderRef: $("rewardOrderRef").value.trim() });
      $("adminStatus").textContent = "Скидка использована. Сумма после скидки: " + money(data.finalKopecks) + ".";
      $("rewardRedeemForm").hidden = true; $("rewardCheckResult").textContent += " · использована";
    } catch (error) { $("adminStatus").textContent = error.message; } finally { button.disabled = false; }
  };
  setInterval(updateCountdown, 30000);
  load();
})();
