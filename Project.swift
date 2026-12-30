import ProjectDescription

let project = Project(
	name: "Koine",
	organizationName: "Unpxre",
	options: .options(
		defaultKnownRegions: ["zh-Hant"],
		developmentRegion: "zh-Hant"
	),
	packages: [
		.remote(
			url: "https://github.com/UnpxreTW/KoineKit",
			requirement: .revision("56bc4a6e0fc2d3b04058d43a11a4ca7d197b4d7c")
		),
		.remote(
			url: "https://github.com/UnpxreTW/SwiftStyleKit",
			requirement: .upToNextMajor(from: "2.0.0")
		),
		.remote(
			url: "https://github.com/apple/swift-argument-parser",
			requirement: .upToNextMajor(from: "1.5.0")
		),
		.remote(
			url: "https://github.com/UnpxreTW/SwiftCharacterizationKit",
			requirement: .revision("f4adc42bad5e7de9cb129346d1b2d29991ad3af5")
		),
	],
	// 語言模式 6：查得出的資料競爭在編譯期報錯。設在專案層，各 target（含測試）一體適用。
	settings: .settings(base: ["SWIFT_VERSION": "6.0"]),
	targets: [
		// Host App：Safari Web Extension 的容器殼（引導啟用、提示語言包），翻譯本體在 Extension。
		.target(
			name: "KoineApp",
			destinations: .macOS,
			product: .app,
			bundleId: "me.unpxre.koine",
			deploymentTargets: .macOS("26.0"),
			infoPlist: .extendingDefault(with: [
				"CFBundleDisplayName": "雅言",
			]),
			sources: ["Sources/App/**/*.swift"],
			entitlements: .dictionary([
				"com.apple.security.app-sandbox": true,
			]),
			dependencies: [
				.target(name: "KoineExtension"),
				.package(product: "SwiftStyleLint", type: .plugin),
			]
		),
		// Safari Web Extension：native handler 把訊息交給核心 Koine，翻譯走 KoineKit。
		.target(
			name: "KoineExtension",
			destinations: .macOS,
			product: .appExtension,
			bundleId: "me.unpxre.koine.Extension",
			deploymentTargets: .macOS("26.0"),
			infoPlist: .extendingDefault(with: [
				"CFBundleDisplayName": "雅言",
				"NSExtension": [
					"NSExtensionPointIdentifier": "com.apple.Safari.web-extension",
					"NSExtensionPrincipalClass": "$(PRODUCT_MODULE_NAME).SafariWebExtensionHandler",
				],
			]),
			sources: ["Sources/Extension/**/*.swift", "Sources/Koine/**/*.swift"],
			resources: ["Sources/Extension/Resources/**"],
			// App Extension 硬性要求 App Sandbox——缺它 pluginkit 直接拒收、Safari 看不到擴充。
			entitlements: .dictionary([
				"com.apple.security.app-sandbox": true,
			]),
			dependencies: [
				.package(product: "KoineKit"),
				.package(product: "SwiftStyleLint", type: .plugin),
			]
		),
		// 核心庫：Safari 擴充的訊息解析、來源語取捨與日誌分類；翻譯引擎在 KoineKit 套件。
		.target(
			name: "Koine",
			destinations: .macOS,
			product: .staticFramework,
			bundleId: "me.unpxre.koine.core",
			deploymentTargets: .macOS("26.0"),
			sources: ["Sources/Koine/**/*.swift"],
			dependencies: [
				.package(product: "KoineKit"),
				.package(product: "SwiftStyleLint", type: .plugin),
			]
		),
		// CLI 包裝：argument-parser 入口，委派 KoineKit。
		// target 名 KoineCLI——避開與核心庫 Koine 在大小寫不敏感檔案系統的建置目錄 / 模組碰撞；
		// 執行檔名以 productName 固定為 koine，命令名由 CommandConfiguration 固定為 koine。
		// PRODUCT_MODULE_NAME 須顯式設回 KoineCLI：否則從 productName 推導出 module 名 koine，
		// 其 koine.swiftmodule 落在 build products 平面目錄、incremental build 時 `import Koine`
		// 大小寫不敏感誤中而炸 "cannot load module 'koine' as 'Koine'"（clean build 看不到）。
		.target(
			name: "KoineCLI",
			destinations: .macOS,
			product: .commandLineTool,
			productName: "koine",
			bundleId: "me.unpxre.koine.cli",
			deploymentTargets: .macOS("26.0"),
			sources: ["Sources/CLI/**/*.swift"],
			dependencies: [
				.package(product: "KoineKit"),
				.package(product: "ArgumentParser"),
				.package(product: "SwiftStyleLint", type: .plugin),
			],
			settings: .settings(base: ["PRODUCT_MODULE_NAME": "KoineCLI"])
		),
		// 採集層跑道 B：WKWebView（真 WebKit）載 fixture + 注入 content.js + 讀回 Segment JSON 比 golden。
		// 測 computed-display 依賴規則（linkedom 跑道 A 無法涵蓋）。logic test、走 platform=macOS、不依賴 simulator。
		// 亦承載核心 bridge 邏輯單測（BridgeTranslator，注入 mock TranslationEngine）→ 依賴核心庫 Koine 與 KoineKit。
		.target(
			name: "KoineDOMTests",
			destinations: .macOS,
			product: .unitTests,
			bundleId: "me.unpxre.koine.domtests",
			deploymentTargets: .macOS("26.0"),
			// KoineCLI 是 .commandLineTool（可執行檔），無法以 target dependency 連結進測試 bundle
			// （連結器找不到符號）——CodeFenceSplitter／InputResolver／RuntimeError／KoineCLI 直接把原始檔納入本
			// target 編譯，與 KoineCLI target 各自獨立編譯一份，非共用二進位。
			// Sources/CLI/Entry.swift 刻意不列入：`@main` 進測試 bundle 會多出一個進入點。
			sources: [
				"Tests/KoineDOMTests/**/*.swift",
				"Sources/CLI/CodeFenceSplitter.swift",
				"Sources/CLI/InputResolver.swift",
				"Sources/CLI/RuntimeError.swift",
				"Sources/CLI/KoineCLI.swift",
			],
			dependencies: [
				.target(name: "Koine"),
				.package(product: "KoineKit"),
				.package(product: "ArgumentParser"),
				.package(product: "CharacterizationSupport"),
				.package(product: "SwiftStyleLint", type: .plugin),
			]
		),
	],
	// Tuist 自動 scheme 生成漏了 KoineApp（KoineExtension / KoineCLI 都有）——顯式宣告補上。
	schemes: [
		.scheme(
			name: "KoineApp",
			buildAction: .buildAction(targets: ["KoineApp"]),
			runAction: .runAction(executable: "KoineApp")
		),
	]
)
