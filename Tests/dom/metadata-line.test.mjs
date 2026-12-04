// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 跑道 A（linkedom）：中繼資料行整行不送翻。
//
// 留言頁每則留言上方那一行（使用者名、相對時間、分隔符、動作連結）與文章列表的資訊列
// （分數、作者、時間、留言數）翻了只會在每則底下多掛一行譯文，使用者名還被當句子送翻。
// 這種行整段 `skipped`、不送翻、不插譯文。
//
// 本檔的兩面都要釘：**該擋的擋**（有結構時間標記、其餘只有短連結、短時間項與分隔／計數）；
// **不該擋的一個字都不動**——沒有結構時間標記的同形行、標題清單、句中夾連結的 prose、
// 帶時間標記的元素包住整段文字、以數字開頭的一般句子、§P5 會拆的純連結 run。
// 判準只看結構訊號，不靠「58 days ago」這種文字形狀。
//
// `<time>` 在真瀏覽器是 inline；跑道 A 的 display stub 預設把它當 block，故樣本一律標 `data-d`。

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { koine, stubGetStyle, assertSame } from "./helpers.mjs";

function docFrom(bodyHtml) {
	const { document } = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
	return document;
}

/** 只留文字段：時間戳的 `title` 會另成屬性段，那是屬性軸的事、不在本檔斷言範圍。 */
function textSegments(doc) {
	const ctx = koine.makeContext({ getStyle: stubGetStyle });
	return koine.collectSegments(doc.body, ctx, { walkId: 1 }).filter((s) => s.kind !== "attribute");
}

const DRAFT = (s) => `譯‹${s.source}›`;
function draftPending(segs) {
	for (const s of segs) {
		if (s.state === koine.SegmentState.PENDING) {
			s.draft = DRAFT(s);
			s.state = koine.SegmentState.DRAFTED;
		}
	}
	return segs;
}

/** 整段 skipped、理由是中繼資料行、插回時一個字都不寫。 */
function assertSkippedLine(doc, block) {
	const before = doc.body.innerHTML;
	const segs = textSegments(doc);
	assert.equal(segs.length, 1, "整行仍是一段（不拆）");
	assertSame(segs[0].anchor.block, block, "anchor 是該行的 block");
	assert.equal(segs[0].state, koine.SegmentState.SKIPPED);
	assert.equal(segs[0].meta.skipReason, "metadata-line");
	assert.equal(koine.insertTranslations(draftPending(segs)).length, 0, "不插譯文");
	assert.equal(doc.body.innerHTML, before, "DOM 一個字都不動");
}

/** 維持現行：仍有段送翻。 */
function assertStillTranslated(doc) {
	const segs = textSegments(doc);
	assert.ok(segs.length >= 1, "前提：有採到段");
	for (const s of segs) {
		assert.notEqual(s.meta && s.meta.skipReason, "metadata-line", `「${s.source}」不得被當中繼資料行`);
	}
	assert.ok(segs.some((s) => s.state === koine.SegmentState.PENDING), "仍有段送翻");
	return segs;
}

// ---------------------------------------------------------------------------
// M1–M3：該擋的形狀
// ---------------------------------------------------------------------------

test("M1 使用者名連結＋ISO 形 `title` 包住的相對時間連結＋分隔符＋動作連結 ⇒ 整行不送翻", () => {
	const doc = docFrom(`<div class="head">`
		+ `<a href="/user?id=ana">ana_dev</a> `
		+ `<span title="2026-10-04T08:40:25"><a href="/item?id=2">59 days ago</a></span>`
		+ ` | <a href="/item?id=1">parent</a> | <a href="#">[–]</a>`
		+ `</div>`);
	assertSkippedLine(doc, doc.querySelector("div"));
});

test("M2 作者連結 · `<time datetime>` · 留言數連結 ⇒ 整行不送翻", () => {
	const doc = docFrom(`<p>`
		+ `<a href="/u/lin">Lin</a> · `
		+ `<time data-d="inline" datetime="2026-11-30">Nov 30</time> · `
		+ `<a href="#comments">12 comments</a>`
		+ `</p>`);
	assertSkippedLine(doc, doc.querySelector("p"));
});

test("M3 數量片語的非連結文字（`123 points by`）＋使用者名連結＋時間標記＋留言數連結 ⇒ 整行不送翻", () => {
	const doc = docFrom(`<div class="sub">`
		+ `<span>123 points</span> by <a href="/user?id=kim">kim</a> `
		+ `<span title="2026-12-01T10:00:00"><a href="/item?id=3">4 hours ago</a></span>`
		+ ` | <a href="/item?id=3">46 comments</a>`
		+ `</div>`);
	assertSkippedLine(doc, doc.querySelector("div"));
});

// ---------------------------------------------------------------------------
// M4–M8、M10–M15：不該擋的形狀（維持現行）；M16、M19：現況記錄
// ---------------------------------------------------------------------------

test("M4 同形行但沒有結構時間標記 ⇒ 維持現行（判準不靠「59 days ago」這種文字形狀）", () => {
	const doc = docFrom(`<div class="head">`
		+ `<a href="/user?id=ana">ana_dev</a> `
		+ `<span><a href="/item?id=2">59 days ago</a></span>`
		+ ` | <a href="#">[–]</a>`
		+ `</div>`);
	assertStillTranslated(doc);
});

test("M5 帶 `<time>` 的文章標題清單（連結超過三個詞）⇒ 維持現行", () => {
	const doc = docFrom(`<ul>`
		+ `<li><a href="/p/1">Notes on building a translation layer</a> · <time data-d="inline" datetime="2026-11-02">Nov 2</time></li>`
		+ `<li><a href="/p/2">Why the parser rewrite took a year</a> · <time data-d="inline" datetime="2026-10-12">Oct 12</time></li>`
		+ `</ul>`);
	const segs = assertStillTranslated(doc);
	assert.equal(segs.filter((s) => s.state === koine.SegmentState.PENDING).length, 2, "兩項標題都照常送翻");
});

test("M6 不以空白分詞的標題連結＋`<time>` ⇒ 維持現行（連結字數以漢字／假名計）", () => {
	// 一整串日文標題只算一個「詞」，只看詞數會把這種清單整行擋掉。
	const doc = docFrom(`<ul>`
		+ `<li><a href="/p/1">翻訳レイヤーを作るときのメモ</a> · <time data-d="inline" datetime="2026-11-02">11月2日</time></li>`
		+ `</ul>`);
	assertStillTranslated(doc);
});

test("M7 §P5 會拆的純連結 run 裡出現帶時間標記的連結 ⇒ 仍由 §P5 拆單元（本判準排在 §P5 之後）", () => {
	const doc = docFrom(`<p>`
		+ `<a href="/archive/2026">Archive</a><br />`
		+ `<a href="/latest" title="2026-12-01T09:00:00">Latest</a>`
		+ `</p>`);
	const segs = textSegments(doc);
	assert.equal(segs.length, 2, "照 §P5 逐連結各成一段");
	const links = [...doc.querySelectorAll("a")];
	for (const [i, seg] of segs.entries()) {
		assertSame(seg.anchor.block, links[i], `第 ${i + 1} 段的 anchor 是自己的 <a>`);
		assert.equal(seg.state, koine.SegmentState.PENDING);
	}
});

test("M8 句中夾連結的 prose 帶 `<time>` ⇒ 維持現行（殘餘文字不是分隔或計數）", () => {
	const doc = docFrom(`<p>Posted by <a href="/u/lin">Lin</a> on `
		+ `<time data-d="inline" datetime="2026-11-30">Nov 30</time>, after the release went out.</p>`);
	assertStillTranslated(doc);
});

test("M10 帶 `datetime` 的 `<ins>` ⇒ 不算時間標記、維持現行（`datetime` 只在 `<time>` 上算）", () => {
	// 增補文字刻意取短：長文字會先被時間項的長度閘擋下，就釘不住 `datetime` 這一條。
	const doc = docFrom(`<p><a href="/changes">Update</a>: <ins datetime="2024-03-01">v2 API</ins></p>`);
	assertStillTranslated(doc);
});

test("M11 只有 `<del datetime>` 與 `<ins datetime>`、沒有連結 ⇒ 維持現行", () => {
	const doc = docFrom(`<p><del datetime="2024-03-01">Old pricing applies</del> `
		+ `<ins datetime="2024-03-02">New pricing applies from March</ins></p>`);
	assertStillTranslated(doc);
});

test("M12 ISO 形 `title` 的元素包住整段文字 ⇒ 維持現行（時間項同受短閘）", () => {
	const doc = docFrom(`<p><a href="/u/alice">alice</a> `
		+ `<span title="2024-05-01T12:00:00">wrote that the deployment broke production last night</span></p>`);
	assertStillTranslated(doc);
});

test("M13 `title` 以日期開頭但不是日期時間 ⇒ 不算時間標記、維持現行", () => {
	const doc = docFrom(`<div><a href="/u/alice">alice</a> `
		+ `<span title="2024-01-15-report.pdf"><a href="/f/1">report</a></span> | <a href="#">reply</a></div>`);
	assertStillTranslated(doc);
});

test("M14 數字開頭的中文長句＋短連結＋`<time>` ⇒ 維持現行（中日韓計數單位有字數上限）", () => {
	const doc = docFrom(`<p>2024年我們推出了全新的訂閱方案詳情請見 <a href="/plans">這裡</a> `
		+ `<time data-d="inline" datetime="2024-01-01">1月1日</time></p>`);
	assertStillTranslated(doc);
});

test("M15 數字開頭的英文句子（`3 people liked`）＋短連結＋`<time>` ⇒ 維持現行（英文只認計數單位）", () => {
	const doc = docFrom(`<p>3 people liked <a href="/p/9">this post</a> `
		+ `<time data-d="inline" datetime="2024-01-01">today</time></p>`);
	assertStillTranslated(doc);
});

test("M16 現況記錄：三詞以內的標題連結＋`<time>` 與使用者名同形、整行不送翻", () => {
	// 判準不區分使用者名與短標題；這一條記下現況，日後要收窄時這條會先轉紅。
	const doc = docFrom(`<ul><li><a href="/p/1">Why I Quit</a> `
		+ `<time data-d="inline" datetime="2024-01-01">Jan 1, 2024</time></li></ul>`);
	assertSkippedLine(doc, doc.querySelector("li"));
});

test("M19 現況記錄：只有兩個時間項、沒有連結的日期區間 ⇒ 整行不送翻", () => {
	// 項目數把時間項也算進去，兩個時間項就滿足「至少兩項」；日期因此維持原文。
	// 這一條記下現況，日後要求至少一個連結時這條會先轉紅。
	const doc = docFrom(`<p><time data-d="inline" datetime="2026-11-30">Nov 30</time> – `
		+ `<time data-d="inline" datetime="2026-12-02">Dec 2</time></p>`);
	assertSkippedLine(doc, doc.querySelector("p"));
});

// ---------------------------------------------------------------------------
// M9、M17、M18：純函式層
// ---------------------------------------------------------------------------

test("M9 isMetadataLine：項目數、結構時間標記、連結與時間項長度、殘餘文字逐條", () => {
	const doc = docFrom("");
	const ctx = koine.makeContext({ getStyle: stubGetStyle });
	const labelOf = (n) => koine.classifyNode(n, ctx);
	const judge = (html) => {
		const p = doc.createElement("p");
		p.innerHTML = html;
		return koine.isMetadataLine([...p.childNodes], labelOf);
	};
	const time = `<time data-d="inline" datetime="2026-11-30">Nov 30</time>`;
	assert.equal(judge(`<a href="#">Lin</a> · ${time}`), true, "連結＋時間項＝兩項");
	assert.equal(judge(`${time}`), false, "只有時間項＝一項");
	assert.equal(judge(`<a href="#">Lin</a> · <a href="#">reply</a>`), false, "沒有結構時間標記");
	assert.equal(judge(`<a href="#">Lin</a> · <span title="Nov 30">Nov 30</span>`), false, "非 ISO 形的 title 不算");
	assert.equal(judge(`<a href="#">Lin</a> · <span title="2026-11-30">Nov 30</span>`), true, "ISO 形的 title 算");
	assert.equal(judge(`<a href="#">four words in here</a> · ${time}`), false, "連結超過三個詞");
	assert.equal(judge(`<a href="#">王小明</a> · ${time}`), true, "漢字四個以內的連結算短");
	assert.equal(judge(`<a href="#">很長的中文標題</a> · ${time}`), false, "漢字超過四個不算短");
	assert.equal(judge(`<a href="#">Lin</a> · ${time} · 46 comments`), true, "數量片語算計數");
	assert.equal(judge(`<a href="#">Lin</a> · ${time} · see the full thread`), false, "一般文字不算");
	assert.equal(judge(`<a href="#">Lin</a> · <span title="2026-11-30">a sentence that runs long</span>`), false,
		"時間項超過三個詞");
	assert.equal(judge(`<a href="#">Lin</a> · ${time} · 3 people`), false, "計數單位以外的詞不算");
});

test("M17 isTimeMarker：`<time>` 的值與 `title` 都要整段是 ISO 8601 日期（時間）形", () => {
	const doc = docFrom("");
	const el = (html) => {
		const p = doc.createElement("p");
		p.innerHTML = html;
		return p.firstElementChild;
	};
	const marker = (html) => koine.isTimeMarker(el(html));
	assert.equal(marker(`<time datetime="2026-11-30">Nov 30</time>`), true, "日期");
	assert.equal(marker(`<time datetime="2026-11-30T08:40:25.123+08:00">x</time>`), true, "時間、小數秒、時區");
	assert.equal(marker(`<time datetime="2026-11-30T08:40Z">x</time>`), true, "UTC");
	assert.equal(marker(`<time datetime="Nov 30">Nov 30</time>`), false, "`datetime` 不是 ISO 形");
	assert.equal(marker(`<time>2026-11-30</time>`), true, "沒有 `datetime` 時看文字");
	assert.equal(marker(`<time>Nov 30</time>`), false, "沒有 `datetime`、文字也不是 ISO 形");
	assert.equal(marker(`<ins datetime="2026-11-30">x</ins>`), false, "`datetime` 只在 `<time>` 上算");
	assert.equal(marker(`<span datetime="2026-11-30">x</span>`), false, "`datetime` 只在 `<time>` 上算");
	assert.equal(marker(`<span title="2026-10-04T08:40:25">x</span>`), true, "ISO 形 `title`");
	assert.equal(marker(`<span title="2024-01-15-report.pdf">x</span>`), false, "`title` 只以日期開頭不算");
	assert.equal(marker(`<span title="2026-10-04T08:40:25 1759567225">x</span>`), false, "`title` 日期時間後還有別的不算");
});

test("M18 isCountPhrase：英文只認計數單位清單、中日韓單位有字數上限", () => {
	for (const unit of koine.METADATA_COUNT_UNITS) {
		assert.equal(koine.isCountPhrase(`12 ${unit}`), true, `清單內：12 ${unit}`);
		assert.equal(koine.isCountPhrase(`12 ${unit} by`), true, `清單內接 by：12 ${unit} by`);
	}
	assert.equal(koine.isCountPhrase("1 Point"), true, "不分大小寫");
	assert.equal(koine.isCountPhrase("1,234 points"), true, "千分位");
	assert.equal(koine.isCountPhrase("3 people"), false, "清單外的詞");
	assert.equal(koine.isCountPhrase("3 people liked"), false, "數字開頭的句子");
	assert.equal(koine.isCountPhrase("12 comments ago"), false, "計數單位後只接受 by");
	assert.equal(koine.isCountPhrase("12 則留言"), true, "中文計數單位");
	assert.equal(koine.isCountPhrase("12件のコメント"), false, "中日韓單位超過四個字");
	assert.equal(koine.isCountPhrase("2024年我們推出了全新的訂閱方案"), false, "數字開頭的中文長句");
});
