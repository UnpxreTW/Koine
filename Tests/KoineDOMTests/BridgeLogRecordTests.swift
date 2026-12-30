//
//  KoineDOMTests
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

import Foundation
import Koine
import KoineKit
import Testing
import Translation

// 期望值一律寫成整行字面：整行相等，就不可能夾帶輸入裡的原文、譯文、語言標籤或錯誤描述。
private final class BridgeLogRecordTests {

	/// 走完整條路取得回應，再換成日誌紀錄；耗時固定 1500 毫秒。
	private func makeRecord(_ message: [String: Any], engine: LogTestEngine = .init()) async -> BridgeLogRecord {
		let translator: BridgeTranslator = .init(engine: engine, detector: FixedLanguageDetector())
		let response: BridgeResponse = await translator.handle(message)
		return .init(message: message, response: response, elapsed: .milliseconds(1500))
	}

	/// 譯出：只有字數與耗時。
	@Test
	private func `success logs only lengths and time`() async {
		let record: BridgeLogRecord = await makeRecord(["id": "k1-0", "source": "Secret", "from": "en"])
		#expect(record.text == "翻譯完成：譯文 4 字、原文 6 字、耗時 1500 毫秒")
		#expect(!record.isFailure)
	}

	/// 不支援的語言組合：頁面自己寫的 `lang` 值會進使用者訊息，不進日誌。
	@Test
	private func `unsupported pair does not log the page language tag`() async {
		let record: BridgeLogRecord = await makeRecord(
			["id": "k1-0", "source": "Secret", "from": "page-written-tag"],
			engine: .init(statusResult: .unsupported)
		)
		#expect(record.text == "翻譯失敗：不支援的語言組合、原文 6 字、耗時 1500 毫秒")
		#expect(record.isFailure)
	}

	/// 語言包未下載：與不支援分得開。
	@Test
	private func `missing language pack has its own kind`() async {
		let record: BridgeLogRecord = await makeRecord(
			["id": "k1-0", "source": "Secret", "from": "page-written-tag"],
			engine: .init(statusResult: .supported)
		)
		#expect(record.text == "翻譯失敗：語言包未下載、原文 6 字、耗時 1500 毫秒")
	}

	/// 引擎錯誤的描述引用了原文：日誌只留 domain 與 code。
	@Test
	private func `engine error logs domain and code without its description`() async {
		let error: NSError = .init(domain: "TestDomain", code: 7, userInfo: [NSLocalizedDescriptionKey: "無法翻譯「Secret」"])
		let record: BridgeLogRecord = await makeRecord(
			["id": "k1-0", "source": "Secret", "from": "en"],
			engine: .init(error: error)
		)
		#expect(record.text == "翻譯失敗：其他錯誤 TestDomain 7、原文 6 字、耗時 1500 毫秒")
		#expect(record.isFailure)
	}

	/// 系統與自家的各種錯誤在日誌裡各有固定寫法。
	@Test
	private func `known engine errors are told apart`() async {
		let cases: [(error: any Error, label: String)] = [
			(TranslationError.notInstalled, "語言包未下載"),
			(TranslationError.unsupportedSourceLanguage, "不支援的語言組合"),
			(TranslationError.unsupportedTargetLanguage, "不支援的語言組合"),
			(TranslationError.unsupportedLanguagePairing, "不支援的語言組合"),
			(TranslationError.unableToIdentifyLanguage, "認不出原文語言"),
			(TranslationError.nothingToTranslate, "沒有可翻的內容"),
			(TranslationError.internalError, "系統翻譯服務內部錯誤"),
			(TranslationError.alreadyCancelled, "已取消"),
			(CancellationError(), "已取消"),
			(TranslationTimeoutError(limit: .seconds(30)), "逾時"),
			(TranslationCircuitOpenError(retryAfter: .seconds(60)), "連續逾時後暫停"),
		]
		for (error, label) in cases {
			let record: BridgeLogRecord = await makeRecord(["id": "k1-0", "source": "Secret"], engine: .init(error: error))
			#expect(record.text == "翻譯失敗：\(label)、原文 6 字、耗時 1500 毫秒")
		}
	}

	/// 請求缺欄位：沒有原文就不寫原文字數。
	@Test
	private func `malformed requests are logged as failures`() async {
		let missingSource: BridgeLogRecord = await makeRecord(["id": "k1-0"])
		#expect(missingSource.text == "翻譯失敗：請求缺 source、耗時 1500 毫秒")
		#expect(missingSource.isFailure)
		let missingIdentifier: BridgeLogRecord = await makeRecord(["source": "Secret"])
		#expect(missingIdentifier.text == "翻譯失敗：請求缺 id、原文 6 字、耗時 1500 毫秒")
		#expect(missingIdentifier.isFailure)
	}
}

// MARK: - 測試輔助

/// 回固定狀態、固定譯文，或拋出指定錯誤的引擎。
private struct LogTestEngine: TranslationEngine {

	/// `status` 的固定回答。
	private let statusResult: LanguagePairStatus

	/// 有值時 `translate` 拋出它。
	private let error: (any Error)?

	/// 預設可翻譯、不拋錯。
	fileprivate init(statusResult: LanguagePairStatus = .installed, error: (any Error)? = nil) {
		self.statusResult = statusResult
		self.error = error
	}

	/// 回固定狀態。
	fileprivate func status(from source: Locale.Language, to target: Locale.Language) async -> LanguagePairStatus {
		statusResult
	}

	/// 回固定譯文「機密譯文」，或拋出指定錯誤。
	fileprivate func translate(
		_ text: String,
		from source: Locale.Language,
		to target: Locale.Language
	) async throws -> String {
		if let error { throw error }
		return "機密譯文"
	}
}
