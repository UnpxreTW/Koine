//
//  KoineCLI
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Apache License 2.0. See LICENSES/Apache-2.0.txt for details.
//
//  SPDX-License-Identifier: Apache-2.0

/// 把 Markdown 圍欄程式碼從輸入裡切出來，只讓圍欄外的文字送翻。
///
/// 整段連圍欄一起送翻時，引擎會把程式碼當句子譯（`print "yes"` 變成 `print "是的"`）並吃掉縮排。
/// 切開後圍欄內的文字不進引擎，不必事後還原，也就沒有還原失敗的情形。
///
/// 圍欄的認定依 CommonMark：三個以上的反引號或波浪號起頭，由同一種字元、數量不少於開頭的一行收尾；
/// 沒有收尾就算到輸入結束。清單項目內的圍欄也認。
///
/// - Note: 逐行判斷、不建完整的區塊結構，與 CommonMark 的主要差異：
///   - 引用區塊內的圍欄（每行以 `>` 起頭）不認，照一般文字送翻。
///   - 清單項目內沒有收尾的圍欄也算到輸入結束，不在項目結束處停。
///   - 縮排四欄以上的圍欄字元一律當圍欄開頭，不當縮排程式碼。
///   - 折行後沒縮排的項目、同一行的多層清單、符號後直接換行的項目，內文欄寬會少算；
///     收尾行若縮四欄以上就可能認不出來，後面的文字跟著不翻。
internal enum CodeFenceSplitter {

	/// 切開後的一段；依序串接所有段落的 `text` 等於原輸入。
	internal struct Segment: Equatable {

		/// 原文片段，換行與縮排都保留；程式碼段含頭尾兩行圍欄。
		internal let text: String

		/// 是否為圍欄程式碼。
		internal let isCode: Bool
	}

	/// 依圍欄切開輸入；沒有圍欄時回單一文字段，空輸入回空陣列。
	internal static func split(_ text: String) -> [Segment] {
		var segments: [Segment] = []
		var fence: Fence?
		var list: ListContext = .init()
		var segmentStart: String.Index = text.startIndex
		var lineStart: String.Index = text.startIndex

		func finishSegment(at end: String.Index, isCode: Bool) {
			guard segmentStart < end else { return }
			segments.append(.init(text: String(text[segmentStart ..< end]), isCode: isCode))
			segmentStart = end
		}

		while lineStart < text.endIndex {
			let lineEnd: String.Index = text[lineStart...].firstIndex(where: isLineBreak) ?? text.endIndex
			let nextLineStart: String.Index = lineEnd < text.endIndex ? text.index(after: lineEnd) : lineEnd
			let line: Substring = text[lineStart ..< lineEnd]
			if let openFence: Fence = fence {
				if openFence.isClosed(by: line) {
					finishSegment(at: nextLineStart, isCode: true)
					fence = nil
				}
			} else {
				list.advance(to: line)
				if let openingFence: Fence = .init(openedBy: line, containerWidth: list.contentWidth) {
					finishSegment(at: lineStart, isCode: false)
					fence = openingFence
				}
			}
			lineStart = nextLineStart
		}
		finishSegment(at: text.endIndex, isCode: fence != nil)
		return segments
	}

	/// 逐段翻譯圍欄外的文字、圍欄內原樣留下，再依序接回一份。
	///
	/// 送翻前剝掉每段頭尾的空白、譯完原樣補回：段落與圍欄之間的空行屬於版面，引擎不保證留住。
	///
	/// - Parameters:
	///   - text: 完整輸入。
	///   - translate: 翻譯單一文字段；只剩空白的段落不會呼叫它。
	internal static func translateProse(
		in text: String,
		using translate: (String) async throws -> String
	) async rethrows -> String {
		var output: String = ""
		for segment in split(text) {
			guard
				!segment.isCode,
				let first: String.Index = segment.text.firstIndex(where: { !$0.isWhitespace }),
				let last: String.Index = segment.text.lastIndex(where: { !$0.isWhitespace })
			else {
				output += segment.text
				continue
			}
			output += segment.text[..<first]
			output += try await translate(String(segment.text[first ... last]))
			output += segment.text[segment.text.index(after: last)...]
		}
		return output
	}

	/// 只認 CommonMark 的三種換行；`Character.isNewline` 另含 U+2028 等字元，會把行中的反引號誤認成行首。
	private static func isLineBreak(_ character: Character) -> Bool {
		character == "\n" || character == "\r\n" || character == "\r"
	}

	/// 該行開頭的空白與清單符號；都沒有時回空字串。
	private static func containerPrefix(of line: Substring) -> Substring {
		line.prefixMatch(of: #/[ \t]*(?:(?:[-+*]|[0-9]{1,9}[.)])[ \t]+)*/#)?.output ?? line.prefix(0)
	}

	/// 前導字元佔的欄寬；tab 對齊到下一個四的倍數。
	private static func columnWidth(of prefix: Substring) -> Int {
		prefix.reduce(0) { width, character in
			character == "\t" ? width + 4 - width % 4 : width + 1
		}
	}

	/// 目前所在的清單項目，逐行更新；圍欄自成一行時，單看那一行分不出它屬不屬於某個項目。
	private struct ListContext {

		/// 由外到內各層項目的內文欄寬。
		private var contentWidths: [Int] = []

		/// 最內層項目的內文欄寬；不在清單內為零。
		fileprivate var contentWidth: Int { contentWidths.last ?? 0 }

		/// 縮排不到項目內文的行離開該項目，帶清單符號的行進入新項目；空白行不影響。
		fileprivate mutating func advance(to line: Substring) {
			let indentation: Substring = line.prefix { $0 == " " || $0 == "\t" }
			guard indentation.endIndex < line.endIndex else { return }
			let indentationWidth: Int = columnWidth(of: indentation)
			contentWidths.removeAll { $0 > indentationWidth }
			let prefix: Substring = containerPrefix(of: line)
			if prefix.endIndex > indentation.endIndex {
				contentWidths.append(columnWidth(of: prefix))
			}
		}
	}

	/// 一道已開啟的圍欄，留著判斷哪一行能收尾。
	private struct Fence {

		/// 圍欄字元：反引號或波浪號。
		private let marker: Character

		/// 開頭的字元數；收尾不得少於它，圍欄內才放得下較短的圍欄。
		private let length: Int

		/// 收尾行的縮排上限；更深的是程式碼內容。
		///
		/// 從所在項目的內文欄寬起算三欄，頂層為三欄，與開頭縮多少無關；開頭比這更深時改從開頭起算。
		private let closingIndentationLimit: Int

		/// 該行不是圍欄開頭時回 `nil`。
		///
		/// 反引號圍欄的語言標示不得再含反引號，否則整行是行內程式碼（例如三個反引號包住一個詞）。
		///
		/// - Parameters:
		///   - line: 不含換行的一行。
		///   - containerWidth: 所在清單項目的內文欄寬，頂層為零。
		fileprivate init?(openedBy line: Substring, containerWidth: Int) {
			let prefix: Substring = containerPrefix(of: line)
			let content: Substring = line[prefix.endIndex...]
			guard
				let marker: Character = content.first,
				marker == "`" || marker == "~"
			else { return nil }
			let run: Substring = content.prefix { $0 == marker }
			guard
				run.count >= 3,
				marker == "~" || !content[run.endIndex...].contains("`")
			else { return nil }
			self.marker = marker
			self.length = run.count
			let indentation: Int = columnWidth(of: prefix)
			self.closingIndentationLimit = max(containerWidth, indentation > containerWidth + 3 ? indentation : 0) + 3
		}

		/// 收尾行只有圍欄字元與空白，縮排不超過上限。
		fileprivate func isClosed(by line: Substring) -> Bool {
			let content: Substring = line.drop { $0 == " " || $0 == "\t" }
			let run: Substring = content.prefix { $0 == marker }
			return run.count >= length
				&& content[run.endIndex...].allSatisfy { $0 == " " || $0 == "\t" }
				&& columnWidth(of: line[..<content.startIndex]) <= closingIndentationLimit
		}
	}
}
