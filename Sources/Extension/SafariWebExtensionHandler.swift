//
//  KoineExtension
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

import Foundation
import KoineKit
import SafariServices
import os.log

// subsystem 必須是固定字串：`"\(#bundle)"` 插值出 `NSBundle </path…> (loaded)`，
// 任何 `log stream` predicate 都對不上、appex log 因此完全不可觀測。
private let logger: Logger = .init(subsystem: "me.unpxre.koine.Extension", category: "extension")

/// Safari Web Extension 的 native handler。
///
/// 翻譯本體委派 KoineKit 的 `AppleTranslationEngine`，與 CLI 共用同一條路徑；
/// 在 NSExtension 子進程（無 SwiftUI scene / lifecycle）內直連 `translationd`。
class SafariWebExtensionHandler: NSObject {}

extension SafariWebExtensionHandler: NSExtensionRequestHandling {

	func beginRequest(with context: NSExtensionContext) {
		let item = context.inputItems.first as? NSExtensionItem
		// 兩者都不是 Sendable，由這裡人工保證：交給 `answer` 之後本方法就返回，不再碰它們。
		nonisolated(unsafe) let message: [String: Any] = (item?.userInfo?[SFExtensionMessageKey] as? [String: Any]) ?? [:]
		nonisolated(unsafe) let context: NSExtensionContext = context
		SafariWebExtensionHandler.answer(message, on: context)
	}

	/// 翻譯一筆請求並回覆；`static` 讓 `Task` 不必帶著同樣不是 Sendable 的 handler 本身。
	///
	/// 兩個參數收 `sending`：`beginRequest` 在交出的那一點負責保證，之後在本函式內由編譯器檢查。
	/// 不直接在 `beginRequest` 開 `Task`，是因為 Swift 6.2 不認得經閉包捕捉的 `nonisolated(unsafe)` 變數。
	///
	/// - Parameters:
	///   - message: 瀏覽器端送來的訊息。
	///   - context: 回覆用的 context；交出後呼叫端不得再用。
	private static func answer(_ message: sending [String: Any], on context: sending NSExtensionContext) {
		Task {
			// 訊息拆解 + 引擎呼叫委派核心 BridgeTranslator（§9.4：{id,source} → {id,text}）；
			// handler 只負責 NSExtension I/O 橋接，譯文邏輯與 CLI 共用同一路徑。
			let translator = BridgeTranslator(engine: AppleTranslationEngine())
			let clock: ContinuousClock = .init()
			let start: ContinuousClock.Instant = clock.now
			let response = await translator.handle(message)
			// 日誌只寫 BridgeLogRecord：原文、譯文與失敗訊息都可能帶著網頁內容，不直接記。
			let record: BridgeLogRecord = .init(message: message, response: response, elapsed: start.duration(to: clock.now))
			logger.log(level: record.isFailure ? .error : .default, "\(record.text, privacy: .public)")
			SafariWebExtensionHandler.respond(context, with: response.payload)
		}
	}

	/// 把回應交還給系統。
	private static func respond(_ context: NSExtensionContext, with payload: [String: Any]) {
		let response = NSExtensionItem()
		response.userInfo = [SFExtensionMessageKey: payload]
		context.completeRequest(returningItems: [response], completionHandler: nil)
	}
}
