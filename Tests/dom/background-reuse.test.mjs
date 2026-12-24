// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 跑道 A：background.js 對重複文字只送一次 native。
//
// background.js 原檔載進 vm context，native 端由測試決定何時回、回什麼。真的 WebKit 給的 `sender`
// 長什麼樣，由 KoineDOMTests 的 ToolbarToggleWebKitTests 驗。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const BACKGROUND = readFileSync(new URL("../../Sources/Extension/Resources/background.js", import.meta.url), "utf8");

const translated = (source) => `譯‹${source}›`;
const echo = async (message) => ({ id: message.id, text: translated(message.source) });

/** 某個分頁送訊息時，瀏覽器附上的 `sender`。 */
const from = (url, incognito = false) => ({ url, tab: { id: 1, incognito } });
const PAGE = from("https://example.com/a");

/**
 * 喚起一個背景頁。
 * @param {(message: any) => Promise<any>} [native]
 */
function wake(native = echo) {
	const sent = [];
	const timers = [];
	let listener;
	const event = { addListener() {} };
	vm.runInNewContext(BACKGROUND, {
		console: { error() {} },
		URL,
		setTimeout: (fn, ms, ...args) => timers.push({ ms, cleared: false, fire: () => fn(...args) }),
		clearTimeout: (id) => { timers[id - 1].cleared = true; },
		browser: {
			storage: { local: { get: async () => ({}), set: async () => {} } },
			action: { onClicked: event, setIcon: async () => {} },
			runtime: {
				onMessage: { addListener: (fn) => { listener = fn; } },
				onStartup: event,
				onInstalled: event,
				sendNativeMessage: (_app, message) => { sent.push(message); return native(message); },
			},
		},
	});
	let nextId = 0;
	return {
		sent,
		/** 設過的計時器；由測試決定何時到期。 */
		timers,
		/** 送一段文字；`id` 每次不同，與 content script 相同。 */
		async ask(source, sender = PAGE, extra = {}) {
			const id = `k1:${nextId++}`;
			const response = await listener({ type: "translate", id, source, from: "en", to: "zh-Hant", ...extra }, sender);
			return { id, response };
		},
		raw: (message, sender) => listener(message, sender),
	};
}

/** 讓已結算的 Promise 鏈跑完。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** vm 裡建的物件原型不同，攤平後再比。 */
const plain = (value) => ({ ...value });

test("翻過的文字不再送，回覆帶的是這一段自己的 id", async () => {
	const page = wake();
	await page.ask("upvote");
	const { id, response } = await page.ask("upvote");
	assert.equal(page.sent.length, 1);
	assert.deepEqual(plain(response), { id, text: translated("upvote") });
	assert.deepEqual(page.timers.map((timer) => timer.cleared), [true], "收到回覆就不再計時");
});

test("同時送出的相同文字合成一個請求，各自拿到自己的 id", async () => {
	/** @type {(value: any) => void} */
	let reply = () => {};
	const page = wake(() => new Promise((resolve) => { reply = resolve; }));
	const asks = [page.ask("upvote"), page.ask("upvote"), page.ask("upvote")];
	assert.equal(page.sent.length, 1);
	reply({ id: page.sent[0].id, text: "推" });
	const answers = await Promise.all(asks);
	assert.deepEqual(answers.map(({ response }) => plain(response)), answers.map(({ id }) => ({ id, text: "推" })));
	assert.equal(new Set(answers.map(({ id }) => id)).size, 3);
});

test("同網站的另一頁也沿用", async () => {
	const page = wake();
	await page.ask("upvote", from("https://example.com/a"));
	await page.ask("upvote", from("https://example.com/b?q=1"));
	assert.equal(page.sent.length, 1);
});

test("文字、來源語、目標語任一不同就各自送", async () => {
	const page = wake();
	await page.ask("Home");
	await page.ask("home");
	await page.ask("Home", PAGE, { from: "de" });
	await page.ask("Home", PAGE, { from: undefined });
	await page.ask("Home", PAGE, { to: "ja" });
	assert.equal(page.sent.length, 5);
});

test("不跨網站、不跨私密瀏覽沿用", async () => {
	const page = wake();
	await page.ask("upvote", from("https://example.com/"));
	await page.ask("upvote", from("https://other.example/"));
	await page.ask("upvote", from("http://example.com/"));
	await page.ask("upvote", from("https://example.com:8443/"));
	await page.ask("upvote", from("https://example.com/", true));
	assert.equal(page.sent.length, 5);
});

for (const [name, sender] of /** @type {[string, any][]} */ ([
	["沒有 sender", null],
	["沒有分頁", { url: "https://example.com/" }],
	["不知道是不是私密瀏覽", { url: "https://example.com/", tab: { id: 1 } }],
	["沒有網址", { tab: { id: 1, incognito: false } }],
	["網址不合法", from("not a url")],
	["本機檔案", from("file:///tmp/a.html")],
])) {
	test(`看不出來自哪裡就不沿用，照樣翻得到：${name}`, async () => {
		const page = wake();
		await page.ask("upvote", sender);
		const { id, response } = await page.ask("upvote", sender);
		assert.equal(page.sent.length, 2);
		assert.deepEqual(plain(response), { id, text: translated("upvote") });
	});
}

test("空譯文（原文已是目標語）也記住", async () => {
	const page = wake(async (message) => ({ id: message.id, text: "" }));
	await page.ask("首頁");
	const { id, response } = await page.ask("首頁");
	assert.equal(page.sent.length, 1);
	assert.deepEqual(plain(response), { id, text: "" });
});

for (const [name, fail] of /** @type {[string, (message: any) => Promise<any>][]} */ ([
	["native 回錯誤", async (message) => ({ id: message.id, error: "語言包未下載" })],
	["錯誤與譯文並存", async (message) => ({ id: message.id, error: "x", text: "y" })],
	["訊息送不出去", async () => { throw new Error("no host"); }],
	["沒有回覆內容", async () => undefined],
])) {
	test(`失敗不記住，下次重新送：${name}`, async () => {
		let failing = true;
		const page = wake((message) => (failing ? fail(message) : echo(message)));
		const first = await page.ask("upvote");
		assert.ok(first.response.error != null || first.response.text === undefined);
		assert.equal(first.response.id, first.id);
		failing = false;
		const second = await page.ask("upvote");
		assert.equal(page.sent.length, 2);
		assert.equal(second.response.text, translated("upvote"));
	});
}

test("回覆遺失：等太久就由一段重新送，其餘跟著拿到譯文", async () => {
	/** @type {((value: any) => void)[]} */
	const replies = [];
	const page = wake(() => new Promise((resolve) => { replies.push(resolve); }));
	const lost = page.ask("upvote");
	const waiting = [page.ask("upvote"), page.ask("upvote")];
	assert.equal(page.sent.length, 1);
	assert.ok(page.timers[0].ms > 30_000, "要比 native 端單件翻譯的上限長");
	page.timers[0].fire();
	await settle();
	assert.equal(page.sent.length, 2);
	replies[1]({ id: page.sent[1].id, text: "推" });
	const answers = await Promise.all(waiting);
	assert.deepEqual(answers.map(({ response }) => plain(response)), answers.map(({ id }) => ({ id, text: "推" })));

	// 原本那筆遲到：自己照樣拿到，已記住的譯文不變。
	replies[0]({ id: page.sent[0].id, text: "遲到" });
	assert.equal((await lost).response.text, "遲到");
	assert.equal((await page.ask("upvote")).response.text, "推");
	assert.equal(page.sent.length, 2);
});

test("單獨一段就超過上限的不記，其他記住的不受影響", async () => {
	const page = wake();
	await page.ask("upvote");
	await page.ask("x".repeat(600_000)); // 原文加譯文約 120 萬字
	await page.ask("upvote");
	assert.equal(page.sent.length, 2);
});

test("超過總量上限時丟掉最久沒用到的，剛用過的留著", async () => {
	const page = wake();
	const long = (letter) => letter.repeat(200_000); // 原文加譯文約 40 萬字：兩段放得下、三段放不下
	await page.ask(long("a"));
	await page.ask(long("b"));
	await page.ask(long("a")); // a 變成最近用過的
	assert.equal(page.sent.length, 2);
	await page.ask(long("c")); // 擠掉 b
	await page.ask(long("a"));
	assert.equal(page.sent.length, 3);
	await page.ask(long("b"));
	assert.equal(page.sent.length, 4);
	// 丟掉的要從總量扣回去，否則之後什麼都記不住。
	await page.ask("short");
	await page.ask("short");
	assert.equal(page.sent.length, 5);
});

test("翻譯以外的訊息原樣轉送，不合併", async () => {
	const page = wake(async () => ({ ok: true }));
	const message = { type: "other", source: "upvote" };
	assert.deepEqual(plain(await page.raw(message, PAGE)), { ok: true });
	await page.raw(message, PAGE);
	assert.equal(page.sent.length, 2);
	assert.equal(page.sent[0], message);
});
