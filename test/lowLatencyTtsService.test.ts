import assert from "node:assert/strict";
import test from "node:test";

import { LowLatencySentenceTokenizer } from "../src/services/lowLatencyTtsService.js";

test("releases a long opening clause before completion and preserves grouped numbers", async () => {
  const stream = new LowLatencySentenceTokenizer().stream();
  const opening = "The amount you have available in your account is 100,000,";
  stream.pushText(opening.split("100")[0] + "100,");
  stream.pushText("000,");
  stream.pushText(" so");
  assert.equal((await stream.next()).value?.token, opening);
  stream.pushText(" we can proceed.");
  stream.endInput();
  assert.equal((await stream.next()).value?.token, "so we can proceed.");
  assert.equal((await stream.next()).done, true);
});

test("streams unspaced Chinese and Japanese clauses without splitting grouped digits", async () => {
  for (const [separator, rest] of [["，", "请继续确认"], ["；", "現在確認中です"], ["、", "こちらで確認します"]]) {
    const stream = new LowLatencySentenceTokenizer().stream();
    const prefix = "关于您刚才提出的预约时间和付款方式的问题我们已经仔细核对了系统里的全部信息以及金额";
    stream.pushText(prefix + "１００，");
    stream.pushText("０００" + separator);
    stream.pushText(rest);
    assert.equal((await stream.next()).value?.token, prefix + "１００，０００" + separator);
    stream.pushText("。");
    stream.endInput();
    assert.equal((await stream.next()).value?.token.trimEnd(), rest + "。");
    assert.equal((await stream.next()).done, true);
  }
});

test("releases a complete first phrase without waiting for the next sentence", async () => {
  const stream = new LowLatencySentenceTokenizer().stream();
  stream.pushText("I can help you now.");

  const result = await stream.next();
  assert.equal(result.done, false);
  assert.equal(result.value?.token, "I can help you now.");
  stream.close();
});

test("retains partial text until terminal punctuation arrives", async () => {
  const stream = new LowLatencySentenceTokenizer().stream();
  let settled = false;
  const pending = stream.next().then((result) => {
    settled = true;
    return result;
  });

  stream.pushText("I can help you now");
  await Promise.resolve();
  assert.equal(settled, false);

  stream.pushText(".");
  const result = await pending;
  assert.equal(result.done, false);
  assert.equal(result.value?.token, "I can help you now.");
  stream.close();
});

test("supports terminal punctuation used by Indic and CJK replies", async () => {
  for (const phrase of ["मैं आपकी मदद कर सकता हूँ।", "私がお手伝いします。"]) {
    const stream = new LowLatencySentenceTokenizer().stream();
    stream.pushText(phrase);
    const result = await stream.next();
    assert.equal(result.done, false);
    assert.equal(result.value?.token, phrase);
    stream.close();
  }
});
