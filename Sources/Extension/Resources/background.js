// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 背景腳本：MV3 但用 background.scripts + persistent:false
// （Apple Dev Forum 工程師建議：iOS Safari 的 MV3 service_worker 不穩定）。
//
// 職責：把 content script 的翻譯請求轉給 native handler（SafariWebExtensionHandler），重複的文字只轉一次。
// 現階段用 sendNativeMessage 驗通路；後續改 connectNative long-lived port
// （sendNativeMessage 的 callback 在 iOS 不穩）。
//
// 另一項職責：工具列按鈕＝翻譯的全域開關。按下只改 storage.local 的狀態，翻譯與還原由各分頁的
// content script 聽 storage.onChanged 自己做；這裡只再把圖示換成對應的一態。

browser.runtime.onMessage.addListener((message, sender) => {
	const scope = message?.type === "translate" ? reuseScope(sender) : null;
	return scope ? translateReusing(message, scope) : sendToNative(message);
});

/** 轉給 native handler；送不出去時回 `{ error }`，不拋。 */
async function sendToNative(message) {
	try {
		const response = await browser.runtime.sendNativeMessage("application.id", message);
		return response;
	} catch (error) {
		console.error("[雅言] native message 失敗:", error);
		return { error: String(error) };
	}
}

// ----------------------------------------------------------------------------
// 重複的文字只翻一次
//
// 同一頁常有大量相同的短字（每則留言的投票提示、每段的「編輯」連結），翻譯引擎又是逐句處理，
// 重複的請求會佔住後面段落的位置。譯文只留在記憶體，背景頁休眠就沒了，不寫進儲存空間。
// ----------------------------------------------------------------------------

/** 記住的譯文總量上限（鍵與譯文的字數合計）；超過就從最久沒用到的開始丟。 */
const MAX_REMEMBERED_CHARS = 1_000_000;

/** 已翻好的譯文，依最近使用排序（最前面＝最久沒用到）。 @type {Map<string, string>} */
const remembered = new Map();
let rememberedChars = 0;

/**
 * 一個請求最多讓別人等多久（毫秒）。native 端單件翻譯的上限是 30 秒，但不含排隊，這裡取兩倍。
 * 排隊很久時可能回覆沒有遺失就先重送，代價只是多一次請求。
 */
const MAX_SHARED_WAIT_MS = 60_000;

/** 等太久、不再等同一個請求的記號。 */
const EXPIRED = Symbol("expired");

/**
 * 已送出、還沒回來的請求，相同的文字等同一個結果；等太久則得到 `EXPIRED`。
 * @type {Map<string, Promise<any>>}
 */
const inFlight = new Map();

/**
 * 譯文可以在哪個範圍內沿用：同一個網站（以 origin 區分）、同一種瀏覽模式。
 *
 * 不跨網站：沿用的譯文幾乎立刻出現，網站若放一段文字量它多久被翻好，就能推測使用者有沒有在
 * 別的網站看過同一段。私密瀏覽與一般瀏覽分開，理由相同。
 *
 * @param {any} sender
 * @returns {string|null} `null`＝看不出來自哪裡，不沿用。
 */
function reuseScope(sender) {
	const isPrivate = sender?.tab?.incognito;
	if (typeof isPrivate !== "boolean" || typeof sender.url !== "string") return null;
	let origin;
	try {
		origin = new URL(sender.url).origin;
	} catch {
		return null;
	}
	// 本機檔案、`data:` 等沒有來源可言的網址，origin 都是字串 "null"，彼此分不開。
	return origin === "null" ? null : `${isPrivate ? "private" : "normal"} ${origin}`;
}

/**
 * 翻譯一段文字；同範圍內相同的文字（語言也相同）已翻過就直接回，正在翻就等同一個結果。
 *
 * 失敗不記住，之後再遇到會重新送；同時在等的那幾段則一起失敗。等太久時由其中一段重新送、其餘改等它，
 * 否則一次遺失的回覆會讓相同的文字全部卡住，占滿 content script 的併發位置。
 *
 * @param {{ id: string, source: string, from?: string, to?: string }} message
 * @param {string} scope
 */
async function translateReusing(message, scope) {
	const key = JSON.stringify([scope, message.from, message.to, message.source]);
	const known = remembered.get(key);
	if (known !== undefined) {
		remembered.delete(key);
		remembered.set(key, known);
		return { id: message.id, text: known };
	}
	const shared = inFlight.get(key);
	if (shared) {
		const response = await shared;
		// 回覆帶的是第一個請求的 id，換成這一段自己的。
		return response === EXPIRED ? translateReusing(message, scope) : { ...response, id: message.id };
	}
	const request = sendToNative(message);
	let timer;
	const expiry = new Promise((resolve) => { timer = setTimeout(resolve, MAX_SHARED_WAIT_MS, EXPIRED); });
	const shareable = Promise.race([request, expiry]).then((response) => {
		clearTimeout(timer);
		inFlight.delete(key);
		return response;
	});
	inFlight.set(key, shareable);
	const response = await request;
	if (response?.error == null && typeof response?.text === "string") remember(key, response.text);
	return { ...response, id: message.id };
}

/**
 * @param {string} key
 * @param {string} text
 */
function remember(key, text) {
	const chars = key.length + text.length;
	// 遲到的回覆可能在別人已經記住之後才來；單獨一段就超過上限的不記，免得把其他的全擠掉。
	if (remembered.has(key) || chars > MAX_REMEMBERED_CHARS) return;
	remembered.set(key, text);
	rememberedChars += chars;
	for (const [oldKey, oldText] of remembered) {
		if (rememberedChars <= MAX_REMEMBERED_CHARS) break;
		remembered.delete(oldKey);
		rememberedChars -= oldKey.length + oldText.length;
	}
}

/** 開關狀態在 `storage.local` 的鍵。讀取端是 content.js，兩邊各寫一份字面、須一致。 */
const ENABLED_STORAGE_KEY = "translationEnabled";

/** 沒存過（剛安裝、資料被清）＝預設開，只有明確存成 `false` 才算關。 */
async function readEnabled() {
	const stored = await browser.storage.local.get(ENABLED_STORAGE_KEY);
	return stored[ENABLED_STORAGE_KEY] !== false;
}

/**
 * 換工具列圖示。不等結果、失敗只留紀錄：圖示換不成不該讓開關跟著失效或卡住下一次點擊。
 * @param {boolean} enabled
 */
function showIcon(enabled) {
	const path = enabled ? "toolbar-on.svg" : "toolbar-off.svg";
	Promise.resolve()
		.then(() => browser.action.setIcon({ path }))
		.catch((error) => console.error("[雅言] 工具列圖示切換失敗:", error));
}

/**
 * 開關動作排成一列依序做：切換是「讀出來、反過來、寫回去」，快速連點時若兩次都讀到舊值，
 * 會有一次點擊失效。單次失敗只留紀錄，不擋後面的。
 */
let switchQueue = Promise.resolve();
/** @param {() => Promise<void>} task */
function enqueueSwitchTask(task) {
	switchQueue = switchQueue.then(task).catch((error) => console.error("[雅言] 翻譯開關處理失敗:", error));
}

function restoreIcon() {
	enqueueSwitchTask(async () => showIcon(await readEnabled()));
}

browser.action.onClicked.addListener(() => {
	enqueueSwitchTask(async () => {
		const enabled = !(await readEnabled());
		await browser.storage.local.set({ [ENABLED_STORAGE_KEY]: enabled });
		showIcon(enabled);
	});
});

// 背景頁不常駐、變數活不過休眠，圖示一律從儲存值恢復：每次被喚起都做一次；
// 另掛 onStartup／onInstalled，讓瀏覽器重啟或擴充更新後不必等到有頁面送翻才恢復。
browser.runtime.onStartup.addListener(restoreIcon);
browser.runtime.onInstalled.addListener(restoreIcon);
restoreIcon();
