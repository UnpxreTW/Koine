//
//  KoineDOMTests
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

import AppKit
import Testing
import WebKit

/// 工具列開關跑道 B：把 `Sources/Extension/Resources` 當成真的擴充載進 WebKit，驗 manifest、
/// SVG 圖示解析，以及「按鈕點擊 → 寫入儲存 → 換圖示、各分頁還原」這條只有擴充執行環境才走得到的路。
///
/// 跑道 A 以假的 `browser` 驗翻與還原的行為；`setIcon` 收不收 SVG 路徑、manifest 有沒有寫錯、
/// 儲存變更會不會真的送到每個分頁，假物件驗不出來。Safari 工具列上的實際外觀仍須人眼看。
///
/// 重複文字只翻一次也在這裡驗：能不能沿用取決於瀏覽器附在訊息上的來源網址與分頁資訊，
/// 那兩項要真的擴充執行環境才有。
@MainActor
private final class ToolbarToggleWebKitTests {

	/// 圖示取樣邊長（pt）：工具列按鈕的尺寸。
	private static let iconSize: CGSize = .init(width: 16, height: 16)

	/// 擴充資源目錄：`#filePath` = `<repo>/Tests/KoineDOMTests/ToolbarToggleWebKitTests.swift`，往上三層。
	private static let resources: URL = .init(filePath: #filePath)
		.deletingLastPathComponent()
		.deletingLastPathComponent()
		.deletingLastPathComponent()
		.appending(path: "Sources/Extension/Resources", directoryHint: .isDirectory)

	/// 兩個分頁都已翻好，點一下按鈕兩邊一起還原成原文（儲存變更真的廣播到各分頁的 content script）。
	@Test
	private func `one click restores every open page`() async throws {
		let html: String = "<html><body><main><p title=\"Tooltip text\">First paragraph here.</p>"
			+ "<button>Sign in</button></main></body></html>"
		let translator: EchoTranslator = .init()
		let (controller, context): (WKWebExtensionController, WKWebExtensionContext) = try await loadExtension()
		controller.delegate = translator
		let pattern: WKWebExtension.MatchPattern = try .init(string: "https://example.com/*")
		context.setPermissionStatus(.grantedExplicitly, for: pattern)
		let configuration: WKWebViewConfiguration = .init()
		configuration.webExtensionController = controller
		let pages: [WKWebView] = (0 ..< 2).map { _ in
			.init(frame: CGRect(x: 0, y: 0, width: 1024, height: 768), configuration: configuration)
		}
		let tabs: [PageTab] = pages.map { .init(page: $0) }
		for tab in tabs { context.didOpenTab(tab) }
		for page in pages { page.loadHTMLString(html, baseURL: URL(string: "https://example.com/")) }
		for page in pages {
			#expect(await eventually { try await Self.body(of: page).contains("譯:First paragraph here.") }, "預設開、載入即翻")
			#expect(await eventually { try await Self.body(of: page).contains("譯:Sign in") })
			#expect(await eventually { try await Self.body(of: page).contains("title=\"譯:Tooltip text\"") })
		}

		context.performAction(for: nil)
		let original: String = "<main><p title=\"Tooltip text\">First paragraph here.</p><button>Sign in</button></main>"
		for page in pages {
			#expect(await eventually { try await Self.body(of: page) == original }, "還原後應與原始內容逐字相同")
		}
		withExtendedLifetime((controller, translator, tabs)) {} // delegate 與分頁在 WebKit 端不保證強參考
	}

	/// 點一下換成關的圖示、再點一下換回開的圖示。
	@Test
	private func `clicking the toolbar button swaps the icon`() async throws {
		let (controller, context): (WKWebExtensionController, WKWebExtensionContext) = try await loadExtension()
		let iconOn: Data = try Self.render(Self.icon(named: "toolbar-on.svg"))
		let iconOff: Data = try Self.render(Self.icon(named: "toolbar-off.svg"))
		try #require(iconOn != iconOff, "兩態圖示畫出來必須不同")
		#expect(await eventually { try Self.toolbarIcon(of: context) == iconOn }, "預設開")

		context.performAction(for: nil)
		#expect(await eventually { try Self.toolbarIcon(of: context) == iconOff }, "點一下＝關")

		context.performAction(for: nil)
		#expect(await eventually { try Self.toolbarIcon(of: context) == iconOn }, "再點一下＝開")
		#expect(context.errors.isEmpty, "擴充執行期錯誤：\(context.errors)")
		withExtendedLifetime(controller) {}
	}

	/// 同網站的兩個分頁有相同的文字，只送一次翻譯；換一個網站就重新送。
	@Test
	private func `repeated text is translated once per site`() async throws {
		let html: String = "<html><body><main><p>Shared paragraph here.</p><p>Shared paragraph here.</p></main></body></html>"
		let translator: EchoTranslator = .init()
		let (controller, context): (WKWebExtensionController, WKWebExtensionContext) = try await loadExtension()
		controller.delegate = translator
		let configuration: WKWebViewConfiguration = .init()
		configuration.webExtensionController = controller
		var tabs: [PageTab] = []
		let visits: [(site: String, expectedRequests: Int)] = [
			("https://example.com/", 1),
			("https://example.com/", 1),
			("https://example.org/", 2),
		]
		for (site, expectedRequests) in visits {
			try context.setPermissionStatus(.grantedExplicitly, for: WKWebExtension.MatchPattern(string: site + "*"))
			let page: WKWebView = .init(frame: CGRect(x: 0, y: 0, width: 1024, height: 768), configuration: configuration)
			let tab: PageTab = .init(page: page)
			tabs.append(tab)
			context.didOpenTab(tab)
			page.loadHTMLString(html, baseURL: URL(string: site))
			let isTranslated: Bool = await eventually {
				try await Self.body(of: page).components(separatedBy: "譯:Shared paragraph here.").count == 3
			}
			#expect(isTranslated, "兩段都要有譯文")
			#expect(translator.sources.count == expectedRequests, "送翻紀錄：\(translator.sources)")
		}
		withExtendedLifetime((controller, translator, tabs)) {}
	}

	/// 把擴充載進一個不落地儲存的 controller、授予 manifest 要的權限，並等背景頁跑起來。
	private func loadExtension() async throws -> (WKWebExtensionController, WKWebExtensionContext) {
		let webExtension: WKWebExtension = try await .init(resourceBaseURL: Self.resources)
		#expect(webExtension.errors.isEmpty, "manifest 有誤：\(webExtension.errors)")
		let context: WKWebExtensionContext = .init(for: webExtension)
		for permission in webExtension.requestedPermissions {
			context.setPermissionStatus(.grantedExplicitly, for: permission)
		}
		let controller: WKWebExtensionController = .init(configuration: .nonPersistent())
		try controller.load(context)
		try await context.loadBackgroundContent()
		return (controller, context)
	}

	/// 等條件成立；儲存、換圖示與頁面改動都是跨行程的非同步動作，故輪詢、至多約 10 秒。
	private func eventually(_ condition: () async throws -> Bool) async -> Bool {
		for _ in 0 ..< 200 {
			if await (try? condition()) == true { return true }
			try? await Task.sleep(for: .milliseconds(50))
		}
		return false
	}

	/// 頁面目前的 `<body>` 內容。
	private static func body(of page: WKWebView) async throws -> String {
		try await page.evaluateJavaScript("document.body.innerHTML") as? String ?? ""
	}

	/// 工具列按鈕目前的圖示（全域預設、不分分頁），畫成像素供比對。
	private static func toolbarIcon(of context: WKWebExtensionContext) throws -> Data {
		try render(#require(context.action(for: nil)?.icon(for: iconSize)))
	}

	/// 直接讀圖示原始檔。
	private static func icon(named name: String) throws -> NSImage {
		try #require(NSImage(contentsOf: resources.appending(path: name)), "圖示讀不進來：\(name)")
	}

	/// 把圖示畫成 32×32 像素（16pt 的 2x）後取出 RGBA 位元組，供逐一比對。
	private static func render(_ image: NSImage) throws -> Data {
		let side: Int = 32
		let context: CGContext = try #require(
			CGContext(
				data: nil,
				width: side,
				height: side,
				bitsPerComponent: 8,
				bytesPerRow: side * 4,
				space: CGColorSpaceCreateDeviceRGB(),
				bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
			)
		)
		NSGraphicsContext.saveGraphicsState()
		defer { NSGraphicsContext.restoreGraphicsState() }
		NSGraphicsContext.current = .init(cgContext: context, flipped: false)
		image.draw(in: CGRect(x: 0, y: 0, width: side, height: side))
		return try Data(bytes: #require(context.data), count: side * side * 4)
	}
}

// MARK: - 測試輔助

/// 假的 native 端：代替翻譯引擎回覆擴充的送翻訊息，譯文＝原文前面加「譯:」。
@MainActor
private final class EchoTranslator: NSObject, WKWebExtensionControllerDelegate {

	/// 收到的原文，依收到的順序。
	internal private(set) var sources: [String] = []

	/// 回覆 `sendNativeMessage`。
	internal func webExtensionController(
		_: WKWebExtensionController,
		sendMessage message: Any,
		toApplicationWithIdentifier _: String?,
		for _: WKWebExtensionContext,
		replyHandler: @escaping (Any?, (any Error)?) -> Void
	) {
		let request: [String: Any] = message as? [String: Any] ?? [:]
		sources.append(request["source"] as? String ?? "")
		replyHandler(["id": request["id"] ?? "", "text": "譯:\(request["source"] ?? "")"], nil)
	}
}

/// 最小的分頁：擴充的執行環境只收已登記分頁送來的訊息。
@MainActor
private final class PageTab: NSObject, WKWebExtensionTab {

	/// 這個分頁顯示的頁面。
	private let page: WKWebView

	/// 以既有頁面建立分頁。
	internal init(page: WKWebView) {
		self.page = page
	}

	/// 告訴擴充執行環境這個分頁對應哪個頁面。
	internal func webView(for _: WKWebExtensionContext) -> WKWebView? {
		page
	}
}
