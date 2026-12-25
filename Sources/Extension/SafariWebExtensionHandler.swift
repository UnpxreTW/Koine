//
//  KoineExtension
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

import Foundation
import SafariServices
import os.log

// subsystem 必須是固定字串：`"\(#bundle)"` 插值出 `NSBundle </path…> (loaded)`，
// 任何 `log stream` predicate 都對不上、appex log 因此完全不可觀測。
private let logger: Logger = .init(subsystem: "me.unpxre.koine.Extension", category: "extension")

/// Safari Web Extension 的 native handler。
///
/// 翻譯本體委派核心庫 `AppleTranslationEngine`，與 CLI 共用同一條路徑；
/// 在 NSExtension 子進程（無 SwiftUI scene / lifecycle）內直連 `translationd`。
class SafariWebExtensionHandler: NSObject {}

extension SafariWebExtensionHandler: NSExtensionRequestHandling {

	func beginRequest(with context: NSExtensionContext) {
		let item = context.inputItems.first as? NSExtensionItem
		// 兩者都不是 Sendable，由這裡人工保證：交給 Task 之後本方法就返回，不再碰它們。
		nonisolated(unsafe) let message: [String: Any] = (item?.userInfo?[SFExtensionMessageKey] as? [String: Any]) ?? [:]
		nonisolated(unsafe) let context: NSExtensionContext = context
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

	/// 回覆請求；`static` 讓上面的 Task 不必帶著同樣不是 Sendable 的 handler 本身。
	private static func respond(_ context: NSExtensionContext, with payload: [String: Any]) {
		let response = NSExtensionItem()
		response.userInfo = [SFExtensionMessageKey: payload]
		context.completeRequest(returningItems: [response], completionHandler: nil)
	}
}
