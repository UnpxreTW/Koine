//
//  Koine
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Functional Source License 1.1. See LICENSE for details.
//
//  SPDX-License-Identifier: FSL-1.1-ALv2

import Foundation

/// 一次翻譯在系統日誌裡的紀錄：成敗、字數、耗時、失敗種類。
///
/// 系統日誌會留存，也可能隨診斷資料交給別人，所以原文、譯文、頁面標的語言與給使用者看的
/// 失敗訊息都不進來：建構時只取字數與種類。唯一會寫進去的字串是清單外錯誤的 domain。
public struct BridgeLogRecord: Equatable, Sendable {

	/// 一次翻譯的結局。
	private enum Outcome: Equatable, Sendable {

		/// 譯出；字數 0 是「譯文＝原文、不顯示」。
		case translated(length: Int)

		/// 該段失敗。
		case failed(BridgeFailureKind)

		/// 請求缺 `id`。
		case unidentified
	}

	/// 本次結局。
	private let outcome: Outcome

	/// 原文字數；請求裡沒有原文時為 `nil`。
	private let sourceLength: Int?

	/// 從收到請求到取得回應的時間。
	private let elapsed: Duration

	/// 是否為失敗，供呼叫端決定日誌等級。
	public var isFailure: Bool {
		switch outcome {
		case .translated:
			return false
		case .failed, .unidentified:
			return true
		}
	}

	/// 寫進日誌的那一行。
	public var text: String {
		let head: String
		switch outcome {
		case .translated(let length):
			head = "翻譯完成：譯文 \(length) 字"
		case .failed(let kind):
			head = "翻譯失敗：\(Self.label(of: kind))"
		case .unidentified:
			head = "翻譯失敗：請求缺 id"
		}
		let source: String = sourceLength.map { "、原文 \($0) 字" } ?? ""
		return "\(head)\(source)、耗時 \(Int(elapsed / .milliseconds(1))) 毫秒"
	}

	/// 由請求訊息與回應取出可以留存的部分。
	///
	/// 窮舉 `switch`：新增一種回應形狀時這裡會編不過，不會靜默地既不記成功也不記失敗。
	///
	/// - Parameters:
	///   - message: 瀏覽器端送來的訊息，只取 `source` 的字數。
	///   - response: 該訊息的回應，只取譯文字數或失敗種類。
	///   - elapsed: 處理耗時。
	public init(message: [String: Any], response: BridgeResponse, elapsed: Duration) {
		switch response {
		case .translated(_, let text):
			outcome = .translated(length: text.count)
		case .failed(_, let kind, _):
			outcome = .failed(kind)
		case .unidentified:
			outcome = .unidentified
		}
		sourceLength = (message["source"] as? String)?.count
		self.elapsed = elapsed
	}

	/// 失敗種類的日誌寫法。
	private static func label(of kind: BridgeFailureKind) -> String {
		switch kind {
		case .missingSource:
			return "請求缺 source"
		case .languagePackMissing:
			return "語言包未下載"
		case .unsupportedLanguagePair:
			return "不支援的語言組合"
		case .timedOut:
			return "逾時"
		case .circuitOpen:
			return "連續逾時後暫停"
		case .cancelled:
			return "已取消"
		case .unidentifiedLanguage:
			return "認不出原文語言"
		case .nothingToTranslate:
			return "沒有可翻的內容"
		case .serviceInternal:
			return "系統翻譯服務內部錯誤"
		case .other(let domain, let code):
			return "其他錯誤 \(domain) \(code)"
		}
	}
}
