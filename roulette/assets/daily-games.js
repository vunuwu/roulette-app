(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const tg = window.Telegram?.WebApp;
  let state, currentQuestion, currentTab = "duel", busy = false, imageReady = false, answered = false;
  let stateVersion = 0, activeLoad = 0;
  let editingHunt = null, adminData;
  async function api(url, body) {
    const response = await fetch(url, { method: body === undefined ? "GET" : "POST", cache: "no-store",
      headers: { "X-Telegram-Init-Data": tg?.initData || "", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.error || "Не удалось выполнить запрос."), { status: response.status });
    return data;
  }
  const date = value => new Date(value + "T12:00:00Z").toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  const instant = value => new Date(value).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  function node(tag, text, parent, className) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    parent.append(el);
    return el;
  }
  function ranking(target, entries, admin = false) {
    target.replaceChildren();
    if (!entries.length) { node("p", "Первые результаты появятся после завершения игр.", target, "small"); return; }
    for (const entry of entries) {
      const row = node("div", "", target, "ranking-row");
      node("span", entry.place + ". " + entry.label + (admin ? " · ID " + entry.userId : ""), row);
      node("strong", entry.points + " очков", row);
    }
  }
  function chooseTab(tab) {
    currentTab = tab;
    $("duelPanel").hidden = tab !== "duel";
    $("huntPanel").hidden = tab !== "hunt";
    $("weeklyPanel").hidden = tab !== "duel";
    $("duelTab").setAttribute("aria-pressed", String(tab === "duel"));
    $("huntTab").setAttribute("aria-pressed", String(tab === "hunt"));
  }
  function enableChoices() {
    for (const button of $("choices").children) button.disabled = busy || !imageReady || answered;
  }
  function showQuestion(question) {
    if (currentQuestion?.key === state.duel.id + "/" + question.index) return;
    currentQuestion = { ...question, key: state.duel.id + "/" + question.index };
    imageReady = false; answered = false;
    $("feedback").textContent = "";
    $("nextQuestion").hidden = true;
    $("retryImage").hidden = true;
    $("questionNumber").textContent = "Вопрос " + (question.index + 1) + " из 5";
    $("questionMode").textContent = question.mode === "silhouette" ? "Силуэт" : "Фрагмент";
    $("picture").className = "picture " + question.mode;
    $("choices").replaceChildren();
    for (const option of question.choices) {
      const button = node("button", option.name, $("choices"));
      button.type = "button"; button.dataset.choice = option.id;
      button.onclick = () => submitAnswer(option.id);
    }
    const img = $("skinImage");
    img.onload = () => { imageReady = true; $("retryImage").hidden = true; enableChoices(); };
    img.onerror = () => { imageReady = false; $("retryImage").hidden = false; enableChoices(); };
    img.src = question.image;
    enableChoices();
  }
  const outcomes = { win: "Ты выиграл!", loss: "В этот раз соперник сильнее", draw: "Равный результат" };
  function render() {
    $("content").hidden = false; $("login").hidden = true;
    $("adminLaunch").hidden = !state.canManage;
    $("duelTab").hidden = !state.settings.duels;
    $("huntTab").hidden = !state.settings.hunt;
    if (currentTab === "duel" && !state.settings.duels && state.settings.hunt) chooseTab("hunt");
    if (currentTab === "hunt" && !state.settings.hunt && state.settings.duels) chooseTab("duel");
    if (!state.settings.duels && !state.settings.hunt) {
      $("duelPanel").hidden = true; $("huntPanel").hidden = true; $("weeklyPanel").hidden = true;
      $("status").textContent = "Игры временно выключены.";
    } else chooseTab(currentTab);
    $("duelDay").textContent = date(state.day);
    $("week").textContent = "С " + date(state.week);
    const run = state.duel;
    $("duelLobby").hidden = Boolean(run);
    $("duelGame").hidden = !run || run.completed;
    $("duelResult").hidden = !run?.completed;
    $("startDuel").disabled = busy;
    if (run?.question) showQuestion(run.question);
    if (run?.completed) {
      $("duelScore").textContent = run.score;
      $("duelOutcome").textContent = run.match ? outcomes[run.match.outcome] : "Ждём результат соперника";
      $("opponentResult").textContent = run.match
        ? run.match.opponent + " ответил верно на " + run.match.opponentScore + " из 5. Тебе начислено " + run.match.points + " очков." +
          (run.match.outcome === "win" ? " Ты получил дополнительную бесплатную прокрутку." : "")
        : "Твой результат сохранён. Сравним его с участником, который завершит эту же подборку.";
      $("refreshDuel").hidden = Boolean(run.match);
      $("nextDay").textContent = "Новая дуэль " + instant(state.nextAt);
    }
    ranking($("duelRanking"), state.leaderboard);
    $("duelPrize").hidden = !state.settings.duelPrize;
    $("duelPrize").textContent = state.settings.duelPrize || "";
    $("historyList").replaceChildren();
    for (const entry of state.history || []) node("p", date(entry.day) + " · " + entry.score + "/5 · " +
      (entry.match ? outcomes[entry.match.outcome] + " · +" + entry.match.points : "Соперник не найден"), $("historyList"), "small");
    if (!state.history?.length) node("p", "Здесь будут результаты прошлых дней.", $("historyList"), "small");
    renderHunt();
  }
  function renderHunt() {
    const hunt = state.hunt;
    $("huntEmpty").hidden = Boolean(hunt); $("huntActive").hidden = !hunt;
    $("huntDay").textContent = hunt ? hunt.ended ? "Завершена" : "День " + hunt.day + " / 7" : "";
    if (!hunt) return;
    $("huntTitle").textContent = hunt.title;
    $("huntPrize").textContent = hunt.prize;
    $("huntTiming").textContent = (hunt.ended ? "Завершилась " : "Итоги ") + instant(hunt.endAt);
    $("clues").replaceChildren();
    for (const clue of hunt.clues) node("li", clue, $("clues"));
    $("guessForm").hidden = !hunt.canGuess;
    $("guessNotice").textContent = hunt.ended ? "Все попытки сохранены. Приз выдаёт владелец по итоговому рейтингу." :
      hunt.canGuess ? "Одна попытка на сегодня. Верный ответ откроется в конце охоты." : "Сегодняшняя попытка сохранена. Новая подсказка и попытка появятся завтра.";
    $("huntAttempts").replaceChildren();
    for (const attempt of hunt.attempts) node("p", "День " + attempt.day + " · " + attempt.text, $("huntAttempts"), "small");
    $("huntAnswer").textContent = hunt.ended
      ? "Верный ответ — " + hunt.answer + (hunt.won ? " · Ты в числе победителей и получил дополнительную бесплатную прокрутку." : "")
      : "";
    ranking($("huntRanking"), hunt.leaderboard);
  }
  async function load(silent = false) {
    const version = stateVersion, request = ++activeLoad;
    try {
      const next = await api("/api/games/status");
      if (version !== stateVersion || request !== activeLoad || busy || answered) return;
      state = next;
      $("status").textContent = "";
      if (!busy && !answered) render();
    } catch (error) {
      if (error.status === 401) {
        state = null; $("content").hidden = true; $("login").hidden = false;
        $("adminDialog").close(); $("status").textContent = "";
      } else if (!silent) $("status").textContent = error.message;
    }
  }
  async function submitAnswer(choiceId) {
    if (busy || answered || !imageReady) return;
    busy = true; stateVersion++; enableChoices();
    try {
      const result = await api("/api/games/duel/answer", { runId: state.duel.id, index: currentQuestion.index, choiceId });
      state = result; answered = true;
      $("picture").classList.add("revealed");
      $("feedback").textContent = (result.feedback.correct ? "Верно! " : "Это ") + result.feedback.name;
      for (const button of $("choices").children) {
        if (Number(button.dataset.choice) === result.feedback.correctChoice) button.classList.add("correct");
        else if (Number(button.dataset.choice) === choiceId) button.classList.add("wrong");
      }
      $("nextQuestion").hidden = false;
      $("nextQuestion").textContent = state.duel.completed ? "Показать результат →" : "Следующий вопрос →";
      $("status").textContent = "";
    } catch (error) { $("status").textContent = error.message; }
    finally { busy = false; enableChoices(); }
  }
  $("duelTab").onclick = () => chooseTab("duel");
  $("huntTab").onclick = () => chooseTab("hunt");
  $("nextQuestion").onclick = () => { answered = false; render(); };
  $("retryImage").onclick = () => { $("skinImage").src = currentQuestion.image; };
  $("refreshDuel").onclick = () => load();
  $("startDuel").onclick = async () => {
    if (busy) return;
    busy = true; stateVersion++; $("startDuel").disabled = true;
    try { state = await api("/api/games/duel/start", {}); $("status").textContent = ""; render(); }
    catch (error) { $("status").textContent = error.message; }
    finally { busy = false; $("startDuel").disabled = false; enableChoices(); }
  };
  $("guessForm").onsubmit = async event => {
    event.preventDefault();
    stateVersion++;
    const fields = [...event.currentTarget.elements];
    fields.forEach(field => { field.disabled = true; });
    try { state = await api("/api/games/hunt/guess", { huntId: state.hunt.id, text: $("guessInput").value }); $("status").textContent = ""; render(); }
    catch (error) { $("status").textContent = error.message; }
    finally { fields.forEach(field => { field.disabled = false; }); }
  };
  for (let index = 0; index < 7; index++) {
    const label = node("label", "Подсказка на день " + (index + 1), $("clueFields"));
    const input = node("textarea", "", label);
    input.id = "clue" + index; input.maxLength = 300; input.required = true;
  }
  function resetEditor() {
    editingHunt = null; $("huntForm").reset(); $("editStart").value = adminData.today;
    $("editStart").min = adminData.today; $("cancelEdit").hidden = true; $("huntFormTitle").textContent = "Новая охота";
  }
  function renderAdmin(data) {
    adminData = data;
    $("enableDuels").checked = data.settings.duels;
    $("enableHunt").checked = data.settings.hunt;
    $("editDuelPrize").value = data.settings.duelPrize || "";
    $("adminMetrics").textContent = "Сегодня начали " + data.metrics.duelStarted + ", завершили " + data.metrics.duelFinished + ", ждут соперника " + data.metrics.duelWaiting + ".";
    ranking($("adminDuelRanking"), data.duelRanking, true);
    $("adminHunts").replaceChildren();
    for (const hunt of [...data.hunts].sort((a, b) => b.start.localeCompare(a.start))) {
      const block = node("section", "", $("adminHunts"), "hunt-record");
      node("h3", hunt.title, block);
      node("p", "Начало " + date(hunt.start) + " · участников " + hunt.participants, block);
      node("p", "Приз — " + hunt.prize, block);
      const details = node("details", "", block);
      node("summary", "Ответы, подсказки и результаты", details);
      node("p", "Верные ответы — " + hunt.answers.join(", "), details);
      hunt.clues.forEach((clue, index) => node("p", "День " + (index + 1) + " · " + clue, details));
      ranking(node("div", "", details), hunt.leaderboard, true);
      if (!hunt.participants && hunt.start >= data.today) {
        const button = node("button", "Редактировать", block, "secondary");
        button.onclick = () => {
          editingHunt = hunt.id; $("editTitle").value = hunt.title; $("editPrize").value = hunt.prize;
          $("editStart").value = hunt.start; $("editAnswers").value = hunt.answers.join("\n");
          hunt.clues.forEach((clue, index) => { $("clue" + index).value = clue; });
          $("huntFormTitle").textContent = "Редактирование охоты"; $("cancelEdit").hidden = false;
          $("editTitle").focus();
        };
      }
    }
    if (!editingHunt) resetEditor();
  }
  async function adminAction(form, endpoint, body) {
    const buttons = [...form.querySelectorAll("button")];
    buttons.forEach(button => { button.disabled = true; });
    try {
      renderAdmin(await api(endpoint, body)); $("adminStatus").textContent = "Сохранено.";
      await load(true);
      return true;
    } catch (error) { $("adminStatus").textContent = error.message; return false; }
    finally { buttons.forEach(button => { button.disabled = false; }); }
  }
  $("adminLaunch").onclick = async () => {
    if (!state?.canManage) return;
    $("adminDialog").showModal(); $("adminStatus").textContent = "Загрузка…";
    try {
      renderAdmin(await api("/api/admin/games/status"));
      const mode = await api("/api/quiz/status");
      $("gameMode").value = mode.mode; $("gameMode").disabled = mode.modeLocked; $("saveMode").disabled = mode.modeLocked;
      $("modeNotice").textContent = mode.modeLocked ? "Режим задан переменной DAILY_GAME_MODE на сервере." : "";
      $("adminStatus").textContent = "";
    } catch (error) { $("adminStatus").textContent = error.message; }
  };
  $("adminClose").onclick = () => $("adminDialog").close();
  $("settingsForm").onsubmit = event => {
    event.preventDefault();
    void adminAction(event.currentTarget, "/api/admin/games/settings", {
      duels: $("enableDuels").checked, hunt: $("enableHunt").checked, duelPrize: $("editDuelPrize").value
    });
  };
  $("huntForm").onsubmit = async event => {
    event.preventDefault();
    if (await adminAction(event.currentTarget, "/api/admin/games/hunt", { id: editingHunt, title: $("editTitle").value,
      prize: $("editPrize").value, start: $("editStart").value, answers: $("editAnswers").value.split("\n").filter(Boolean),
      clues: Array.from({ length: 7 }, (_, index) => $("clue" + index).value) })) resetEditor();
  };
  $("cancelEdit").onclick = resetEditor;
  $("modeForm").onsubmit = async event => {
    event.preventDefault(); $("saveMode").disabled = true;
    try { await api("/api/admin/quiz/mode", { mode: $("gameMode").value }); $("adminStatus").textContent = "Основная игра сохранена."; }
    catch (error) { $("adminStatus").textContent = error.message; }
    finally { $("saveMode").disabled = false; }
  };
  $("loginStart").onclick = async () => {
    try { const data = await api("/api/browser-login/start", {}); $("loginLink").href = data.botUrl; $("loginForm").hidden = false; }
    catch (error) { $("status").textContent = error.message; }
  };
  $("loginForm").onsubmit = async event => {
    event.preventDefault();
    try { await api("/api/browser-login/verify", { code: event.currentTarget.elements.code.value }); await load(); }
    catch (error) { $("status").textContent = error.message; }
  };
  tg?.ready(); tg?.expand();
  void load();
  setInterval(() => {
    if (state && !document.hidden && !busy && !answered && !$("adminDialog").open && (!state.duel || state.duel.completed)) void load(true);
  }, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !busy && !answered) void load(true); });
})();
