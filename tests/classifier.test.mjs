import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFinalMessage } from "../src/classifier.mjs";

const CASES = {
  "alert/ci_failed": [
    "All done.\n\nVERIFY FAIL head=abc failed=tests",
    "VERIFY PARTIAL head=abc skipped=e2e",
    "VERIFY INFRA docker is unavailable",
    "CI failed on the lint job.",
    "Two tests failed after the refactor.",
    "The build failed.",
    "Typecheck failed in api.ts",
    "Тесты упали после рефакторинга.",
    "Сборка упала на втором шаге.",
    "CI красный, разбираюсь.",
  ],
  "alert/deploy_pending": [
    "The fix is committed but not deployed.",
    "Deploy pending: waiting for the release window.",
    "Everything is ready to deploy.",
    "There are 3 unpushed commits.",
    "Код готов, но не задеплоен.",
    "Нужен деплой на прод.",
    "Сборка ожидает деплоя.",
  ],
  "alert/blocked": [
    "CAPGAP: no access to the tracker",
    "I am blocked on the staging credentials.",
    "Blocked by a missing API key.",
    "Задача заблокирована.",
    "Нужен доступ к базе.",
    "К серверу нет доступа.",
  ],
  "waiting/choice": [
    "Which option do you prefer?",
    "Please choose between REST and gRPC.",
    "Pick one of the layouts above.",
    "Какой вариант берём?",
    "Выбери вариант из списка.",
    "Вариант 1: быстрый, но грубый.\nВариант 2: медленный, но точный.",
  ],
  "waiting/approval": [
    "Please confirm the migration plan.",
    "Awaiting your approval.",
    "The branch is ready to merge.",
    "Подтвердите удаление таблицы.",
    "Одобри план, и я начну.",
    "Можно пушить?",
  ],
  "waiting/question": [
    "Should the cache live in Redis?",
    "**Should I also update the docs?**",
    "Do you want tests as well (yes/no?)",
    "Добавить логирование?",
    "Run it like this?\n\n```sh\nnpm start\n```",
  ],
  "done/done": [
    "Refactored the parser and updated the docs.",
    "Готово: парсер переписан.",
    "",
    "   ",
    null,
    undefined,
    "The API is `isReady?`, and it now returns a boolean.",
    "Example:\n\n```js\nconst which = pick ? one : two;\n// please confirm?\n```\n\nShipped.",
  ],
};

for (const [expected, messages] of Object.entries(CASES)) {
  test(`classifies ${expected}`, () => {
    for (const message of messages) {
      const { tone, code } = classifyFinalMessage(message);
      assert.equal(`${tone}/${code}`, expected, JSON.stringify(message));
    }
  });
}

test("the last VERIFY verdict wins and a pass outranks earlier failures", () => {
  assert.equal(classifyFinalMessage("VERIFY FAIL, tests failed. Fixed.\n\nVERIFY PASS head=abc").code, "done");
  assert.equal(classifyFinalMessage("VERIFY PASS before the change.\n\nVERIFY FAIL after it.").code, "ci_failed");
});

test("zero failures are not a failure", () => {
  for (const text of ["120 passed, 0 tests failed.", "No tests failed.", "Tests failed: 0, passed: 12."]) {
    assert.equal(classifyFinalMessage(text).code, "done", text);
  }
  assert.equal(classifyFinalMessage("10 tests failed.").code, "ci_failed");
});

test("priority: verify > deploy > blocked > CI > choice > approval > question", () => {
  const parts = ["VERIFY FAIL", "Not deployed.", "Blocked by X.", "CI failed.", "Which one", "please confirm", "ok?"];
  const codes = ["ci_failed", "deploy_pending", "blocked", "ci_failed", "choice", "approval", "question"];
  codes.forEach((code, i) => assert.equal(classifyFinalMessage(parts.slice(i).join(" ")).code, code));
});

test("only the end of a long message is considered", () => {
  assert.equal(classifyFinalMessage(`VERIFY FAIL\n\n${"All good now. ".repeat(200)}`).code, "done");
});
