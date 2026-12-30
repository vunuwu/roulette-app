"use strict";

const { randomUUID } = require("node:crypto");
const DAY = 86400000;
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
const normalized = value => value.normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/g, "е")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function createDailyGames({ getState, commitState, questionsFor, onDuelWin = () => {}, now = Date.now, timezoneHours = 3 }) {
  const dayAt = timestamp => new Date(timestamp + timezoneHours * 3600000).toISOString().slice(0, 10);
  const dayStart = day => Date.parse(day + "T00:00:00Z") - timezoneHours * 3600000;
  const today = () => dayAt(now());
  const week = () => {
    const date = new Date(today() + "T00:00:00Z");
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return date.toISOString().slice(0, 10);
  };
  const read = () => getState() || {};
  function mutate(change) {
    const state = structuredClone(read());
    state.settings ||= { duels: true, hunt: true };
    state.days ||= {};
    state.hunts ||= [];
    change(state);
    commitState(state);
  }
  function enabled(key) { return read().settings?.[key] !== false; }
  const alias = run => "Игрок " + run.id.slice(0, 5).toUpperCase();
  function rankRows(entries) {
    const sorted = entries.sort((a, b) => b.points - a.points || a.label.localeCompare(b.label));
    let place = 0;
    return sorted.map((row, index) => {
      if (!index || row.points !== sorted[index - 1].points) place = index + 1;
      return { ...row, place };
    });
  }
  function duelRanking(admin = false) {
    const players = new Map();
    for (const [day, data] of Object.entries(read().days || {})) {
      if (day < week() || day > today()) continue;
      for (const [id, run] of Object.entries(data.runs)) {
        if (!run.match) continue;
        const player = players.get(id) || { userId: id, label: alias(run), points: 0, wins: 0, draws: 0, played: 0 };
        player.points += run.match.points;
        player.played++;
        if (run.match.outcome === "win") player.wins++;
        if (run.match.outcome === "draw") player.draws++;
        players.set(id, player);
      }
    }
    return rankRows([...players.values()]).slice(0, admin ? 500 : 20).map(({ userId, ...row }) => admin ? { userId, ...row } : row);
  }
  function publicRun(id) {
    const date = read().days?.[today()], run = date?.runs[String(id)];
    if (!run) return null;
    const q = date.questions[run.answers.length];
    return {
      id: run.id, answered: run.answers.length, score: run.score, completed: Boolean(run.completedAt),
      match: run.match || null,
      question: q && !run.completedAt ? {
        index: run.answers.length, total: 5, image: q.image, mode: q.mode,
        choices: q.options.map((option, index) => ({ id: index, name: option.name, nameEn: option.nameEn }))
      } : null
    };
  }
  function huntRank(hunt, admin = false) {
    const ended = now() >= dayStart(hunt.start) + 7 * DAY;
    return rankRows(Object.entries(hunt.entries || {}).map(([userId, entry]) => {
      const attempts = Object.entries(entry.attempts);
      const hit = attempts.find(([, attempt]) => hunt.answers.includes(normalized(attempt.text)));
      return { userId, label: entry.label, points: attempts.length * 10 + ((ended || admin) && hit ? 100 + (6 - Number(hit[0])) * 10 : 0),
        attempts: attempts.length, ...(admin || ended ? { solved: Boolean(hit) } : {}) };
    })).slice(0, admin ? 500 : 20).map(({ userId, ...row }) => admin ? { userId, ...row } : row);
  }
  function publicHunt(hunt, id) {
    if (!hunt) return null;
    const index = Math.floor((now() - dayStart(hunt.start)) / DAY);
    if (index < 0) return null;
    const ended = index >= 7;
    const attempts = hunt.entries?.[String(id)]?.attempts || {};
    const pointsFor = entry => {
      const rows = Object.entries(entry?.attempts || {});
      const hit = rows.find(([day, attempt]) => hunt.answers.includes(normalized(attempt.text)));
      return { points: rows.length * 10 + (ended && hit ? 100 + (6 - Number(hit[0])) * 10 : 0), solved: Boolean(hit) };
    };
    const ownResult = pointsFor(hunt.entries?.[String(id)] || {});
    const winningPoints = Math.max(0, ...Object.values(hunt.entries || {}).map(entry => pointsFor(entry).points));
    return {
      id: hunt.id, title: hunt.title, prize: hunt.prize, start: hunt.start,
      endAt: dayStart(hunt.start) + 7 * DAY, day: Math.min(index + 1, 7), ended,
      clues: hunt.clues.slice(0, Math.min(index + 1, 7)),
      attempts: Object.entries(attempts).map(([day, attempt]) => ({ day: Number(day) + 1, text: attempt.text })),
      won: ended && ownResult.solved && ownResult.points === winningPoints,
      canGuess: !ended && !attempts[index], leaderboard: huntRank(hunt),
      ...(ended ? { answer: hunt.answers[0] } : {})
    };
  }
  function status(id) {
    const hunts = (read().hunts || []).filter(h => h.start <= today()).sort((a, b) => b.start.localeCompare(a.start));
    return {
      day: today(), week: week(), nextAt: dayStart(today()) + DAY,
      settings: read().settings || { duels: true, hunt: true },
      duel: enabled("duels") ? publicRun(id) : null, leaderboard: enabled("duels") ? duelRanking() : [],
      history: Object.entries(read().days || {}).filter(([day, data]) => day < today() && data.runs[String(id)]?.completedAt)
        .sort(([a], [b]) => b.localeCompare(a)).slice(0, 7).map(([day, data]) => ({
          day, score: data.runs[String(id)].score, match: data.runs[String(id)].match || null
        })),
      hunt: enabled("hunt") ? publicHunt(hunts[0], id) : null
    };
  }
  async function startDuel(id) {
    if (!enabled("duels")) fail(409, "Дуэли временно выключены.");
    id = String(id);
    const day = today();
    if (read().days?.[day]?.runs[id]) return status(id);
    const questions = read().days?.[day]?.questions || (await questionsFor("duel-" + day)).slice(0, 5);
    if (today() !== day) return startDuel(id);
    if (!enabled("duels")) fail(409, "Дуэли временно выключены.");
    mutate(state => {
      state.days[day] ||= { questions, runs: {} };
      state.days[day].runs[id] ||= { id: randomUUID(), answers: [], score: 0, startedAt: now() };
    });
    return status(id);
  }
  function answerDuel(id, body) {
    if (!enabled("duels")) fail(409, "Дуэли временно выключены.");
    id = String(id);
    const day = today(), run = read().days?.[day]?.runs[id];
    if (!run || run.id !== body.runId) fail(409, "Откройте сегодняшнюю дуэль.");
    if (!Number.isInteger(body.index) || body.index < 0 || body.index >= 5 ||
        !Number.isInteger(body.choiceId) || body.choiceId < 0 || body.choiceId > 3) fail(400, "Выберите вариант ответа.");
    if (body.index < run.answers.length) {
      if (run.answers[body.index].choiceId !== body.choiceId) fail(409, "Ответ уже сохранён.");
      if (run.match?.outcome === "win") onDuelWin(id, day + ":" + run.id);
      return { ...status(id), feedback: run.answers[body.index] };
    }
    if (body.index !== run.answers.length || run.completedAt) fail(409, "Ответьте на текущее задание.");
    let feedback;
    const winners = [];
    mutate(state => {
      const date = state.days[day], attempt = date.runs[id], question = date.questions[body.index];
      const correctChoice = question.options.findIndex(option => option.id === question.answerId);
      feedback = { choiceId: body.choiceId, correct: body.choiceId === correctChoice, name: question.options[correctChoice].name, correctChoice };
      attempt.answers.push(feedback);
      if (feedback.correct) attempt.score++;
      if (attempt.answers.length === 5) {
        attempt.completedAt = now();
        const opponent = Object.entries(date.runs).find(([otherId, other]) => otherId !== id && other.completedAt && !other.match);
        if (opponent) {
          const other = opponent[1], delta = attempt.score - other.score;
          const result = (mine, theirs, diff) => ({ outcome: diff > 0 ? "win" : diff < 0 ? "loss" : "draw",
            score: mine.score, opponentScore: theirs.score, opponent: alias(theirs), points: diff > 0 ? 30 : diff < 0 ? 10 : 20 });
          attempt.match = result(attempt, other, delta);
          other.match = result(other, attempt, -delta);
          if (delta > 0) winners.push({ id, runId: attempt.id });
          if (delta < 0) winners.push({ id: opponent[0], runId: other.id });
        }
      }
    });
    for (const winner of winners) onDuelWin(winner.id, day + ":" + winner.runId);
    return { ...status(id), feedback };
  }
  function guess(id, body) {
    if (!enabled("hunt")) fail(409, "Охота временно выключена.");
    const hunt = read().hunts?.find(h => h.id === body.huntId);
    if (!hunt) fail(404, "Охота не найдена.");
    const day = Math.floor((now() - dayStart(hunt.start)) / DAY);
    if (day < 0 || day > 6) fail(409, "Охота ещё не началась или уже завершена.");
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!normalized(text) || text.length > 150) fail(400, "Введите ответ длиной до 150 символов.");
    const old = hunt.entries?.[String(id)]?.attempts[day];
    if (old) {
      if (normalized(old.text) === normalized(text)) return status(id);
      fail(409, "Сегодняшняя попытка уже сохранена.");
    }
    mutate(state => {
      const current = state.hunts.find(h => h.id === body.huntId);
      current.entries ||= {};
      current.entries[String(id)] ||= { label: "Игрок " + randomUUID().slice(0, 5).toUpperCase(), attempts: {} };
      current.entries[String(id)].attempts[day] = { text, at: now() };
    });
    return status(id);
  }
  function adminStatus() {
    return { settings: read().settings || { duels: true, hunt: true }, duelRanking: duelRanking(true),
      today: today(), metrics: { duelStarted: Object.keys(read().days?.[today()]?.runs || {}).length,
        duelFinished: Object.values(read().days?.[today()]?.runs || {}).filter(run => run.completedAt).length,
        duelWaiting: Object.values(read().days?.[today()]?.runs || {}).filter(run => run.completedAt && !run.match).length },
      hunts: (read().hunts || []).map(h => ({ ...h, entries: undefined, leaderboard: huntRank(h, true),
        participants: Object.keys(h.entries || {}).length })) };
  }
  function settings(body) {
    if (typeof body.duels !== "boolean" || typeof body.hunt !== "boolean") fail(400, "Укажите доступность двух игр.");
    const duelPrize = body.duelPrize === undefined ? read().settings?.duelPrize || "" : String(body.duelPrize).trim();
    if (duelPrize.length > 500) fail(400, "Описание призов дуэли — до 500 символов.");
    mutate(state => { state.settings = { duels: body.duels, hunt: body.hunt, duelPrize }; });
    return adminStatus();
  }
  function saveHunt(body) {
    const title = String(body.title || "").trim(), prize = String(body.prize || "").trim();
    const answers = Array.isArray(body.answers) ? body.answers.map(a => normalized(String(a))).filter(Boolean) : [];
    if (!title || title.length > 100 || !prize || prize.length > 500 || !answers.length ||
        answers.length > 10 || answers.some(a => a.length > 150) ||
        !Array.isArray(body.clues) || body.clues.length !== 7 || body.clues.some(c => typeof c !== "string" || !c.trim() || c.length > 300))
      fail(400, "Заполните название, приз, ответы и семь подсказок.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.start || "") || !Number.isFinite(dayStart(body.start)) ||
        dayAt(dayStart(body.start)) !== body.start || body.start < today()) fail(400, "Выберите дату начала от сегодняшнего дня.");
    const existing = read().hunts?.find(h => h.id === body.id);
    if (body.id && !existing) fail(404, "Охота не найдена.");
    if (existing && (Object.keys(existing.entries || {}).length || existing.start < today())) fail(409, "Начавшуюся охоту с ответами редактировать нельзя.");
    if ((read().hunts || []).some(h => h.id !== body.id && Math.abs(dayStart(h.start) - dayStart(body.start)) < 7 * DAY))
      fail(409, "На эти даты уже запланирована охота.");
    mutate(state => {
      const data = { id: existing?.id || randomUUID(), title, prize, start: body.start, answers: [...new Set(answers)],
        clues: body.clues.map(c => c.trim()), entries: {}, createdAt: existing?.createdAt || now() };
      if (existing) state.hunts[state.hunts.findIndex(h => h.id === existing.id)] = data;
      else state.hunts.push(data);
    });
    return adminStatus();
  }
  return { status, startDuel, answerDuel, guess, adminStatus, settings, saveHunt };
}

module.exports = { createDailyGames };
