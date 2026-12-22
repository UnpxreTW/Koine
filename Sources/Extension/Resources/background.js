// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 背景腳本：MV3 但用 background.scripts + persistent:false
// （Apple Dev Forum 工程師建議：iOS Safari 的 MV3 service_worker 不穩定）。
//
// 職責：把 content script 的翻譯請求轉給 native handler（SafariWebExtensionHandler）。
// 現階段用 sendNativeMessage 驗通路；後續改 connectNative long-lived port
// （sendNativeMessage 的 callback 在 iOS 不穩）。
//
// 另一項職責：工具列按鈕＝翻譯的全域開關。按下只改 storage.local 的狀態，翻譯與還原由各分頁的
// content script 聽 storage.onChanged 自己做；這裡只再把圖示換成對應的一態。

browser.runtime.onMessage.addListener(async (message) => {
	try {
		const response = await browser.runtime.sendNativeMessage("application.id", message);
		return response;
	} catch (error) {
		console.error("[雅言] native message 失敗:", error);
		return { error: String(error) };
	}
});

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
