import assert from "node:assert/strict";
import { test } from "node:test";
import { isClose, isSame } from "./names-alike.mts";

test("a name that a person takes for the other one is the same", () => {
  for (const [ours, theirs] of [
    ["Gmail", "gmail"],
    ["Gmail", "G-Mail"],
    ["Gmail", " g m a i l !"],
    ["Gmail", "Ｇｍａｉｌ"],
    ["Gmail", "Gma\u200bil"],
    ["Gmail", "Gmáil"],
    // Cyrillic а and і, a capital I, a 1 and a bar for the l, rn for the m.
    ["Gmail", "Gmаіl"],
    ["Gmail", "GmaiI"],
    ["Gmail", "Gmai1"],
    ["Gmail", "Gmai|"],
    ["Gmail", "Grnail"],
    ["Google Drive", "G00gle Drive"],
    // All of it Greek or Cyrillic.
    ["Notion", "ΝΟΤΙΟΝ"],
    ["xAI", "ХАІ"],
    ["Slack", "Ѕӏасk"],
    ["Feishu / Lark", "feishu lark"],
    ["OpenRouter", "OPENROUTER"],
    ["GitHub", "GITHUВ"],
    ["深度求索", "深度 求索"],
  ] as const) {
    assert.ok(isSame(ours, theirs), theirs);
    assert.ok(isSame(theirs, ours), theirs);
  }
});

test("another name is not the same", () => {
  for (const [ours, theirs] of [
    ["Gmail", "Mail"],
    ["Gmail", "Gmail Tools"],
    ["Groq", "Grok"],
    ["Slack", "Slate"],
    ["GitHub", "GitLab"],
    ["Google Drive", "Google ドライブ"],
    // Nothing is left of these to compare.
    ["🙂", "!"],
    ["", ""],
  ] as const)
    assert.ok(!isSame(ours, theirs), theirs);
});

test("a name that has the other one in it or differs by a letter is close", () => {
  for (const [ours, theirs] of [
    ["Gmail", "Gmail Tools"],
    ["Slack", "My Slасk"],
    ["Groq", "Grok"],
    ["Ollama", "Olama"],
    ["Notion", "Notoin"],
    ["智谱", "智谱清言"],
    ["Google Calendar", "Goggle Calender"],
  ] as const)
    assert.ok(isClose(ours, theirs), theirs);
  for (const [ours, theirs] of [
    ["xAI", "Maps"],
    ["Slack", "Weather"],
    ["GitHub", "GitLab"],
    ["Jina AI", "Unit Converter"],
    ["Slack", "A"],
    ["🙂", "Weather"],
  ] as const)
    assert.ok(!isClose(ours, theirs), theirs);
});

test("a very long name is compared at once", () => {
  const start = Date.now();
  assert.ok(!isClose("Google Calendar", "x".repeat(60_000)));
  assert.ok(Date.now() - start < 1000);
});
