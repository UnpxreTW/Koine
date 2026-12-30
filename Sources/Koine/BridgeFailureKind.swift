//
//  Koine
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Functional Source License 1.1. See LICENSE for details.
//
//  SPDX-License-Identifier: FSL-1.1-ALv2

import Foundation
import KoineKit
import Translation

/// 一段翻譯失敗的種類，供日誌分辨原因。
///
/// 與給使用者看的失敗訊息分開：訊息會印出頁面標的語言、系統錯誤的描述也不由我們決定，
/// 兩者都可能帶著網頁內容。這裡只記固定種類，清單外的錯誤記 domain 與 code。
public enum BridgeFailureKind: Equatable, Sendable {

	/// 請求缺 `source`。
	case missingSource

	/// 語言組合受支援、但語言包尚未下載。
	case languagePackMissing

	/// 不支援的語言組合。
	case unsupportedLanguagePair

	/// 超過等待上限。
	case timedOut

	/// 連續逾時後暫停送翻。
	case circuitOpen

	/// 翻譯被取消。
	case cancelled

	/// 系統認不出原文的語言。
	case unidentifiedLanguage

	/// 系統認為沒有可翻的內容。
	case nothingToTranslate

	/// 系統翻譯服務內部錯誤。
	case serviceInternal

	/// 其他錯誤，以 domain 與 code 辨識。
	///
	/// 不收 `localizedDescription`：那段文字沒有保證不引用原文。
	case other(domain: String, code: Int)
}

extension BridgeFailureKind {

	/// 依引擎拋出的錯誤分類。
	///
	/// `TranslationError` 逐一比對：語言包未下載與服務內部錯誤的處理方式不同，日誌要分得開。
	public init(_ error: any Error) {
		switch error {
		case is TranslationTimeoutError:
			self = .timedOut
		case is TranslationCircuitOpenError:
			self = .circuitOpen
		case is CancellationError, TranslationError.alreadyCancelled:
			self = .cancelled
		case TranslationError.notInstalled:
			self = .languagePackMissing
		case TranslationError.unsupportedSourceLanguage,
			TranslationError.unsupportedTargetLanguage,
			TranslationError.unsupportedLanguagePairing:
			self = .unsupportedLanguagePair
		case TranslationError.unableToIdentifyLanguage:
			self = .unidentifiedLanguage
		case TranslationError.nothingToTranslate:
			self = .nothingToTranslate
		case TranslationError.internalError:
			self = .serviceInternal
		default:
			let bridged: NSError = error as NSError
			self = .other(domain: bridged.domain, code: bridged.code)
		}
	}
}
