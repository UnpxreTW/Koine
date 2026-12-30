//
//  Koine
//
//  Copyright © 2026 Unpxre (GitHub: UnpxreTW)
//  Licensed under the Functional Source License 1.1. See LICENSE for details.
//
//  SPDX-License-Identifier: FSL-1.1-ALv2

import KoineKit

extension LanguagePairStatus {

	/// 已知失敗的種類，供日誌使用；與 `actionableMessage(from:to:)` 同時有值、同時為 `nil`。
	public var failureKind: BridgeFailureKind? {
		switch self {
		case .supported:
			return .languagePackMissing
		case .unsupported:
			return .unsupportedLanguagePair
		case .installed, .undetermined:
			return nil
		}
	}
}
