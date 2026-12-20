"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSkinQuiz } = require("../skin-quiz");
const DAY = 86400000;
const names = ["Peely", "Fishstick", "Red Knight", "Black Knight", "Skull Trooper", "Ghoul Trooper", "Renegade Raider", "Raven", "Drift", "Midas", "Meowscles", "Lynx", "Omega", "The Reaper", "John Wick", "Aura", "Crystal", "Marshmello", "Travis Scott", "Galaxy"];

function rig() {
  let data, clock = Date.parse("2026-12-20T09:00:00Z"), failSave = false, failingLanguages = [];
  const requests = [];
  const options = {
    getState: () => data, now: () => clock, timezoneHours: 3,
    commitState: next => { if (failSave) throw Object.assign(Error("disk unavailable"), { status: 503 }); data = next; },
    rewardPolicy: () => ({ enabled: true, trigger: "perfect", amountKopecks: 15000, minOrderKopecks: 65000 }),
    fetchCatalog: async url => {
      const language = new URL(url).searchParams.get("language"); requests.push(language);
      return { ok: !failingLanguages.includes(language), status: 503, json: async () => ({ data: names.map((name, index) => ({ id: "CID_" + index,
        name: language === "en" ? name : "Скин " + index, type: { value: "outfit" }, images: { icon: "https://fixture.test/" + index + ".png" } })) }) };
    }
  };
  let engine = createSkinQuiz(options);
  return {
    get engine() { return engine; }, get data() { return data; }, requests,
    advance: days => { clock += days * DAY; }, setClock: value => { clock = value; },
    setFailSave: value => { failSave = value; }, setFailingLanguages: value => { failingLanguages = value; },
    restart: () => { engine = createSkinQuiz(options); },
    answer(id, correct = true) {
      const status = engine.status(id), question = status.run.question;
      const stored = data.days[status.day][question.index];
      const choice = stored.options.findIndex(option => option.id === stored.answerId);
      const body = { runId: status.run.id, index: question.index, choiceId: correct ? choice : (choice + 1) % 4 };
      return { body, result: engine.answer(id, body) };
    },
    finish(id, correct = true) {
      while (engine.status(id).run.state === "playing") this.answer(id, correct);
      return engine.status(id);
    }
  };
}

test("daily start resumes one run, shares the same daily questions and hides future answers", async () => {
  const r = rig();
  assert.equal(r.engine.status("1").run, null);
  assert.equal(r.data, undefined);
  const [first, second] = await Promise.all([r.engine.start("1"), r.engine.start("2")]);
  assert.deepEqual(first.run.question, second.run.question);
  assert.equal(first.run.question.choices.length, 4);
  assert.equal(first.run.question.answerId, undefined);
  assert.equal(first.run.question.correctChoice, undefined);
  assert.deepEqual(r.requests.sort(), ["en", "ru"]);
  assert.equal((await r.engine.start("1")).run.id, first.run.id);
  const { body, result } = r.answer("1");
  assert.equal(result.run.answered, 1);
  assert.equal(result.points, 0);
  assert.equal(r.engine.answer("1", body).run.answered, 1);
  assert.throws(() => r.engine.answer("1", { ...body, choiceId: (body.choiceId + 1) % 4 }), { status: 409 });
  assert.throws(() => r.engine.answer("1", { ...body, index: 8 }), { status: 409 });
  assert.throws(() => r.engine.answer("1", { ...body, choiceId: 99 }), { status: 400 });
  r.restart();
  assert.equal((await r.engine.start("1")).run.answered, 1);
  assert.equal(r.requests.length, 2);
});

test("only 10/10 earns the 150 RUB coupon; user binding and 650 RUB minimum are enforced", async () => {
  const r = rig(); await r.engine.start("1");
  const result = r.finish("1");
  assert.equal(result.run.result.score, 10);
  assert.equal(result.points, 100);
  assert.equal(result.rewards.length, 1);
  const reward = result.rewards[0];
  assert.equal(reward.amountKopecks, 15000);
  assert.equal(reward.minOrderKopecks, 65000);
  const body = { code: reward.code, buyerId: "1", orderKopecks: 65000, orderRef: "order-1" };
  assert.throws(() => r.engine.redeemReward({ ...body, buyerId: "2" }, "owner"), { status: 400 });
  assert.throws(() => r.engine.redeemReward({ ...body, orderKopecks: 64999 }, "owner"), { status: 400 });
  assert.throws(() => r.engine.redeemReward({ ...body, orderRef: "" }, "owner"), { status: 400 });
  assert.equal(r.engine.redeemReward(body, "owner").finalKopecks, 50000);
  assert.equal(r.engine.redeemReward(body, "owner").duplicate, true);
  assert.throws(() => r.engine.redeemReward({ ...body, orderRef: "different" }, "owner"), { status: 409 });
  assert.equal(r.engine.status("1").rewards[0].status, "used");
  r.advance(1); await r.engine.start("1");
  const again = r.finish("1");
  assert.equal(again.points, 200);
  assert.equal(again.streak, 2);
  assert.equal(again.rewards.length, 1);
  await r.engine.start("2");
  const other = r.finish("2").rewards[0];
  assert.throws(() => r.engine.redeemReward({ ...body, code: other.code, buyerId: "2" }, "owner"), { status: 409 });
});

test("a wrong answer earns no coupon, and replaying a completed request never duplicates points or rewards", async () => {
  const r = rig(); await r.engine.start("1"); r.answer("1", false);
  const result = r.finish("1");
  assert.equal(result.run.result.score, 9);
  assert.equal(result.points, 90);
  assert.equal(result.rewards.length, 0);
  await r.engine.start("2");
  let last;
  for (let index = 0; index < 10; index++) last = r.answer("2");
  const repeated = r.engine.answer("2", last.body);
  assert.equal(repeated.points, 100);
  assert.equal(repeated.rewards.length, 1);
  assert.equal(repeated.gamesPlayed, 1);
  assert.equal((await r.engine.start("2")).run.state, "completed");
});

test("referrals qualify only once on first completion, never on clicks, restarts or self referrals", async () => {
  const r = rig(); const inviter = await r.engine.start("1");
  assert.equal(r.engine.status("999", inviter.referralCode).referralCode, null);
  await r.engine.start("2", inviter.referralCode);
  assert.equal(r.engine.status("1").qualifiedFriends, 0);
  r.finish("2", false);
  assert.equal(r.engine.status("1").qualifiedFriends, 1);
  assert.equal(r.engine.status("1").points, 20);
  assert.equal(r.engine.status("1").rewards.length, 0);
  await r.engine.start("1", inviter.referralCode);
  assert.equal(r.data.players["1"].referrer, null);
  await r.engine.start("3");
  await r.engine.start("3", inviter.referralCode);
  assert.equal(r.data.players["3"].referrer, null);
  r.advance(1); await r.engine.start("2", inviter.referralCode); r.finish("2", false);
  assert.equal(r.engine.status("1").qualifiedFriends, 1);
  assert.equal(r.engine.status("1").points, 20);
});

test("save failure does not consume an answer, award points, issue a coupon or redeem it", async () => {
  const r = rig(); r.setFailSave(true);
  await assert.rejects(r.engine.start("1"), { status: 503 });
  assert.equal(r.data, undefined);
  r.setFailSave(false); await r.engine.start("1");
  for (let index = 0; index < 9; index++) r.answer("1");
  const before = structuredClone(r.data);
  r.setFailSave(true); assert.throws(() => r.answer("1"), { status: 503 });
  assert.deepEqual(r.data, before);
  r.setFailSave(false); const result = r.finish("1");
  r.setFailSave(true);
  assert.throws(() => r.engine.redeemReward({ code: result.rewards[0].code, buyerId: "1", orderKopecks: 65000, orderRef: "x" }, "owner"), { status: 503 });
  assert.equal(r.engine.status("1").rewards[0].status, "active");
});

test("day rollover expires yesterday's unfinished run and a missed day resets the displayed streak", async () => {
  const r = rig(); r.setClock(Date.parse("2026-12-20T20:59:59Z"));
  const yesterday = await r.engine.start("1");
  const oldQuestion = r.data.days[yesterday.day][0];
  const oldChoice = oldQuestion.options.findIndex(option => option.id === oldQuestion.answerId);
  assert.equal(yesterday.nextAt, Date.parse("2026-12-20T21:00:00Z"));
  r.setClock(yesterday.nextAt);
  assert.throws(() => r.engine.answer("1", { runId: yesterday.run.id, index: 0, choiceId: oldChoice }), { status: 409 });
  assert.notEqual((await r.engine.start("1")).run.id, yesterday.run.id);
  r.finish("1"); r.advance(2);
  assert.equal(r.engine.status("1").streak, 0);
  await r.engine.start("1"); assert.equal(r.finish("1").streak, 1);
});

test("one catalog language can fail, while a complete outage creates no run", async () => {
  const r = rig(); r.setFailingLanguages(["ru"]);
  assert.equal((await r.engine.start("1")).run.question.choices.length, 4);
  const outage = rig(); outage.setFailingLanguages(["ru", "en"]);
  await assert.rejects(outage.engine.start("1"), { status: 503 });
  assert.equal(outage.data, undefined);
});

test("metrics report actual starts, completions, qualified referrals and redeemed coupons", async () => {
  const r = rig(); const first = await r.engine.start("1"); r.finish("1");
  await r.engine.start("2", first.referralCode); r.finish("2", false);
  await r.engine.start("3");
  const metrics = r.engine.metrics();
  assert.equal(metrics.players, 3);
  assert.equal(metrics.completedGames, 2);
  assert.equal(metrics.qualifiedFriends, 1);
  assert.equal(metrics.rewardsIssued, 1);
  assert.equal(metrics.rewardsUsed, 0);
  assert.equal(metrics.days.at(-1).started, 3);
  assert.equal(metrics.days.at(-1).completed, 2);
});
