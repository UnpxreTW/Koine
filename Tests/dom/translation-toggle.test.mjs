// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 跑道 A（linkedom）：工具列按鈕的全域開關。
//
// background.js 與 content.js 原檔各自載進獨立的 vm context（與擴充實際的隔離一致），共用一份假的
// `browser`：storage 會廣播 onChanged、runtime 訊息由測試決定何時回譯文。整條路徑因此都是真碼——
// 按鈕點擊 → 寫 storage → 各分頁收到變更 → 翻或還原，兩支腳本各寫一份的儲存鍵也一併對上。
//
// 還原的主要斷言是「body 的 innerHTML 與翻譯前逐字相同」：wrapper、標記屬性、被換掉的文字，
// 少收回任何一項都會不等。
//
// 這裡驗不到的：圖示實際換過去、變更真的廣播到其他分頁，由 KoineDOMTests 的 ToolbarToggleWebKitTests
// 在真的 WebKit 驗；圖示在 Safari 工具列上的清晰度要人看。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { koine, stubGetStyle, assertSame } from "./helpers.mjs";

const RESOURCES = new URL("../../Sources/Extension/Resources/", import.meta.url);
const CONTENT = readFileSync(new URL("content.js", RESOURCES), "utf8");
const BACKGROUND = readFileSync(new URL("background.js", RESOURCES), "utf8");

/** 跨一個 macrotask，讓排隊中的 Promise 鏈（storage、開關佇列、送翻）全部結算。 */
const tick = () => new Promise((r) => setTimeout(r, 5));

const translated = (source) => `譯‹${source}›`;

/** 可掛監聽、可發送的假事件（對應 `browser.*.onXxx`）。 */
function fakeEvent() {
	const listeners = [];
	return { addListener: (fn) => listeners.push(fn), emit: (...args) => listeners.forEach((fn) => fn(...args)) };
}

/**
 * 一個假的瀏覽器：一份 storage、一顆工具列按鈕、任意多個分頁。
 * @param {{ stored?: object, areaName?: string|undefined, setIcon?: Function }} [opts]
 */
function makeBrowser(opts = {}) {
	const stored = { ...opts.stored };
	const onChanged = fakeEvent();
	const onClicked = fakeEvent();
	const onStartup = fakeEvent();
	const icons = [];
	const errors = [];
	const areaName = "areaName" in opts ? opts.areaName : "local";
	const storage = {
		onChanged,
		local: {
			get: async (key) => (key in stored ? { [key]: stored[key] } : {}),
			set: async (items) => {
				const changes = {};
				for (const [key, newValue] of Object.entries(items)) {
					changes[key] = { oldValue: stored[key], newValue };
					stored[key] = newValue;
				}
				onChanged.emit(changes, areaName);
			},
		},
	};
	const quietConsole = { log() {}, warn: (...a) => errors.push(a), error: (...a) => errors.push(a) };
	const world = {
		stored, icons, errors, storage, onStartup,
		/** 喚起背景頁：每次都是全新的 context，前一次的變數不留。 */
		wakeBackground() {
			vm.runInNewContext(BACKGROUND, {
				console: quietConsole,
				browser: {
					storage,
					runtime: { onMessage: fakeEvent(), onStartup, onInstalled: fakeEvent(), sendNativeMessage: async () => ({}) },
					action: {
						onClicked,
						setIcon: opts.setIcon || (async ({ path }) => { icons.push(path); }),
					},
				},
			});
			return tick();
		},
		click: () => onClicked.emit({ id: 1 }),
		async clickAndSettle() { world.click(); await tick(); },
		/**
		 * 開一個分頁並載入 content script。
		 * @param {string} html
		 * @param {{ prepare?: (doc: any) => void, reply?: Function, hidden?: boolean, offscreen?: boolean, htmlAttrs?: string }} [tab]
		 */
		async openTab(html, tab = {}) {
			const { document } = parseHTML(`<!doctype html><html${tab.htmlAttrs || ""}><body>${html}</body></html>`);
			if (tab.prepare) tab.prepare(document);
			const sent = [];
			const page = { document, sent, hidden: !!tab.hidden, observing: 0, body: document.body };
			Object.defineProperty(document, "hidden", { get: () => page.hidden });
			const windowEvents = {};
			const context = {
				console: quietConsole, document, setTimeout, clearTimeout,
				getComputedStyle: (el) => ({ ...stubGetStyle(el), getPropertyValue: () => "visible" }),
				IntersectionObserver: class {
					constructor(cb) { this.cb = cb; this.targets = new Set(); }
					observe(target) {
						this.targets.add(target);
						page.observing++;
						if (!tab.offscreen) queueMicrotask(() => this.targets.has(target) && this.cb([{ isIntersecting: true, target }], this));
					}
					unobserve(target) { if (this.targets.delete(target)) page.observing--; }
					disconnect() { page.observing -= this.targets.size; this.targets.clear(); }
				},
				window: {
					document,
					addEventListener: (type, fn) => { (windowEvents[type] ||= []).push(fn); },
					removeEventListener() {},
				},
				browser: {
					storage,
					runtime: {
						sendMessage: (req) => {
							sent.push(req.source);
							return tab.reply ? tab.reply(req) : Promise.resolve({ id: req.id, text: translated(req.source) });
						},
					},
				},
			};
			page.emitWindow = (type, event) => (windowEvents[type] || []).forEach((fn) => fn(event));
			page.show = () => { page.hidden = false; document.dispatchEvent(new document.defaultView.Event("visibilitychange")); };
			page.wrappers = () => document.querySelectorAll(".koine-translated").length;
			vm.runInNewContext(CONTENT, context);
			await tick();
			return page;
		},
	};
	return world;
}

/** 建好瀏覽器、喚起背景頁。 */
async function startBrowser(opts) {
	const world = makeBrowser(opts);
	await world.wakeBackground();
	return world;
}

const ARTICLE = `<p id="a">First paragraph here.</p><p id="b">Second paragraph here.</p>`;

// ---------------------------------------------------------------------------
// 還原三種寫入
// ---------------------------------------------------------------------------

test("關：並列譯文移除，頁面逐字回到翻譯前；再開：當頁直接翻回來", async () => {
	const world = await startBrowser();
	const page = await world.openTab(ARTICLE);
	assert.equal(page.wrappers(), 2, "預設開：載入就翻");

	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, ARTICLE);

	await world.clickAndSettle();
	assert.equal(page.wrappers(), 2, "不重載就翻回來");
});

test("關：就地換掉的文字換回原文（整顆元素與透明包裝內層）", async () => {
	const html = `<button id="btn">Sign in</button>`
		+ `<nav><a href="/x" id="link"> <span>Main page</span> </a><a href="/y">Archives</a></nav>`;
	const world = await startBrowser();
	const page = await world.openTab(html);
	assert.equal(page.document.getElementById("btn").textContent, translated("Sign in"));
	assert.equal(page.document.querySelector("#link span").textContent, translated("Main page"));

	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, html);
});

test("關：碎片軸逐顆換回，行內元素還在原位", async () => {
	const html = `<p id="p">简体 <strong id="s">加粗</strong> 段落。</p>`;
	const world = await startBrowser();
	const page = await world.openTab(html, { htmlAttrs: ` lang="zh-CN"` });
	const strong = page.document.getElementById("s");
	assert.equal(strong.textContent, translated("加粗"));

	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, html);
	assertSame(page.document.getElementById("s"), strong, "行內元素不得被重建");
});

test("關：換掉的屬性（title／alt／placeholder／value）換回原值", async () => {
	const html = `<p title="Tooltip text">Body text here.</p><img src="a.png" alt="A cat sleeping" title="Click to enlarge">`
		+ `<input type="search" placeholder="Search articles"><input type="button" value="Show more">`;
	const world = await startBrowser();
	const page = await world.openTab(html);
	assert.equal(page.document.querySelector("img").getAttribute("alt"), translated("A cat sleeping"));
	assert.equal(page.document.querySelector("p").getAttribute("title"), translated("Tooltip text"));
	assert.equal(page.document.querySelector("[type=button]").getAttribute("value"), translated("Show more"));

	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, html);
});

test("關：shadow root 內的三種寫入一併還原", async () => {
	const shadowHtml = `Shadow bare words <i>inline</i><p title="Shadow tip">Shadow paragraph.</p><button>Close it</button>`;
	const world = await startBrowser();
	let root;
	const page = await world.openTab(`<div id="host"></div>`, {
		prepare(doc) {
			root = doc.getElementById("host").attachShadow({ mode: "open" });
			root.innerHTML = shadowHtml;
		},
	});
	assert.equal(root.querySelectorAll(".koine-translated").length, 2);
	assert.equal(root.querySelector("button").textContent, translated("Close it"));
	assert.equal(root.querySelector("p").getAttribute("title"), translated("Shadow tip"));

	await world.clickAndSettle();
	assert.equal(root.innerHTML, shadowHtml);

	await world.clickAndSettle();
	assert.equal(root.querySelectorAll(".koine-translated").length, 2);
	assert.equal(page.sent.length, 8, "兩輪各送四段");
});

test("開關開三輪：譯文不重複、每次關都回到原樣", async () => {
	const html = `${ARTICLE}<button>Sign in</button><p title="Tooltip text">Third paragraph here.</p>`;
	const world = await startBrowser();
	const page = await world.openTab(html);
	const textOnly = () => page.body.innerHTML.replace(/ data-koine-id="[^"]*"/g, "");
	const first = textOnly();
	for (let round = 1; round <= 3; round++) {
		await world.clickAndSettle();
		assert.equal(page.body.innerHTML, html, `第 ${round} 次關`);
		await world.clickAndSettle();
		assert.equal(page.wrappers(), 3, `第 ${round} 次開`);
		assert.equal(textOnly(), first, `第 ${round} 次開的結果與首次相同`);
	}
});

// ---------------------------------------------------------------------------
// 還原時頁面已被站台動過
// ---------------------------------------------------------------------------

test("站台在翻譯後改過的文字與屬性不被舊原文蓋掉，標記照清", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<button id="btn">Sign in</button><button id="same">Show more</button>`
		+ `<img id="img" src="a.png" alt="A cat sleeping">`);
	const btn = page.document.getElementById("btn");
	const same = page.document.getElementById("same");
	const img = page.document.getElementById("img");
	btn.textContent = "Sign out";
	same.firstChild.nodeValue = "Show less"; // 沿用同一顆文字節點改字
	img.setAttribute("alt", "A dog running");

	await world.clickAndSettle();
	assert.equal(btn.outerHTML, `<button id="btn">Sign out</button>`);
	assert.equal(same.outerHTML, `<button id="same">Show less</button>`);
	assert.equal(img.outerHTML, `<img id="img" src="a.png" alt="A dog running">`);
});

test("站台在譯文旁追加的子節點留著，譯文照樣換回", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<button id="btn">Inbox</button>`);
	const btn = page.document.getElementById("btn");
	const badge = page.document.createElement("b");
	badge.textContent = "3";
	btn.append(badge);

	await world.clickAndSettle();
	assert.equal(btn.outerHTML, `<button id="btn">Inbox<b>3</b></button>`);
});

test("還原當下被站台拆離頁面的節點也還原，掛回來時是原文", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<section id="s"><p>First paragraph here.</p><button>Sign in</button></section>`
		+ `<img id="img" src="a.png" alt="A cat sleeping">`);
	const section = page.document.getElementById("s");
	const img = page.document.getElementById("img");
	section.remove();
	img.remove();

	await world.clickAndSettle();
	assert.equal(section.innerHTML, `<p>First paragraph here.</p><button>Sign in</button>`);
	assert.equal(img.getAttribute("alt"), "A cat sleeping");
});

test("站台逐一拆下的子節點（含譯文 wrapper 自己）掛回來：看不到譯文，再開也不重複", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<section id="s"><p>First paragraph here.</p><p>Second paragraph here.</p></section>`);
	const section = page.document.getElementById("s");
	const children = [...section.childNodes];
	for (const child of children) child.remove();
	await world.clickAndSettle();
	section.append(...children);
	assert.equal(section.textContent, "First paragraph here.Second paragraph here.");
	assert.equal(section.querySelectorAll("div:not([hidden])").length, 0);

	await world.clickAndSettle();
	assert.equal(section.querySelectorAll("div:not([hidden])").length, 2);
	await world.clickAndSettle();
	assert.equal(section.innerHTML, "<p>First paragraph here.</p><p>Second paragraph here.</p>");
});

test("站台在同一顆元素上重寫相同內容（文字節點換新）：照樣換回原文", async () => {
	const button = `<button id="btn">Sign in</button>`;
	const world = await startBrowser();
	const page = await world.openTab(button);
	const btn = page.document.getElementById("btn");
	btn.innerHTML = btn.innerHTML;
	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, button);

	const fragments = `<p id="p">简体 <strong>加粗</strong> 简体 <em>加粗</em> 段落。</p>`;
	const zh = await world.openTab(fragments, { htmlAttrs: ` lang="zh-CN"` });
	await world.clickAndSettle();
	const p = zh.document.getElementById("p");
	assert.equal(p.querySelector("strong").textContent, translated("加粗"));
	p.innerHTML = p.innerHTML;
	await world.clickAndSettle();
	assert.equal(zh.body.innerHTML, fragments);
});

test("換新的文字節點依文件序接手：前一顆的原文恰好等於後一顆的譯文時不認錯", async () => {
	const html = `<p id="p">简体<strong>段落</strong></p>`;
	const swap = { 简体: "繁體", 段落: "简体" };
	const world = await startBrowser();
	const page = await world.openTab(html, {
		htmlAttrs: ` lang="zh-CN"`,
		reply: async (req) => ({ id: req.id, text: swap[req.source] }),
	});
	const p = page.document.getElementById("p");
	assert.equal(p.textContent, "繁體简体");
	p.innerHTML = p.innerHTML;
	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, html);

	await world.clickAndSettle();
	p.querySelector("strong").remove(); // 被刪掉的那顆不得套到已還原的這顆上
	await world.clickAndSettle();
	assert.equal(p.innerHTML, "简体");
});

for (const [how, extend] of /** @type {[string, (btn: any) => void][]} */ ([
	["整段重寫", (btn) => { btn.textContent = `${btn.textContent} (3)`; }],
	["同一顆文字節點接字", (btn) => { btn.firstChild.nodeValue += " (3)"; }],
])) {
	test(`站台在譯文後面接了字（${how}）：只換回譯文那一段，再開送的是原文`, async () => {
		const world = await startBrowser();
		const page = await world.openTab(`<button id="btn">Inbox</button>`);
		extend(page.document.getElementById("btn"));
		await world.clickAndSettle();
		assert.equal(page.body.innerHTML, `<button id="btn">Inbox (3)</button>`);

		await world.clickAndSettle();
		assert.deepEqual(page.sent, ["Inbox", "Inbox (3)"]);
	});
}

for (const [how, write] of [
	["換新的文字節點", (el, text) => { el.textContent = text; }],
	["同一顆文字節點", (el, text) => { el.firstChild.nodeValue = text; }],
]) {
	test(`譯文是原文的一部分、站台已自己寫回原文（${how}）：關閉不再換一次`, async () => {
		for (const now of ["Apple Inc.", "Apple Inc. (2)"]) {
			const world = await startBrowser();
			const page = await world.openTab(`<button id="btn">Apple Inc.</button>`, {
				reply: async (req) => ({ id: req.id, text: "Apple" }),
			});
			const btn = page.document.getElementById("btn");
			assert.equal(btn.textContent, "Apple");
			write(btn, now);
			await world.clickAndSettle();
			assert.equal(btn.outerHTML, `<button id="btn">${now}</button>`);
		}
	});
}

test("仍是同一顆的文字節點併進了後面的字：換回的是自己那一段", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<p id="p">文档夹<code>文档夹</code>网页</p>`, {
		htmlAttrs: ` lang="zh-CN"`,
		reply: async (req) => ({ id: req.id, text: { 文档夹: "文件", 网页: "網頁" }[req.source] }),
	});
	const p = page.document.getElementById("p");
	assert.equal(p.innerHTML, "文件<code>文档夹</code>網頁");
	p.firstChild.nodeValue += "文档夹";
	p.querySelector("code").remove();
	await world.clickAndSettle();
	assert.equal(p.innerHTML, "文档夹文档夹网页");
});

test("段落裡有重複的詞、站台改寫時接了字或刪掉一段：其餘每一段仍各自換回", async () => {
	const words = { 软体: "軟體", 网页: "網頁", 该软体说: "該軟體說", 说: "說" };
	const cases = [
		["软体<b>网页</b>软体", (html) => html.replace("軟體", "軟體 (3)"), "软体 (3)<b>网页</b>软体"],
		["<b>软体</b><i>网页</i>该软体说", (html) => html.replace("<b>軟體</b>", ""), "<i>网页</i>该软体说"],
		["<b>软体</b><i>网页</i>该软体说", (html) => html.replace("軟體", "新"), "<b>新</b><i>网页</i>该软体说"],
		["<b>网页</b>软体<em>软体</em>", (html) => html.replace("網頁", "網頁 (3)").replace("軟體</em>", "軟體 (5)</em>"), "<b>网页 (3)</b>软体<em>软体 (5)</em>"],
		["<b>软体</b><em>软体</em>网页", (html) => html.replaceAll("軟體", "軟體 (3)"), "<b>软体 (3)</b><em>软体 (3)</em>网页"],
		["<b>软体</b>该软体说<em>网页</em>", (html) => html.replace("<b>軟體</b>", "<b>新</b>").replace("該", "新 該"), "<b>新</b>新 该软体说<em>网页</em>"],
		["<b>软体</b><em>说</em>", (html) => html.replace("<em>", "<i>他說</i><em>"), "<b>软体</b><i>他說</i><em>说</em>"],
		["<b>软体</b><em>说</em>", (html) => html.replace("<em>", "<i>说</i><em>"), "<b>软体</b><i>说</i><em>说</em>"],
	];
	for (const [original, rewrite, restored] of cases) {
		const world = await startBrowser();
		const page = await world.openTab(`<p id="p">${original}</p>`, {
			htmlAttrs: ` lang="zh-CN"`,
			reply: async (req) => ({ id: req.id, text: words[req.source] }),
		});
		const p = page.document.getElementById("p");
		p.innerHTML = rewrite(p.innerHTML);
		await world.clickAndSettle();
		assert.equal(p.innerHTML, restored);
	}
});

test("一段的譯文恰是另一段原文裡的詞：原文不會被當成譯文再換一次", async () => {
	const words = { 打开文件: "開啟檔案", 和: "", 文档: "文件", 列表: "清單" };
	const mergeText = (p) => {
		const [first, strong, second] = p.childNodes;
		first.nodeValue += strong.textContent + second.nodeValue; // 等同拆掉 <strong> 再 normalize()
		strong.remove();
		second.remove();
	};
	const cases = [
		[mergeText, "打开文件和文档<em>列表</em>"],
		[(p) => { p.firstChild.nodeValue += " (3)"; p.childNodes[2].remove(); }, "打开文件 (3)<strong>和</strong><em>列表</em>"],
		[(p, document) => {
			p.firstChild.nodeValue += " (3)";
			p.childNodes[2].replaceWith(document.createTextNode("文件 (2)"));
		}, "打开文件 (3)<strong>和</strong>文档 (2)<em>列表</em>"],
		[(p) => { p.innerHTML = "打开文件<strong>和</strong>文档<em>列表</em>"; }, "打开文件<strong>和</strong>文档<em>列表</em>"],
	];
	for (const [rewrite, restored] of cases) {
		const world = await startBrowser();
		const page = await world.openTab(`<p id="p">打开文件<strong>和</strong>文档<em>列表</em></p>`, {
			htmlAttrs: ` lang="zh-CN"`,
			reply: async (req) => ({ id: req.id, text: words[req.source] }),
		});
		const p = page.document.getElementById("p");
		assert.equal(p.innerHTML, "開啟檔案<strong>和</strong>文件<em>清單</em>");
		rewrite(p, page.document);
		await world.clickAndSettle();
		assert.equal(p.innerHTML, restored);
	}
});

test("段落裡本來就有與譯文相同、沒被翻過的字：站台重寫後仍只換回譯文", async () => {
	const words = { 软体: "軟體", 网页: "網頁", 繁体: "繁體" };
	const same = (html) => html;
	const cases = [
		[`<span lang="zh-Hant">軟體</span>软体`, same, `<span lang="zh-Hant">軟體</span>软体`],
		["<code>軟體</code>软体<b>网页</b>", same, "<code>軟體</code>软体<b>网页</b>"],
		["<code>軟體包</code>软体<b>网页</b>", (html) => html.replace("軟體<b>", "軟體 (3)<b>"), "<code>軟體包</code>软体 (3)<b>网页</b>"],
	];
	for (const [original, rewrite, restored] of cases) {
		const world = await startBrowser();
		const page = await world.openTab(`<p id="p">${original}</p>`, {
			htmlAttrs: ` lang="zh-CN"`,
			reply: async (req) => ({ id: req.id, text: words[req.source] }),
		});
		const p = page.document.getElementById("p");
		assert.ok(p.hasAttribute("data-koine-translated"));
		p.innerHTML = rewrite(p.innerHTML);
		await world.clickAndSettle();
		assert.equal(p.innerHTML, restored);
	}
});

test("一段的譯文恰是另一段的原文、站台已自己寫回原文：不再換一次", async () => {
	const words = { 打开: "開啟", 文件: "檔案", 文档: "文件" };
	const cases = [
		[(p) => { p.innerHTML = "打开<b>文件</b><i>文档</i>"; }, "打开<b>文件</b><i>文档</i>"],
		[(p) => { p.querySelector("b").textContent = "文件"; p.querySelector("i").textContent = "文档"; }, "打开<b>文件</b><i>文档</i>"],
		[(p) => { p.innerHTML = "打开<b>文件 (3)</b><i>文档</i>"; }, "打开<b>文件 (3)</b><i>文档</i>"],
		[(p) => { p.querySelector("b").firstChild.nodeValue = "文件"; p.querySelector("i").textContent = "文档"; }, "打开<b>文件</b><i>文档</i>"],
		[(p) => { p.innerHTML = "打开<b>檔案</b><i>文件</i>"; }, "打开<b>文件</b><i>文档</i>"], // 只寫回第一段
		[(p) => { // 第一顆節點還在，後面兩段併了進來
			p.firstChild.nodeValue += "檔案文件";
			p.querySelector("b").remove();
			p.querySelector("i").remove();
		}, "打开文件文档"],
	];
	for (const [rewrite, restored] of cases) {
		const world = await startBrowser();
		const page = await world.openTab(`<p id="p">打开<b>文件</b><i>文档</i></p>`, {
			htmlAttrs: ` lang="zh-CN"`,
			reply: async (req) => ({ id: req.id, text: words[req.source] }),
		});
		const p = page.document.getElementById("p");
		assert.equal(p.innerHTML, "開啟<b>檔案</b><i>文件</i>");
		rewrite(p);
		await world.clickAndSettle();
		assert.equal(p.innerHTML, restored);
	}
});

test("兩段譯文相同、站台刪掉前一段又在後一段接字：後一段換回自己的原文", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<p id="p">标题<strong>台湾</strong><em>臺湾</em></p>`, {
		htmlAttrs: ` lang="zh-CN"`,
		reply: async (req) => ({ id: req.id, text: req.source === "标题" ? "標題" : "臺灣" }),
	});
	const p = page.document.getElementById("p");
	p.querySelector("strong").remove();
	p.querySelector("em").firstChild.nodeValue += " (3)";
	await world.clickAndSettle();
	assert.equal(p.outerHTML, `<p id="p">标题<em>臺湾 (3)</em></p>`);
});

test("碎片的譯文倒序回來，之後站台重寫內容：仍依位置逐字換回", async () => {
	const html = `<p id="p">简体 <strong>加粗</strong> 段落。</p>`;
	const pending = [];
	const world = await startBrowser();
	const page = await world.openTab(html, {
		htmlAttrs: ` lang="zh-CN"`,
		reply: (req) => new Promise((resolve) => pending.push(() => resolve({ id: req.id, text: translated(req.source) }))),
	});
	for (const answer of pending.reverse()) { answer(); await tick(); }
	const p = page.document.getElementById("p");
	assert.equal(p.querySelector("strong").textContent, translated("加粗"));
	p.innerHTML = p.innerHTML;
	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, html);
});

test("碎片被併成一顆文字節點、其中一顆又接了字：每一段都換回", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<p id="p">简体<strong>加粗</strong>段落。<em>强调</em></p>`, { htmlAttrs: ` lang="zh-CN"` });
	const p = page.document.getElementById("p");
	const [first, strong, second] = p.childNodes;
	first.nodeValue += strong.textContent + second.nodeValue; // 等同拆掉 <strong> 再 normalize()
	strong.remove();
	second.remove();
	p.querySelector("em").firstChild.nodeValue += " (3)";
	await world.clickAndSettle();
	assert.equal(p.outerHTML, `<p id="p">简体加粗段落。<em>强调 (3)</em></p>`);
});

test("兩段譯文相同、站台刪掉前一段：後一段換回自己的原文", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<p id="p">标题<strong>台湾</strong><em>臺湾</em></p>`, {
		htmlAttrs: ` lang="zh-CN"`,
		reply: async (req) => ({ id: req.id, text: req.source === "标题" ? "標題" : "臺灣" }),
	});
	const p = page.document.getElementById("p");
	p.querySelector("strong").remove();
	await world.clickAndSettle();
	assert.equal(p.outerHTML, `<p id="p">标题<em>臺湾</em></p>`);
});

test("原件被拆離、複本留在頁面上：複本照樣還原", async () => {
	const world = await startBrowser();
	const page = await world.openTab(`<section><button>Sign in</button></section>`);
	const section = page.document.querySelector("section");
	page.body.append(section.cloneNode(true));
	section.remove();
	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, `<section><button>Sign in</button></section>`);
});

test("站台複製出去的譯文複本一併還原", async () => {
	const item = `<p>First paragraph here.</p><button title="Tooltip text">Sign in</button><nav><a href="/x"> <span>Main page</span></a></nav>`;
	const world = await startBrowser();
	const page = await world.openTab(`<section>${item}</section>`);
	page.body.append(page.document.querySelector("section").cloneNode(true));
	assert.equal(page.wrappers(), 2);

	await world.clickAndSettle();
	assert.equal(page.body.innerHTML, `<section>${item}</section>`.repeat(2));
});

// ---------------------------------------------------------------------------
// 時序
// ---------------------------------------------------------------------------

test("載入前就已關閉：不送翻、頁面不動；之後打開才翻", async () => {
	const world = await startBrowser({ stored: { translationEnabled: false } });
	const page = await world.openTab(ARTICLE);
	assert.deepEqual(page.sent, []);
	assert.equal(page.body.innerHTML, ARTICLE);

	await world.clickAndSettle();
	assert.equal(page.wrappers(), 2);
});

test("送翻途中關閉：回來的譯文不寫入；重開後舊回覆也不混進新一輪", async () => {
	const pending = [];
	const world = await startBrowser();
	const page = await world.openTab(`<p title="Tooltip text">First paragraph here.</p><button>Sign in</button>`, {
		reply: (req) => new Promise((resolve) => pending.push({ req, resolve })),
	});
	const before = page.body.innerHTML;
	assert.equal(pending.length, 3);
	await world.clickAndSettle();

	const [stale, ...rest] = pending.splice(0);
	for (const { req, resolve } of rest) resolve({ id: req.id, text: "遲到的譯文" });
	await tick();
	assert.equal(page.body.innerHTML, before, "關閉後回來的譯文不得寫入");

	await world.clickAndSettle();
	stale.resolve({ id: stale.req.id, text: "遲到的譯文" });
	await tick();
	assert.equal(page.body.innerHTML, before, "前一輪的回覆不得寫進新一輪");
	for (const { req, resolve } of pending) resolve({ id: req.id, text: translated(req.source) });
	await tick();
	assert.equal(page.wrappers(), 1);
	assert.ok(!page.body.innerHTML.includes("遲到"));
});

test("關閉後不再送翻：排隊中的段清掉、未進場的段停止觀察", async () => {
	const pending = [];
	const world = await startBrowser();
	const html = Array.from({ length: 20 }, (_, i) => `<p>Paragraph number ${i} here.</p>`).join("");
	const page = await world.openTab(html, {
		offscreen: true,
		reply: (req) => new Promise((resolve) => pending.push({ req, resolve })),
	});
	const sentWhenClosed = page.sent.length;
	assert.ok(page.observing > 0);

	await world.clickAndSettle();
	assert.equal(page.observing, 0);
	for (const { req, resolve } of pending) resolve({ id: req.id, text: translated(req.source) });
	await tick();
	assert.equal(page.sent.length, sentWhenClosed);
});

test("還原本身改動 DOM 不會引發新一輪採集或送翻", async () => {
	const world = await startBrowser();
	const page = await world.openTab(ARTICLE);
	await world.clickAndSettle();
	const sent = page.sent.length;
	await tick();
	await tick();
	assert.equal(page.sent.length, sent);
	assert.equal(page.body.innerHTML, ARTICLE);
});

test("快速連點：每一下都算數，最後停在對的狀態", async () => {
	const world = await startBrowser();
	const page = await world.openTab(ARTICLE);
	world.click(); world.click();
	await tick();
	assert.equal(world.stored.translationEnabled, true, "點兩下＝回到開");
	assert.equal(page.wrappers(), 2);

	world.click(); world.click(); world.click();
	await tick();
	assert.equal(world.stored.translationEnabled, false, "點三下＝關");
	assert.equal(page.body.innerHTML, ARTICLE);
	assert.equal(world.icons.at(-1), "toolbar-off.svg");

	world.click(); world.click(); world.click();
	await tick();
	assert.equal(world.stored.translationEnabled, true);
	assert.equal(page.wrappers(), 2, "連點不得疊出重複譯文");
	assert.equal(world.icons.at(-1), "toolbar-on.svg");
});

test("開了馬上關（段已出列、還沒送出）：一段都不送", async () => {
	// <main> 內的段屬正文，一開就直接出列、不等進場。
	const html = `<main>${ARTICLE}</main>`;
	const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
	const sent = [];
	const translationSwitch = koine.createTranslationSwitch({
		getRoot: () => document.body,
		getStyle: stubGetStyle,
		send: (req) => { sent.push(req); return Promise.resolve({ text: "x" }); },
		observe: { makeObserver: () => ({ observe() {}, unobserve() {}, disconnect() {} }), measure: () => 0 },
	});
	translationSwitch.apply(true);
	translationSwitch.apply(false);
	await tick();
	assert.deepEqual(sent, []);
	assert.equal(document.body.innerHTML, html);

	translationSwitch.apply(true);
	await tick();
	assert.equal(sent.length, 2, "對照：不關就會送");
});

test("讀取開關的途中收到變更：以變更為準", async () => {
	const applied = [];
	let answer;
	const onChanged = fakeEvent();
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const view = { document, addEventListener() {} };
	const done = koine.followEnabledState(
		{ onChanged, local: { get: () => new Promise((r) => { answer = r; }) } }, (on) => applied.push(on), view);
	onChanged.emit({ translationEnabled: { newValue: false } }, "local");
	answer({ translationEnabled: true });
	await done;
	assert.deepEqual(applied, [false]);
});

test("讀不到開關狀態就不翻（可能是已關閉的）", async (t) => {
	t.mock.method(console, "warn", () => {});
	const applied = [];
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	await koine.followEnabledState(
		{ onChanged: fakeEvent(), local: { get: () => Promise.reject(new Error("boom")) } },
		(on) => applied.push(on), { document, addEventListener() {} });
	assert.deepEqual(applied, []);
});

// ---------------------------------------------------------------------------
// 跨分頁
// ---------------------------------------------------------------------------

test("一次點擊同步到所有分頁：關立刻還原；開則背景分頁等切回來才翻", async () => {
	const world = await startBrowser();
	const front = await world.openTab(ARTICLE);
	const back = await world.openTab(ARTICLE);
	back.hidden = true;

	await world.clickAndSettle();
	assert.equal(front.body.innerHTML, ARTICLE);
	assert.equal(back.body.innerHTML, ARTICLE);

	await world.clickAndSettle();
	assert.equal(front.wrappers(), 2);
	assert.equal(back.wrappers(), 0, "看不到的分頁先不翻");
	back.show();
	await tick();
	assert.equal(back.wrappers(), 2);
});

test("背景分頁還沒切回來就又關掉：切回來不翻", async () => {
	const world = await startBrowser({ stored: { translationEnabled: false } });
	const back = await world.openTab(ARTICLE, { hidden: true });
	await world.clickAndSettle();
	await world.clickAndSettle();
	back.show();
	await tick();
	assert.deepEqual(back.sent, []);
});

test("變更事件沒帶 areaName 照樣生效；其他儲存區的同名變更不理", async () => {
	const world = await startBrowser({ areaName: undefined });
	const page = await world.openTab(ARTICLE);
	await world.clickAndSettle();
	assert.equal(page.wrappers(), 0);

	world.storage.onChanged.emit({ translationEnabled: { newValue: true } }, "sync");
	world.storage.onChanged.emit({ other: { newValue: true } }, "local");
	await tick();
	assert.equal(page.wrappers(), 0);
});

test("從往返快取回來的頁面重讀開關（凍結期間漏掉的變更補上）", async () => {
	const world = await startBrowser();
	const page = await world.openTab(ARTICLE);
	page.emitWindow("pageshow", { persisted: true });
	await tick();
	assert.equal(page.sent.length, 2, "狀態沒變就不重翻");

	world.stored.translationEnabled = false; // 凍結中：值變了、事件沒送到
	page.emitWindow("pageshow", { persisted: false });
	await tick();
	assert.equal(page.wrappers(), 2);
	page.emitWindow("pageshow", { persisted: true });
	await tick();
	assert.equal(page.body.innerHTML, ARTICLE);
});

// ---------------------------------------------------------------------------
// 工具列圖示
// ---------------------------------------------------------------------------

test("背景頁每次被喚起都從儲存值恢復圖示", async () => {
	const off = await startBrowser({ stored: { translationEnabled: false } });
	assert.deepEqual(off.icons, ["toolbar-off.svg"]);
	const fresh = await startBrowser();
	assert.deepEqual(fresh.icons, ["toolbar-on.svg"], "沒存過＝預設開");
	off.onStartup.emit();
	await tick();
	assert.deepEqual(off.icons, ["toolbar-off.svg", "toolbar-off.svg"], "瀏覽器重啟");
});

for (const [name, setIcon] of [
	["丟例外", () => { throw new Error("no icon"); }],
	["回報失敗", () => Promise.reject(new Error("no icon"))],
	["一直沒有回應", () => new Promise(() => {})],
]) {
	test(`圖示切換${name}：開關照常運作`, async () => {
		const world = await startBrowser({ setIcon });
		const page = await world.openTab(ARTICLE);
		await world.clickAndSettle();
		assert.equal(page.body.innerHTML, ARTICLE);
		await world.clickAndSettle();
		assert.equal(page.wrappers(), 2);
	});
}

test("manifest：按鈕沒有 popup（有的話點擊事件不會送出）、有 storage 權限、兩態圖檔都在且不依賴字型", () => {
	const manifest = JSON.parse(readFileSync(new URL("manifest.json", RESOURCES), "utf8"));
	assert.equal(manifest.action.default_popup, undefined);
	assert.ok(manifest.permissions.includes("storage"));
	assert.equal(manifest.action.default_icon, "toolbar-on.svg");
	const [on, off] = ["toolbar-on.svg", "toolbar-off.svg"].map((f) => readFileSync(new URL(f, RESOURCES), "utf8"));
	for (const svg of [on, off]) assert.ok(!/<text|font/i.test(svg));
	assert.notEqual(on, off);
});
