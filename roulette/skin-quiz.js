"use strict";

const { randomBytes, randomUUID } = require("crypto");
const DAY_MS = 86400000;
const QUESTION_COUNT = 10;
const POPULAR = new Set([
  "peely", "fishstick", "red knight", "black knight", "skull trooper", "ghoul trooper",
  "renegade raider", "raven", "drift", "midas", "meowscles", "lynx", "omega", "the reaper",
  "john wick", "aura", "crystal", "marshmello", "travis scott", "galaxy", "ikonik",
  "sparkle specialist", "elite agent", "brite bomber", "cuddle team leader", "raptor",
  "calamity", "ragnarok", "the ice king", "the visitor", "the scientist", "agent peely",
  "deadpool", "lara croft", "spider-man", "darth vader", "goku", "naruto uzumaki"
]);

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function shuffled(values, random) {
  const copy = values.slice();
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

function dailyRandom(day) {
  let seed = 2166136261;
  for (const char of "honesti-quiz-v1:" + day) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
}

function createSkinQuiz({ getState, commitState, fetchCatalog = fetch, now = Date.now, timezoneHours = 3, rewardPolicy = () => ({ enabled: false }) }) {
  let catalog, catalogAt = 0, catalogRequest;
  const state = () => getState() || { players: {}, days: {} };
  const dayKey = timestamp => new Date(timestamp + timezoneHours * 3600000).toISOString().slice(0, 10);
  const nextDayAt = day => Date.parse(day + "T00:00:00Z") + DAY_MS - timezoneHours * 3600000;

  function mutate(change) {
    const next = structuredClone(state());
    next.players ||= {};
    next.days ||= {};
    const result = change(next);
    commitState(next);
    return result;
  }

  async function loadCatalog() {
    if (catalog && now() - catalogAt < DAY_MS) return catalog;
    if (!catalogRequest) catalogRequest = (async () => {
      const results = await Promise.allSettled(["ru", "en"].map(async language => {
        const response = await fetchCatalog("https://fortnite-api.com/v2/cosmetics/br?language=" + language, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error("Cosmetics HTTP " + response.status);
        const data = await response.json();
        if (!Array.isArray(data.data)) throw Error("Invalid cosmetics catalog");
        return data.data;
      }));
      const localized = results.map(result => new Map((result.status === "fulfilled" ? result.value : [])
        .filter(item => typeof item?.id === "string" && item.type?.value === "outfit")
        .map(item => [item.id.toLowerCase(), item])));
      const ids = new Set([...localized[0].keys(), ...localized[1].keys()]);
      const names = new Set();
      const pool = [];
      for (const id of ids) {
        const ru = localized[0].get(id), en = localized[1].get(id);
        const name = ru?.name || en?.name;
        const nameEn = en?.name || name;
        const image = ru?.images?.icon || en?.images?.icon || ru?.images?.smallIcon || en?.images?.smallIcon;
        if (!name || !nameEn || names.has(nameEn.toLowerCase()) || typeof image !== "string" || !image.startsWith("https://")) continue;
        names.add(nameEn.toLowerCase());
        pool.push({ id, name, nameEn, image });
      }
      const popular = pool.filter(item => POPULAR.has(item.nameEn.toLowerCase()));
      const selected = (popular.length >= 20 ? popular : pool).sort((a, b) => a.id.localeCompare(b.id));
      if (selected.length < QUESTION_COUNT) {
        if (catalog) return catalog;
        fail(503, "Не удалось загрузить скины. Попробуйте ещё раз чуть позже.");
      }
      catalog = selected;
      catalogAt = now();
      return catalog;
    })().finally(() => { catalogRequest = null; });
    return catalogRequest;
  }

  async function questionsFor(day) {
    if (state().days?.[day]) return state().days[day];
    const pool = await loadCatalog();
    const random = dailyRandom(day);
    return shuffled(pool, random).slice(0, QUESTION_COUNT).map((answer, index) => ({
      mode: index % 2 ? "fragment" : "silhouette",
      answerId: answer.id,
      image: answer.image,
      options: shuffled([answer, ...shuffled(pool.filter(item => item.id !== answer.id && item.name !== answer.name), random).slice(0, 3)], random)
        .map(({ id, name, nameEn }) => ({ id, name, nameEn }))
    }));
  }

  function publicQuestion(run, stored) {
    const question = stored.days[run.day]?.[run.answers.length];
    if (!question) return null;
    return {
      index: run.answers.length, total: QUESTION_COUNT, mode: question.mode, image: question.image,
      choices: question.options.map(({ name, nameEn }, index) => ({ id: index, name, nameEn }))
    };
  }

  function publicRewards(player) {
    return (player?.rewards || []).map(({ code, amountKopecks, minOrderKopecks, status, issuedAt, usedAt }) => ({ code, amountKopecks, minOrderKopecks, status, issuedAt, usedAt }));
  }

  function summary(run, stored) {
    if (!run?.completedAt) return null;
    return {
      day: run.day, score: run.score, total: QUESTION_COUNT, points: run.score * 10,
      completedAt: run.completedAt,
      skins: stored.days[run.day].map((question, index) => {
        const answer = question.options.find(option => option.id === question.answerId);
        return { ...answer, correct: run.answers[index].correct };
      })
    };
  }

  function policyInfo() {
    const policy = rewardPolicy();
    return policy.enabled ? { enabled: true, amountKopecks: policy.amountKopecks, minOrderKopecks: policy.minOrderKopecks, trigger: policy.trigger } : { enabled: false };
  }

  function status(id, ref) {
    const stored = state(), player = stored.players?.[String(id)], day = dayKey(now());
    const run = player?.runs?.[day];
    const challenger = /^[a-f0-9]{16}$/.test(ref || "")
      ? Object.values(stored.players || {}).find(candidate => candidate.code === ref) : null;
    return {
      day, nextAt: nextDayAt(day), total: QUESTION_COUNT, referralCode: player?.code || null,
      points: player?.points || 0,
      streak: [day, dayKey(now() - DAY_MS)].includes(player?.lastCompletedDay) ? player.streak || 0 : 0,
      gamesPlayed: player?.gamesPlayed || 0,
      qualifiedFriends: player?.qualifiedFriends || 0, rewardPolicy: policyInfo(), rewards: publicRewards(player),
      challengeScore: challenger?.runs?.[day]?.completedAt ? challenger.runs[day].score : null,
      run: run ? { id: run.id, state: run.completedAt ? "completed" : "playing", answered: run.answers.length,
        question: run.completedAt ? null : publicQuestion(run, stored), result: summary(run, stored) } : null
    };
  }

  async function start(id, ref) {
    id = String(id);
    const day = dayKey(now());
    if (state().players?.[id]?.runs?.[day]) return status(id, ref);
    const questions = await questionsFor(day);
    if (dayKey(now()) !== day) return start(id, ref);
    mutate(stored => {
      stored.days[day] ||= questions;
      let player = stored.players[id];
      if (!player) {
        const inviter = /^[a-f0-9]{16}$/.test(ref || "")
          ? Object.entries(stored.players).find(([other, candidate]) => other !== id && candidate.code === ref) : null;
        let code;
        do { code = randomBytes(8).toString("hex"); } while (Object.values(stored.players).some(candidate => candidate.code === code));
        player = stored.players[id] = { code, points: 0, streak: 0, gamesPlayed: 0, qualifiedFriends: 0, referrer: inviter?.[0] || null, runs: {}, rewards: [], joinedAt: now() };
      }
      player.runs[day] ||= { id: randomUUID(), day, startedAt: now(), answers: [], score: 0 };
      const cutoff = dayKey(now() - 14 * DAY_MS);
      for (const other of Object.values(stored.players)) for (const key of Object.keys(other.runs)) if (key < cutoff) delete other.runs[key];
      for (const key of Object.keys(stored.days)) if (key < cutoff) delete stored.days[key];
    });
    return status(id, ref);
  }

  function issueReward(player, reason) {
    const policy = rewardPolicy();
    if (!policy.enabled || policy.trigger !== reason) return;
    player.rewards ||= [];
    if (reason !== "referral" && player.rewards.some(reward => reward.reason === reason)) return;
    player.rewards.push({ code: "QUIZ-" + randomBytes(6).toString("hex").toUpperCase(), amountKopecks: policy.amountKopecks,
      minOrderKopecks: policy.minOrderKopecks, reason, status: "active", issuedAt: now() });
  }

  function answer(id, body) {
    id = String(id);
    const day = dayKey(now()), stored = state(), player = stored.players?.[id], run = player?.runs?.[day];
    if (!run || run.id !== body?.runId) fail(409, "Подборка изменилась. Откройте игру заново.");
    if (!Number.isInteger(body.index) || body.index < 0 || body.index >= QUESTION_COUNT || !Number.isInteger(body.choiceId) || body.choiceId < 0 || body.choiceId > 3) fail(400, "Выберите один из четырёх ответов.");
    if (body.index < run.answers.length) {
      if (run.answers[body.index].choiceId !== body.choiceId) fail(409, "Этот ответ уже сохранён.");
      return { ...status(id), feedback: run.answers[body.index] };
    }
    if (run.completedAt || body.index !== run.answers.length) fail(409, "Откройте текущее задание и повторите ответ.");
    let feedback;
    mutate(next => {
      const current = next.players[id], attempt = current.runs[day], question = next.days[day][body.index];
      const correctChoice = question.options.findIndex(option => option.id === question.answerId);
      const correct = question.options[correctChoice];
      feedback = { index: body.index, choiceId: body.choiceId, correct: body.choiceId === correctChoice, correctChoice, name: correct.name, nameEn: correct.nameEn };
      attempt.answers.push(feedback);
      if (feedback.correct) attempt.score++;
      if (attempt.answers.length === QUESTION_COUNT) {
        attempt.completedAt = now();
        current.points += attempt.score * 10;
        current.streak = current.lastCompletedDay === dayKey(now() - DAY_MS) ? current.streak + 1 : 1;
        current.lastCompletedDay = day;
        current.gamesPlayed++;
        if (current.gamesPlayed === 1) issueReward(current, "first_finish");
        if (attempt.score === QUESTION_COUNT) issueReward(current, "perfect");
        if (current.referrer && !current.referralCredited) {
          const inviter = next.players[current.referrer];
          if (inviter) { inviter.qualifiedFriends++; inviter.points += 20; issueReward(inviter, "referral"); }
          current.referralCredited = true;
        }
      }
    });
    return { ...status(id), feedback };
  }

  function rewardCheck(code) {
    code = String(code || "").trim().toUpperCase();
    if (!/^QUIZ-[A-F0-9]{12}$/.test(code)) fail(400, "Введите код скидки QUIZ-…");
    for (const [userId, player] of Object.entries(state().players || {})) {
      const reward = player.rewards?.find(item => item.code === code);
      if (reward) return { ...reward, userId };
    }
    fail(404, "Скидка не найдена.");
  }

  function redeemReward(body, adminId) {
    const reward = rewardCheck(body?.code);
    const orderKopecks = Number(body.orderKopecks), orderRef = String(body.orderRef || "").trim();
    if (String(body.buyerId) !== reward.userId) fail(400, "Скидка принадлежит другому Telegram ID.");
    if (!Number.isSafeInteger(orderKopecks) || orderKopecks < reward.minOrderKopecks || orderKopecks <= reward.amountKopecks) fail(400, "Сумма заказа меньше минимальной для этой скидки.");
    if (!orderRef || orderRef.length > 100) fail(400, "Укажите номер или ссылку на заказ, до 100 символов.");
    if (reward.status === "used") {
      if (reward.orderRef === orderRef && reward.orderKopecks === orderKopecks) return { ...reward, finalKopecks: orderKopecks - reward.amountKopecks, duplicate: true };
      fail(409, "Эта скидка уже использована.");
    }
    const alreadyUsed = Object.values(state().players).some(player => player.rewards?.some(item => item.status === "used" && item.orderRef === orderRef));
    if (alreadyUsed) fail(409, "К этому заказу уже применена скидка за игру.");
    mutate(next => {
      const coupon = next.players[reward.userId].rewards.find(item => item.code === reward.code);
      Object.assign(coupon, { status: "used", usedAt: now(), usedBy: String(adminId), orderKopecks, orderRef });
    });
    return { ...rewardCheck(reward.code), finalKopecks: orderKopecks - reward.amountKopecks };
  }

  function metrics() {
    const players = Object.values(state().players || {}), days = [];
    for (let index = 6; index >= 0; index--) {
      const day = dayKey(now() - index * DAY_MS), runs = players.map(player => player.runs?.[day]).filter(Boolean);
      days.push({ day, started: runs.length, completed: runs.filter(run => run.completedAt).length });
    }
    return { players: players.length, completedGames: players.reduce((sum, player) => sum + player.gamesPlayed, 0),
      qualifiedFriends: players.reduce((sum, player) => sum + player.qualifiedFriends, 0),
      rewardsIssued: players.reduce((sum, player) => sum + (player.rewards?.length || 0), 0),
      rewardsUsed: players.reduce((sum, player) => sum + (player.rewards?.filter(reward => reward.status === "used").length || 0), 0), days };
  }

  return { status, start, answer, rewardCheck, redeemReward, metrics, questionsFor };
}

module.exports = { createSkinQuiz };
