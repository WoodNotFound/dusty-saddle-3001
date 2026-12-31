import assert from "node:assert/strict";
import { test } from "node:test";
import { isClose, isSame, mixesScripts } from "./names-alike.mts";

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
    // Latin all of it: a small capital, a stroke, a hook, and an i without a dot.
    ["Gmail", "ɢmail"],
    ["Gmail", "Gmaił"],
    ["Gmail", "Ɠᴍɑıɭ"],
    ["Notion", "Nøtiøn"],
    ["Zoom", "Ƶoom"],
  ] as const) {
    assert.ok(isSame(ours, theirs), theirs);
    assert.ok(isSame(theirs, ours), theirs);
  }
});

test("no word has letters of Latin and of a script that looks like it", () => {
  for (const name of [
    "Ꮐmail",
    "Ԍmail",
    "Gmaiꓲ",
    "Gmаіl",
    "My Slасk",
    "G\u200bmаil",
    "Ωmega",
    "Gօogle",
    "ⲟpenAI",
    "ᗅthena",
  ])
    assert.ok(mixesScripts(name), name);
  for (const name of [
    "Gmail",
    "Notiz für Zoë",
    "Яндекс Mail",
    "Telegram-бот",
    "Google ドライブ",
    "LINE公式アカウント",
    "KakaoTalk봇",
    "ㄅㄆㄇabc",
    // No spaces between words, or a short word that joins the next one.
    "LINEบอท",
    "בGoogle",
    "الـGPT",
    "Telegramბოტი",
    "µTorrent",
    "Ｇｍａｉｌ",
    "e\u0301t\u00e9 2",
    "Ε=mc²",
    "🙂",
  ])
    assert.ok(!mixesScripts(name), name);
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
    // A letter of its own, which comes after the z.
    ["Zorn", "Þorn"],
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
