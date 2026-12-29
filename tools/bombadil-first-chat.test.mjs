import assert from "node:assert/strict";
import test from "node:test";
import { firstChatStep } from "../verification/bombadil/first-chat.mts";

test("初回の追加後は、移動先プロジェクトだけが先に表示されてもスレッドを切り替えない", () => {
  const solo = {
    hasActiveProject: false,
    composingChat: false,
    soloChat: true,
    filedChatMatches: false,
  };
  assert.equal(firstChatStep(undefined, solo), "start");
  const filed = {
    threadId: "chat",
    projectId: "project",
    userId: "user",
    assistantId: "assistant",
    confirmed: false,
  };
  // 送信直後の元画面でも再送せず、移動先でスレッドや履歴を読み込む間も待つ。
  assert.equal(firstChatStep(filed, solo), "wait");
  const destination = { ...solo, hasActiveProject: true, soloChat: false };
  assert.equal(firstChatStep(filed, destination), "wait");
  assert.equal(firstChatStep(filed, { ...destination, filedChatMatches: true }), "explore");
  // 一致を観測した後は、別スレッドへ移っても待機に戻らない。
  assert.equal(firstChatStep(filed, destination), "explore");
});
