// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 系統日誌不得含網頁內容：掃描 Sources 下命令列工具以外的 Swift 原始碼。
// 擴充的 native handler 沒有連進任何測試 target，日誌呼叫寫了什麼只能從原始碼檢查。
//
// Logger 對字串插值預設遮蔽，標了 privacy: .public 才會以明文留在日誌裡，所以只放行一種
// 寫法：BridgeLogRecord 的 text（該型別只留字數、耗時與失敗種類，見 BridgeLogRecordTests）。
// 不掃命令列工具：它的標準輸出就是產品功能。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOURCES = new URL("../../Sources/", import.meta.url);
const HANDLER = "Extension/SafariWebExtensionHandler.swift";

/** 去掉整行註解，免得說明文字被當成呼叫。 */
function readCode(path) {
	const text = readFileSync(new URL(path, SOURCES), "utf8");
	return text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
}

function swiftFiles() {
	return readdirSync(fileURLToPath(SOURCES), { recursive: true })
		.filter((path) => path.endsWith(".swift") && !path.startsWith("CLI/"))
		.sort();
}

test("明文日誌只有一處，內容是 BridgeLogRecord 的 text", () => {
	const found = swiftFiles().flatMap((path) =>
		readCode(path).split("\n")
			.filter((line) => /\.public\b/.test(line))
			.map((line) => `${path}: ${line.trim()}`));
	assert.deepEqual(found, [
		`${HANDLER}: logger.log(level: record.isFailure ? .error : .default, "\\(record.text, privacy: .public)")`,
	]);
	assert.match(readCode(HANDLER), /let record: BridgeLogRecord = /);
});

test("不用沒有遮蔽的輸出函式", () => {
	const found = swiftFiles().flatMap((path) =>
		(readCode(path).match(/\b(?:print|debugPrint|dump|NSLogv?|os_log|os_signpost|v?syslog|v?f?printf|fputs|puts|fwrite)\s*\(/g) ?? [])
			.map((call) => `${path}: ${call}`));
	assert.deepEqual(found, []);
});
