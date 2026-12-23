//
//  KoineDOMTests
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

import Foundation
import Testing

// MARK: - CodeFenceSplitterTests

private final class CodeFenceSplitterTests {

	/// 圍欄前後的文字各成一段、圍欄含頭尾兩行成一段，換行歸在前一段。
	@Test
	private func `splits prose around a fence`() {
		expectSegments(
			of: "Before\n\n```swift\n    print(\"yes\")\n```\n\nAfter",
			[.prose("Before\n\n"), .code("```swift\n    print(\"yes\")\n```\n"), .prose("\nAfter")]
		)
	}

	/// 沒有圍欄時整份輸入是一段文字，空輸入沒有段落。
	@Test
	private func `keeps unfenced input whole`() {
		expectSegments(of: "One\n\nTwo `inline` three", [.prose("One\n\nTwo `inline` three")])
		expectSegments(of: "", [])
	}

	/// 相鄰的兩道圍欄各自成段，不會併成一段或把中間的文字吃掉。
	@Test
	private func `splits consecutive fences`() {
		expectSegments(
			of: "```\na\n```\nmiddle\n~~~\nb\n~~~",
			[.code("```\na\n```\n"), .prose("middle\n"), .code("~~~\nb\n~~~")]
		)
	}

	/// 收尾要同一種字元、數量不少於開頭，圍欄內才放得下另一道較短或另一種的圍欄。
	@Test
	private func `matches closing fence by marker and length`() {
		expectSegments(
			of: "````\n```\ninner\n```\n````\nAfter",
			[.code("````\n```\ninner\n```\n````\n"), .prose("After")]
		)
		expectSegments(of: "~~~\n```\n~~~\nAfter", [.code("~~~\n```\n~~~\n"), .prose("After")])
		expectSegments(of: "```\na\n`````  \nAfter", [.code("```\na\n`````  \n"), .prose("After")])
	}

	/// 圍欄字元後面還有字的那一行不是收尾。
	@Test
	private func `ignores closing fence with trailing text`() {
		expectSegments(of: "```\n``` not yet\n```\nAfter", [.code("```\n``` not yet\n```\n"), .prose("After")])
	}

	/// 沒有收尾的圍欄算到輸入結束。
	@Test
	private func `extends unclosed fence to the end`() {
		expectSegments(of: "Before\n```\na\n\nb", [.prose("Before\n"), .code("```\na\n\nb")])
	}

	/// 行內以三個反引號包住的詞、不足三個的反引號、行中的反引號都不是圍欄。
	@Test
	private func `ignores inline backticks`() {
		for text in ["```code``` is inline\nAfter", "``\na\n``", "see ```\nAfter", "Line\u{2028}```\nAfter"] {
			expectSegments(of: text, [.prose(text)])
		}
	}

	/// 清單項目內的圍欄：開頭可接在清單符號後，收尾對齊項目內文。
	@Test
	private func `recognizes fences inside list items`() {
		expectSegments(
			of: "- ```sh\n  ls\n  ```\n- next",
			[.code("- ```sh\n  ls\n  ```\n"), .prose("- next")]
		)
		expectSegments(
			of: "1. Run\n\n     ```\n     ls\n     ```\n2. next",
			[.prose("1. Run\n\n"), .code("     ```\n     ls\n     ```\n"), .prose("2. next")]
		)
	}

	/// 頂層圍欄內縮排四欄以上的圍欄字元是程式碼內容，不收尾；tab 以四欄計。
	@Test
	private func `treats deeply indented fence as code`() {
		for indentation in ["    ", "\t"] {
			expectSegments(
				of: "```\n\(indentation)```\nstill code\n```\nAfter",
				[.code("```\n\(indentation)```\nstill code\n```\n"), .prose("After")]
			)
		}
		expectSegments(of: "```\na\n   ```\nAfter", [.code("```\na\n   ```\n"), .prose("After")])
	}

	/// 頂層圍欄自己縮了幾欄，也不放寬收尾的縮排上限。
	@Test
	private func `limits closing indentation regardless of opening`() {
		expectSegments(
			of: "  ```\n    ```\n  code\n  ```\nAfter",
			[.code("  ```\n    ```\n  code\n  ```\n"), .prose("After")]
		)
	}

	/// 清單項目內另起一行的圍欄，收尾上限從項目內文起算；離開項目後恢復成頂層的三欄。
	@Test
	private func `measures closing indentation from list content`() {
		expectSegments(
			of: "1. Run\n   ```\n   ls\n    ```\n\nAfter",
			[.prose("1. Run\n"), .code("   ```\n   ls\n    ```\n"), .prose("\nAfter")]
		)
		expectSegments(
			of: "- a\n  - b\n\n  ```\n  ls\n     ```\nAfter",
			[.prose("- a\n  - b\n\n"), .code("  ```\n  ls\n     ```\n"), .prose("After")]
		)
		expectSegments(
			of: "- a\n\nText\n  ```\n    ```\n  code\n  ```\nAfter",
			[.prose("- a\n\nText\n"), .code("  ```\n    ```\n  code\n  ```\n"), .prose("After")]
		)
	}

	/// 清單項目內沒有收尾的圍欄也算到輸入結束。
	@Test
	private func `extends unclosed list fence to the end`() {
		expectSegments(of: "- ```sh\n  ls\n- next\n\nAfter", [.code("- ```sh\n  ls\n- next\n\nAfter")])
	}

	/// 輸入以縮排的圍欄開頭時，縮排不被輸入解析剝掉，收尾才對得上；沒有圍欄的輸入照舊剝。
	@Test
	private func `keeps leading fence indentation through input resolving`() throws {
		let environment: InputResolver.Environment = .init(
			isInteractiveTerminal: { false },
			readStandardInput: { Data("\n    ```\n    ls\n    ```\nAfter\n".utf8) }
		)
		let standardInput: String = try InputResolver.resolve(positionalText: nil, environment: environment)
		expectSegments(of: standardInput, [.code("    ```\n    ls\n    ```\n"), .prose("After")])
		let positional: String = try InputResolver.resolve(
			positionalText: "\t```\n\tls\n\t```\nAfter",
			environment: environment
		)
		expectSegments(of: positional, [.code("\t```\n\tls\n\t```\n"), .prose("After")])
		let unfenced: String = try InputResolver.resolve(positionalText: "\n    Hello\n", environment: environment)
		#expect(unfenced == "Hello")
	}

	/// CRLF 輸入照樣認得圍欄，換行原樣留下。
	@Test
	private func `preserves carriage return line feeds`() {
		expectSegments(
			of: "Before\r\n```\r\na\r\n```\r\nAfter",
			[.prose("Before\r\n"), .code("```\r\na\r\n```\r\n"), .prose("After")]
		)
	}

	/// 只有圍欄外的文字送翻，送出去的不帶頭尾空白，空行與程式碼原樣接回。
	@Test
	private func `translates only prose`() async {
		var requests: [String] = []
		let output: String = await CodeFenceSplitter.translateProse(
			in: "Before one.\n\nBefore two.\n\n```\n    if (q == \"pain\") print \"yes\"\n```\n\n~~~\nb\n~~~\n\n  After."
		) { prose in
			requests.append(prose)
			return "譯\(requests.count)"
		}
		#expect(requests == ["Before one.\n\nBefore two.", "After."])
		#expect(output == "譯1\n\n```\n    if (q == \"pain\") print \"yes\"\n```\n\n~~~\nb\n~~~\n\n  譯2")
	}

	/// 整份都是程式碼時一次都不送翻；沒有圍欄時整份只送一次。
	@Test
	private func `sends whole unfenced input once and code never`() async {
		var requests: [String] = []
		func translate(_ text: String) -> String {
			requests.append(text)
			return "譯"
		}
		let code: String = await CodeFenceSplitter.translateProse(in: "```\na\n```", using: translate)
		#expect(code == "```\na\n```")
		#expect(requests.isEmpty)
		let prose: String = await CodeFenceSplitter.translateProse(in: "One\n\nTwo", using: translate)
		#expect(prose == "譯")
		#expect(requests == ["One\n\nTwo"])
	}

	/// 任一段翻譯失敗就整份失敗，不輸出半份譯文。
	@Test
	private func `rethrows translation failure`() async {
		await #expect(throws: TranslationFailure.self) {
			try await CodeFenceSplitter.translateProse(in: "One\n```\na\n```\nTwo") { prose in
				guard prose == "One" else { throw TranslationFailure() }
				return prose
			}
		}
	}

	/// 比對切分結果，並確認各段串接後等於原輸入。
	private func expectSegments(
		of text: String,
		_ expected: [CodeFenceSplitter.Segment],
		sourceLocation: SourceLocation = #_sourceLocation
	) {
		let segments: [CodeFenceSplitter.Segment] = CodeFenceSplitter.split(text)
		#expect(segments == expected, sourceLocation: sourceLocation)
		#expect(segments.map(\.text).joined() == text, sourceLocation: sourceLocation)
	}
}

// MARK: - 測試輔助

/// 假翻譯丟出的錯誤。
private struct TranslationFailure: Error {}

extension CodeFenceSplitter.Segment {

	/// 圍欄外的文字段。
	fileprivate static func prose(_ text: String) -> Self {
		.init(text: text, isCode: false)
	}

	/// 圍欄程式碼段。
	fileprivate static func code(_ text: String) -> Self {
		.init(text: text, isCode: true)
	}
}
