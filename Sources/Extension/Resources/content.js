// SPDX-FileCopyrightText: 2026 Unpxre (GitHub: UnpxreTW)
// SPDX-License-Identifier: Apache-2.0
//
// 雅言 Koine — M1 DOM 採集層（content script，注入每個頁面）。
//
// 設計來源：SPEC-collect-layer（採集核心＝兩遍 walk + inline buffer flush、
// 採集產物＝Segment IR、block/inline 判斷＝computed display + FORCE_BLOCK 白名單）。
//
// 通用腳本（universal script）：
//   - Safari 載入為 classic content script（無 import/export 語法）。
//   - node --test 以 ESM 副作用載入，純函式經 globalThis.__koine__ 取用。
//   - 自動執行的 main() 用 typeof document/browser 守門，node 載入時不觸發。
//   - getComputedStyle 一律走 ctx.getStyle 注入，跑道 A（linkedom）可餵 stub。

"use strict";

// ============================================================================
// §2.3 / §3.1 / §3.2 三張集合（照抄 Read Frog 原始值、不偷加）
// ============================================================================

/** §2.3 FORCE_BLOCK_TAGS — 白名單一律當 block（Read Frog 原始 25 個）。 */
const FORCE_BLOCK_TAGS = new Set([
	"BODY", "H1", "H2", "H3", "H4", "H5", "H6", "BR",
	"FORM", "SELECT", "BUTTON", "LABEL", "UL", "OL", "LI",
	"BLOCKQUOTE", "PRE", "ARTICLE", "SECTION", "FIGURE", "FIGCAPTION",
	"HEADER", "FOOTER", "MAIN", "NAV",
]);

/** §3.1 SKIP_SUBTREE_TAGS — 整棵跳過、不採集不翻。 */
const SKIP_SUBTREE_TAGS = new Set([
	"SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE",
	"TEXTAREA", "INPUT", "OPTION", "OPTGROUP",
	"SVG", "CANVAS", "AUDIO", "VIDEO", "IMG", "SOURCE", "TRACK",
	"IFRAME", "OBJECT", "EMBED",
	"HEAD", "TITLE", "META", "LINK", "BASE",
	"HR", "RT", "RP",
]);

/** §3.2 OPAQUE_INLINE_TAGS — 不展開、textContent 併入父段（不可分割原子）。 */
const OPAQUE_INLINE_TAGS = new Set(["CODE", "TIME"]);

/**
 * §3.9 ATTRIBUTE_TARGETS — 帶「使用者讀得到的文字」的屬性白名單（標籤 → 屬性名）。
 *
 * 這三個標籤都在 SKIP_SUBTREE_TAGS 裡：它們沒有可採集的子文字（`<img>`／`<input>` 是空元素、
 * `<textarea>` 的內容是使用者輸入不能翻），但屬性上掛的字**是**頁面上讀得到的介面文字——圖片
 * 讀不出來時的替代說明、輸入框的提示、按鈕面板上的字。整頁翻完後這批字仍是原文，是可見的漏譯。
 *
 * `<area alt>` 刻意不收：規範的 UA 樣式表給 `area { display: none }`，真瀏覽器裡它一律被
 * `classifyNode` [9] 擋掉，收了也只會是永遠走不到的碼。
 *
 * 白名單依標籤收窄、不是「見到屬性就收」：同一個 `value` 在 `<input type="text">` 上是使用者
 * 資料（翻了就是竄改表單內容），只有按鈕型 input 的 `value` 才可能是面板文字。按鈕型裡 `submit`
 * 還要再扣掉一種——它按下去會把自己的 `(name, value)` 一起送出，見 attributeApplies。
 */
const ATTRIBUTE_TARGETS = new Map([
	["IMG", ["alt"]],
	["TEXTAREA", ["placeholder"]],
	["INPUT", ["alt", "placeholder", "value"]],
]);

/**
 * §3.9 `title` 是全域屬性、不掛在任何標籤上，故不進上面那張表。
 *
 * 宿主資格另有一條（見 collectAttributes 的 `walked`）：**被走訪到的元素**恆可採——它已過
 * classifyNode 的全部自身閘（隱藏／`translate="no"`／`display:none`／自身 lang 已達標）。
 * 「被走訪到」含被攤平的 `display:contents` 容器：它本身不會被 yield 給採集迴圈，改由
 * effectiveChildren 在攤平當下採一次（見該函式）。
 * 因標籤黑名單整棵跳過的元素只有上表那三個宿主可採；`<script>`／`<head>`／`<meta>` 的 tooltip
 * 根本不顯示，`<svg>`／`<pre>` 這類「整棵視為不可採內容」的 tooltip 留作日後的擴充點。
 */
const GLOBAL_ATTRIBUTE_TARGET = "title";

/** §3.9 走訪熱路徑上的前置守衛：沒有 `title` 的元素連屬性採集都不必進（見 collect）。 */
function hasOwnTitle(el) {
	return typeof el.hasAttribute === "function" && el.hasAttribute(GLOBAL_ATTRIBUTE_TARGET);
}

/** §3.9 `value` 是面板文字（而非使用者資料）的 input 型別。 */
const VALUE_AS_LABEL_INPUT_TYPES = new Set(["button", "submit", "reset"]);

/**
 * §3.9 這顆 `<input>` 的 `value` 會不會跟著表單送出。
 *
 * `button`／`reset` 從不參與送出、`image` 送的是 `name.x`／`name.y`（值不進去），只有 `submit`
 * 會把自己的 `(name, value)` 附進 form data set——前提是它有非空的 `name`（規範建構 entry list
 * 時，`name` 缺席或為空字串的欄位一律跳過）。這種按鈕的 `value` 同時是面板文字**和**送給伺服端
 * 的指令值（`<input type="submit" name="commit" value="Save">` 是常見框架的預設輸出），覆寫它
 * 等於改掉送出的資料：伺服端依 value 分派的分支會失配，前端以 `btn.value === "Show"` 判狀態的
 * 碼也一起失效。⇒ 這種按鈕整顆不採，寧可漏譯一顆按鈕，不竄改使用者送出的內容。
 * @param {Element} el
 * @param {string} type 已正規化的 `type` 值
 * @returns {boolean}
 */
function valueIsSubmittedWithForm(el, type) {
	return type === "submit" && (el.getAttribute("name") || "") !== "";
}
/** §3.9 `placeholder` 有意義的 input 型別（白名單、不是黑名單：新型別預設不收）。 */
const PLACEHOLDER_INPUT_TYPES = new Set([
	"text", "search", "url", "tel", "email", "password", "number",
]);

/**
 * §3.9 屬性適用性：白名單過了標籤層，這裡再過 `<input type>` 那一層。
 * 非 INPUT 的組合（`<img alt>`／`<area alt>`／`<textarea placeholder>`）恆成立。
 * 全域屬性（`title`）不受 `<input type>` 那層收窄，在最前面提前 return。
 * @param {Element} el
 * @param {string} attr
 * @returns {boolean}
 */
function attributeApplies(el, attr) {
	if (attr === GLOBAL_ATTRIBUTE_TARGET) return true;   // 全域屬性，不受 <input type> 那層收窄
	if (el.tagName !== "INPUT") return true;
	// 缺 type 的 `<input>` 依規範等同 type="text"。
	const type = (el.getAttribute("type") || "text").toLowerCase().trim();
	if (attr === "alt") return type === "image";                          // 圖片按鈕的替代文字
	// 按鈕面板文字，但扣掉會把 value 一起送出的具名 submit（見 valueIsSubmittedWithForm）。
	if (attr === "value") {
		return VALUE_AS_LABEL_INPUT_TYPES.has(type) && !valueIsSubmittedWithForm(el, type);
	}
	if (attr === "placeholder") return PLACEHOLDER_INPUT_TYPES.has(type);
	return false;
}

/** §3.9 屬性軸的原文備份屬性名（每屬性一份，供 restoreTranslations 逐字讀回）。 */
function attributeOriginalMark(attr) {
	return "data-koine-original-" + attr;
}

/**
 * §3.9 屬性軸的防自吞標記屬性名。值＝上一輪寫進去的譯文逐字副本，語義與段落軸的
 * `data-koine-translated` 同一條，只是逐屬性各一份。
 *
 * ⚠ 名字刻意帶屬性後綴：classifyNode [1] 讀的是 `data-koine-translated` 這個**完整**屬性名，
 * 後綴形不會誤觸那道整棵剪枝閘（屬性有原文沒翻不該讓整棵子樹跳過）。
 */
function attributeTranslatedMark(attr) {
	return "data-koine-translated-" + attr;
}

/**
 * §3.5 BULK_TRANSLATE_NO_TAGS — translate="no" 在**整站級**容器視為框架誤標、降級不尊重。
 * 只收 BODY：`MAIN` / `ARTICLE` / `SECTION` 上的標記一律尊重——站台意圖優先於救誤標，
 * 代價（整站誤標若標在 MAIN／ARTICLE 上會整段不翻）已知並接受。
 * BODY 之所以必須留著：它是 collectSegments 的預設 root，`walkAndLabel` 會分類 root 自身，
 * root 落 SKIP_SUBTREE 就整棵不採（見 collectSegments 尾端的 root 閘）——`<body translate="no">`
 * 的頁面會一段都採不到。
 *
 * ⚠ 這張表只認 tagName。頁面根（`<html>` / `<body>`）另由 `isPageLevelElement` 以身分豁免，
 * 兩者並存：表管的是「哪些標籤算大容器」，身分管的是「這顆節點是不是這份文件的根」——
 * `<html>` 不在表內、採集根往上移到它時只有身分那條攔得住。
 */
const BULK_TRANSLATE_NO_TAGS = new Set(["BODY"]);

/** §3.4 role 強制黑名單。 */
const SKIP_ROLES = new Set([
	"presentation", "none", "math", "progressbar", "slider",
	"spinbutton", "scrollbar", "separator",
]);

// 三態節點處置（§0.1）。
/** @typedef {'SKIP_SUBTREE'|'OPAQUE_INLINE'|'WALK'} NodeDisposition */

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_PI = 7;
const NODE_COMMENT = 8;
const NODE_DOCUMENT = 9;
const NODE_DOCUMENT_FRAGMENT = 11; // DocumentFragment 與 ShadowRoot 共用此值

/**
 * 採集根可以是「容器節點」——`Document`、`DocumentFragment`、`ShadowRoot`（後兩者 nodeType 同為 11）。
 *
 * 容器沒有標籤、沒有屬性、沒有 computed style，於是 §5 的自身訊號（`translate="no"`／`hidden`／
 * 自身 `lang`／`display`）對它一條都不適用——它只是一個裝子節點的殼。走訪因此直接下行，剪枝
 * 全由子代自己的訊號決定。
 * @param {Node} node
 * @returns {boolean}
 */
function isContainerNode(node) {
	return !!node && (node.nodeType === NODE_DOCUMENT || node.nodeType === NODE_DOCUMENT_FRAGMENT);
}

/**
 * 容器節點的觀察／插回代理元素：`ShadowRoot` 用它的 `host`（宿主在文件裡、量得到距離也觀察得到），
 * 其餘容器沒有代理（`Document` 的代理就是整份文件、`DocumentFragment` 根本不在文件裡）。
 * @param {Node} node
 * @returns {Element|null}
 */
function containerHostOf(node) {
	if (!isContainerNode(node)) return null;
	const host = /** @type {any} */ (node).host;
	return host && host.nodeType === NODE_ELEMENT ? /** @type {Element} */ (host) : null;
}

// ============================================================================
// §P4 button-class 窄判準（KO-5）：BUTTON／LABEL／role=button，
// 另需在採集期核「≤20 字」與「無 block 子」（見 collectSegments 的 isButtonClassCandidate）。
// ============================================================================

/** button-class 段的譯文換字上限字數（超過退回一般 block／wrapper 流程）。 */
const BUTTON_CLASS_MAX_CHARS = 20;

/** @param {Element} el */
function hasButtonRole(el) {
	const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
	return !!role && role.toLowerCase().trim() === "button";
}

/**
 * 元素自身是否符合 button-class 標籤／role 判準（不含長度與 block 子檢查）。 @param {Element} el */
function isButtonClassElement(el) {
	if (!el || el.nodeType !== NODE_ELEMENT) return false;
	return el.tagName === "BUTTON" || el.tagName === "LABEL" || hasButtonRole(el);
}

/**
 * 是否只有純文字子代（無任何元素子節點,含 SKIP_SUBTREE 如 svg/img、OPAQUE_INLINE 如 code/time、
 * 一般 inline 元素如 span/strong）。原地換字用 `el.textContent = 譯文` 整個覆寫、會連帶砍掉所有
 * 元素子節點——icon（svg/img）等非文字資源一旦被砍就回不來，且這類節點常是 SKIP_SUBTREE，完全不會
 * 反映在 source／長度判準裡（採集時就已被過濾、對判準不可見）。保守起步：只要有任何元素子節點就不
 * 命中 button-class，退回一般 block／wrapper 流程（wrapper 只加 sibling、不動原元素、天生安全）。
 * @param {Element} el
 */
function hasOnlyTextChildren(el) {
	if (!el || typeof el.childNodes === "undefined") return false;
	for (const child of el.childNodes) {
		if (child.nodeType !== NODE_TEXT) return false;
	}
	return true;
}

/**
 * §P5 連結單元的透明包裝可穿透的標籤：只有文字排版語義、不帶不可翻原子的 inline 元素。
 * `<code>`／`<time>`（OPAQUE）、`<svg>`／`<img>`（SKIP_SUBTREE）一律不在其中。
 * `<i>` 也不在其中：它是 icon 字型 ligature 最常見的載體（`<i class="material-icons">home</i>`）。
 * 名單只看標籤名，`<span>` 同樣可能是 ligature icon，所以另由 `isTransparentWrapper` 要求包裝不帶 class。
 */
const TRANSPARENT_WRAPPER_TAGS = new Set(["SPAN", "B", "STRONG", "EM", "SMALL"]);

/**
 * 包裝元素能不能穿透：標籤在 `TRANSPARENT_WRAPPER_TAGS` 內，且沒有非空白的 `class`。
 * icon 字型（`material-icons`、`material-symbols-*`、`fa-*`……）一律靠 class 掛上去，ligature 文字
 * 本身看起來就是普通英文字（`home`、`search`），採集時無從分辨；把譯文寫進去會讓 icon 變成一串中文字，
 * 原文只剩 anchor 上的備份。class 命名沒有可窮舉的慣例，所以不比對名單，帶 class 一律不穿透、退回並列。
 * @param {Element} el
 */
function isTransparentWrapper(el) {
	if (!TRANSPARENT_WRAPPER_TAGS.has(el.tagName)) return false;
	return !/\S/u.test(el.getAttribute("class") || "");
}

/**
 * 原地換字要寫進**哪一顆元素**：元素本身只有純文字子代 ⇒ 它自己；否則沿「恰一個元素子代」往內
 * 下探，每一層的元素子代都得過 `isTransparentWrapper`（標籤在名單內、不帶 class）、旁邊只准有純空白
 * 文字節點，直到某一層只有純文字子代為止。任何一層不符（兩個元素子代、夾實質文字、標籤不在名單、
 * 包裝帶 class）⇒ `null`。
 *
 * 維基百科側欄的 `<a href><span>Main page</span></a>` 由此得到 `<span>`：只覆寫那顆 `<span>` 的
 * `textContent`，`<a>`（含 `href`）與包裝元素都原樣留著。`<a><span class="sr-only">icon</span>
 * <span>Main page</span></a>` 這種兩個子代的形狀回 `null`——寫哪一顆都會讓另一顆的內容與譯文
 * 對不上，維持並列插回。
 * @param {Element} el
 * @returns {Element|null}
 */
function replaceWriteTarget(el) {
	let cur = el;
	while (cur && cur.nodeType === NODE_ELEMENT) {
		if (hasOnlyTextChildren(cur)) return cur;
		/** @type {Element|null} */
		let only = null;
		for (const child of cur.childNodes) {
			if (child.nodeType === NODE_TEXT && /^\s*$/u.test(child.nodeValue || "")) continue;
			if (child.nodeType !== NODE_ELEMENT || only) return null;
			only = /** @type {Element} */ (child);
		}
		if (!only || !isTransparentWrapper(only)) return null;
		cur = only;
	}
	return null;
}

// ============================================================================
// §2.1 block/inline 判斷收斂核心
// ============================================================================

/**
 * §2.4 `display:contents`：元素本身不產生任何盒，子節點就地當父的子節點參與版面。
 * 採集層對應處置＝透明穿透（走訪時展開子節點重判，見 walkAndLabel / collectSegments），
 * 不把整個容器當成一個不可分割的 inline 原子。
 * @param {string} display
 * @returns {boolean}
 */
function isTransparentDisplay(display) {
	return display === "contents";
}

/**
 * 所有 display 最終歸三條：startsWith('inline') ∨ === 'contents' ∨ startsWith('ruby')，否則 block。
 * contents 回 true 的意思是「不是 block 盒」（它根本沒有盒）——真正的處置是透明穿透，
 * 由走訪層在此判斷之前先攤平掉，不會有 contents 元素以 inline 身分留在段落 buffer 裡。
 * @param {string} display
 * @returns {boolean}
 */
function isInlineDisplay(display) {
	if (!display) return false;
	if (display.startsWith("inline")) return true; // inline / inline-block / inline-flex|grid|table
	if (isTransparentDisplay(display)) return true; // §2.4 無盒 → 絕不可當 block（實際走透明穿透）
	if (display.startsWith("ruby")) return true;    // 實際只 cover <ruby> 容器
	return false;
}

/** @param {Element} el */
function hasText(el) {
	return el.textContent != null && el.textContent.trim().length > 0;
}

// ============================================================================
// §4 worthTranslating 內容過濾（inline 合併後 source 送翻前的純函式 gate）
// ============================================================================

const RE_WHITESPACE_ONLY = /^\p{White_Space}*$/u;
const RE_EMOJI_SHELL = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍]/u;
const RE_EMOJI_BODY = /^[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍\p{White_Space}\p{P}\p{S}]*$/u;
const RE_PUNCT_ONLY = /^[\p{P}\p{S}\p{White_Space}]+$/u;
const RE_HAS_ALNUM = /[\p{L}\p{N}]/u;
// §4.2 numeric-only（補 \p{No}\p{Nl} 進字符類與守門）。
const RE_NUMERIC = /^[\p{Nd}\p{No}\p{Nl}\p{Sc}.,%+\-–—−:/()\p{White_Space}]+$/u;
const RE_HAS_NUM = /[\p{Nd}\p{No}\p{Nl}]/u;
/** ISO 8601 日期（時間）形，整段比對：日期，可接時間、秒的小數與時區。 */
const RE_ISO_DATETIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;
const RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
// §4.3 URL（每 branch 各自 \S+；bare-domain branch 末段 TLD 守門＝≥2 ASCII 字母，擋 v1.2.3 / U.S.A / e.g）。
const RE_URL = /^(?:(?:https?:\/\/|ftp:\/\/|www\.)\S+|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#]\S*)?)$/iu;
const RE_PATH = /^(?:\/|\.{1,2}\/|~\/|[a-z]:\\)\S*$/iu;
const RE_HAS_LETTER = /\p{L}/u;
const RE_HAS_HAN = /\p{Script=Han}/u;
const RE_HAS_KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const RE_HAS_HANGUL = /\p{Script=Hangul}/u;

/** §4.8 filename 白名單副檔名。 */
const KNOWN_EXT = new Set([
	"js", "ts", "jsx", "tsx", "mjs", "cjs", "json", "html", "htm", "css",
	"md", "txt", "csv", "xml", "yml", "yaml", "toml",
	"png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "pdf",
	"zip", "tar", "gz", "rar", "7z",
	"mp3", "mp4", "mov", "wav", "avi", "mkv",
	"swift", "py", "rb", "go", "rs", "c", "h", "cpp", "java", "sh",
]);

/**
 * @typedef {object} WorthResult
 * @property {boolean} worth
 * @property {string=} reason
 */

/**
 * @param {string} raw
 * @param {{ unit?: TranslationUnit }} [opts]
 *   `unit` 預設 `"segment"`；只有 R11 極短門檻看它，其餘規則對所有單位一律照套。
 * @returns {WorthResult}
 */
function worthTranslating(raw, opts = {}) {
	const unit = opts.unit || "segment";
	// R0 NFC + trim（僅供判斷、不改 source）；顯式去 ZWSP / soft-hyphen。
	const t = raw.normalize("NFC").replace(/[​­]/gu, "").trim();

	if (t === "" || RE_WHITESPACE_ONLY.test(t)) return { worth: false, reason: "whitespace" };
	if (!RE_HAS_LETTER.test(t) && RE_EMOJI_SHELL.test(t) && RE_EMOJI_BODY.test(t)) {
		return { worth: false, reason: "emoji" };
	}
	if (RE_PUNCT_ONLY.test(t) && !RE_HAS_ALNUM.test(t)) return { worth: false, reason: "punct" };
	if (RE_NUMERIC.test(t) && RE_HAS_NUM.test(t) && !RE_HAS_LETTER.test(t)) {
		return { worth: false, reason: "numeric" };
	}
	// 時間戳是給程式讀的值（常見於相對時間的 `title`）。不帶 `T` 與時區字母的寫法上一條已收。
	if (RE_ISO_DATETIME.test(t)) return { worth: false, reason: "datetime" };
	if (RE_EMAIL.test(t)) return { worth: false, reason: "email" };
	if (RE_URL.test(t)) return { worth: false, reason: "url" };
	if (RE_PATH.test(t)) return { worth: false, reason: "path" };
	if (isFilenameOnly(t)) return { worth: false, reason: "filename" };

	// 「這段已經是目標語」不在本函式判：那要看內容是哪一種語言，而本函式只認得出書寫系統。
	// 舊版在此以整頁語言當 gate，繁中頁上的每一個漢字段（含內嵌的簡中區塊）一律判掉——
	// 逐段判定改由 native 端依內容偵測，已達標的段在那裡回空譯文（＝不顯示）。

	// R11 min-length：非漢字段，任何 \p{L} 字母數 < 2 才跳（非僅拉丁）。
	//
	// **只對段落單位生效**：這條的前提是「一整段話至少要有兩個字母才值得送翻」，而屬性單位天生
	// 就是短字串——`alt="OK"`／`value="OK"` 是完整、使用者讀得到、且需要翻譯的文字，套上段落的
	// 極短門檻會把整批屬性判掉。其餘各條（空白／emoji／純符號／純數字／時間戳／email／URL／路徑／檔名）
	// 不分單位照套，故判準仍是這一支函式、沒有第二套（見 hasAttrSkipSignal 的註解：兩處各寫
	// 一份就是讓它們漂開的路）。
	if (unit === "segment" && !RE_HAS_HAN.test(t)) {
		let letters = 0;
		for (const c of t) if (RE_HAS_LETTER.test(c) && ++letters >= 2) break;
		if (letters < 2) return { worth: false, reason: "min-length" };
	}

	return { worth: true };
}

/** §4.8 單 token + 已知副檔名。 */
function isFilenameOnly(t) {
	if (/\s/u.test(t)) return false;
	const dot = t.lastIndexOf(".");
	if (dot <= 0 || dot === t.length - 1) return false;
	return KNOWN_EXT.has(t.slice(dot + 1).toLowerCase());
}

// ============================================================================
// zh 書寫變體分類（§3.6 / §4.9 共用的單一真相）
// ============================================================================

/** 地區子標籤 → 繁體（缺 script 子標籤時的回退依據）。 */
const ZH_HANT_REGIONS = new Set(["tw", "hk", "mo"]);
/** 地區子標籤 → 簡體（缺 script 子標籤時的回退依據）。 */
const ZH_HANS_REGIONS = new Set(["cn", "sg", "my"]);

/**
 * @typedef {'hant' | 'hans' | 'zh' | 'unknown'} ZhVariant
 * `zh`＝是中文、明確未指明書寫系統（僅裸 `zh`）；`unknown`＝是中文標籤但認不出書寫系統
 */

/**
 * 把 BCP-47 語言標籤歸進中文的書寫系統。判定只看標籤語法、不做內容偵測。
 *
 * script 子標籤優先於地區：`zh-Hans-MO` 是簡體，不因 MO 判成繁體。`Hant`／`Hans` 無歧義，故位置
 * 無關採認（涵蓋 extlang 形 `zh-cmn-Hans-CN`、以及順序顛倒的畸形標籤）；地區則要求出現在
 * extension／private-use 之前，那之後的值不描述書寫系統。
 *
 * **`zh` 與 `unknown` 必須分開。** 呼叫端把「未指明書寫系統」當成滿足繁中目標（見
 * `zhVariantSatisfies`），而判成已達目標語的後果是該段完全不翻。若把所有認不出的 `zh-*` 都併進
 * `zh`，這條豁免就從單一語碼放大成萬用桶：`zh-CHS`（.NET 遺留的簡體碼、野生網頁仍見）之類會
 * 被判成已達繁中目標而整頁不翻——正是本函式要修掉的失效模式換個標籤形狀復活。認不出就回
 * `unknown`、不猜，代價只是多送一次翻譯。
 *
 * @param {string | null | undefined} tag BCP-47 語言標籤（大小寫不敏感、容許前後空白與底線分隔）
 * @returns {ZhVariant | null} `null`＝不是中文標籤
 */
function classifyZhVariant(tag) {
	// 底線形（`zh_TW`）不合 BCP-47，但 Apple 的 locale identifier 與野生 lang 屬性都出現得到。
	const t = tag?.toLowerCase().trim().replace(/_/g, "-");
	if (!t) return null;
	const subtags = t.split("-");
	if (subtags[0] !== "zh") return null;
	if (subtags.length === 1) return "zh";
	const singleton = subtags.findIndex((s, i) => i > 0 && s.length === 1);
	const core = subtags.slice(1, singleton === -1 ? undefined : singleton);
	if (core.includes("hant")) return "hant";
	if (core.includes("hans")) return "hans";
	// 明示了既非 Hant 也非 Hans 的 script（`zh-Latn` 拼音、`zh-Hani` 泛漢字）：地區提示對書寫
	// 系統失效。
	if (core.some((s) => s.length === 4)) return "unknown";
	for (const s of core) {
		if (ZH_HANT_REGIONS.has(s)) return "hant";
		if (ZH_HANS_REGIONS.has(s)) return "hans";
	}
	return "unknown";
}

/**
 * §3.6 元素 lang 的書寫變體是否滿足目標語的書寫變體。
 *
 * 判定粒度＝書寫系統、不分地區：`zh-TW` 的段對 `zh-HK` 目標算已達標，同 `zh-Hant` 目標對 `zh-TW`
 * 段既有的作法。用詞差異（繁中各地區慣用語）不在本 gate 的職責內。
 *
 * 未指明書寫系統的裸 `zh` 對繁中目標算已達標、對簡中目標不算——沿用既有的非對稱行為、本次不改：
 * 判成已達標會讓該段完全不翻，往「不翻」放寬需要 Apple 支援度實測撐腰。
 * ⚠ 同一個 `if` 的**另一半**——目標語自己是裸 `zh`（`targetVariant === "zh"`）——代價方向相反：
 * `isTraditionalChineseTarget` 也走本函式，故那半同時控制簡→繁的就地取代軸，放寬是往「破壞性
 * 覆寫原文」走、不是往「不翻」走。兩半要分開評估。
 *
 * `unknown`（含目標語自己認不出書寫系統時）一律不算已達標：多送一次翻譯，不吃掉該段。
 *
 * @param {ZhVariant} targetVariant
 * @param {ZhVariant | null} langVariant
 * @returns {boolean}
 */
function zhVariantSatisfies(targetVariant, langVariant) {
	if (targetVariant === "hans") return langVariant === "hans";
	if (targetVariant === "hant" || targetVariant === "zh") {
		return langVariant === "hant" || langVariant === "zh";
	}
	return false;
}

/**
 * 目標語預設值。`makeContext` 與 `main()` 共用同一份常數——兩處各寫一次字面值就是讓它們
 * 漂開的路。
 */
const DEFAULT_TARGET_LANG = "zh-Hant";

// ============================================================================
// ctx：採集情境（getStyle 注入、targetLang、站台覆寫、display 快取）
// ============================================================================

/**
 * @typedef {object} StyleInfo
 * @property {string} display
 * @property {string} visibility
 * @property {string} contentVisibility
 */

/**
 * @typedef {object} CollectContext
 * @property {string} targetLang
 * @property {(el: Element) => StyleInfo} getStyle
 * @property {WeakMap<Element, StyleInfo>} _styleCache
 */

/**
 * 瀏覽器預設 getStyle：getComputedStyle 一次、WeakMap 快取（§8）。
 * @param {Element} el
 * @param {WeakMap<Element, StyleInfo>} cache
 * @returns {StyleInfo}
 */
function browserGetStyle(el, cache) {
	let s = cache.get(el);
	if (s) return s;
	const cs = getComputedStyle(el);
	s = {
		display: cs.display,
		visibility: cs.visibility,
		contentVisibility: cs.getPropertyValue("content-visibility"),
	};
	cache.set(el, s);
	return s;
}

/**
 * @param {Partial<CollectContext>} [opts]
 * @returns {CollectContext}
 */
function makeContext(opts = {}) {
	const cache = opts._styleCache || new WeakMap();
	return {
		targetLang: opts.targetLang || DEFAULT_TARGET_LANG,
		getStyle: opts.getStyle || ((el) => browserGetStyle(el, cache)),
		_styleCache: cache,
	};
}

// ============================================================================
// §5 classifyNode 判斷順序（短路最佳化、每元素一次 getStyle）
// ============================================================================

/**
 * SKIP_SUBTREE 的理由標記。目前只標 [8]（自身 lang 已是目標語）這一條，因為它是**唯一一條
 * 「不必翻」而非「不該外送」的 skip**——兩者對 OPAQUE 子樹併字的正確處置相反：不該外送的要挖掉，
 * 不必翻的只是不另成段、文字仍是頁面上看得到的內容，挖掉就會讓譯句缺字。
 */
const SKIP_CAUSE_ALREADY_TARGET = "already-target";

/**
 * @param {Node} node
 * @param {CollectContext} ctx
 * @returns {{ disp: NodeDisposition, cs: StyleInfo | null, cause?: string }}
 */
function classifyNode(node, ctx) {
	// [0] node type 閘
	if (node.nodeType === NODE_TEXT) return { disp: "WALK", cs: null };
	if (node.nodeType === NODE_COMMENT || node.nodeType === NODE_PI) {
		return { disp: "SKIP_SUBTREE", cs: null };
	}
	// 容器節點（`Document`／`DocumentFragment`／`ShadowRoot`）一律下行：它沒有標籤與屬性，
	// 底下每一條剪枝訊號都掛在子代自己身上（見 isContainerNode）。這條讓容器可以當採集根，
	// 也讓 §6 的 collect 在容器頂層裸文字上成段（anchor 的處置見 makeAnchor 與 §9.2 插回）。
	if (isContainerNode(node)) return { disp: "WALK", cs: null };
	if (node.nodeType !== NODE_ELEMENT) return { disp: "SKIP_SUBTREE", cs: null };

	const el = /** @type {Element} */ (node);
	const tag = el.tagName;

	// [1] 自家標記（二次 walk 高命中、最便宜）。
	// wrapper 軸（`data-koine-id`／`koine-translated` class）是我方自己建的節點，內容恆為譯文，
	// 無條件整棵跳。
	if (el.hasAttribute("data-koine-id") || el.classList.contains("koine-translated")) {
		return { disp: "SKIP_SUBTREE", cs: null };
	}
	// 原地換字軸的防自吞標記 `data-koine-translated` 值＝寫入當下的譯文逐字副本，
	// 「標記值仍等於現在的內容」才代表我方譯文還在原位、該跳。
	//
	// 只看屬性在不在是不夠的：站台自己把同一顆節點的文字換掉（SPA 重用節點、登入/登出切文案）
	// 時屬性會留著、譯文已被蓋掉，而那段新內容從此永遠不再被採集——標記把一段未譯的文字
	// 鎖成已譯。改比對值之後，不等＝內容是新的，放行往下走一般分類、當作未譯重新採集。
	//
	// 標記消失（框架重渲染整顆換掉節點、或標記被清）仍如舊：不命中此檢查、視為未譯。
	if (el.hasAttribute("data-koine-translated")) {
		// 命中標記才多付這一次 getAttribute + textContent 讀取與字串比較（皆不觸發 reflow）；
		// 未命中的節點零增量。本軸的元素在插回時過了 hasOnlyTextChildren 閘，textContent 是淺的。
		//
		// 判準是「當下內容**仍含**標記值」、不是全等：站台在同一顆元素上追加子節點（計數 badge、
		// icon、sr-only 說明）時我方譯文原封不動仍在原位，全等比對卻會判成內容已換 ⇒ 該段被
		// 當未譯重採，而採到的 source 就是我方自己的譯文——每一次 walk 都重採重譯、wrapper
		// 一次多一個且不收斂（自吞，正是本標記要擋的事）。含就是「譯文還在」，該跳；
		// 只有整段被換掉（不再含譯文）才放行重採。
		//
		// 標記值為空字串時 includes 恆真 ⇒ 退化成「有標記即跳」，與舊版本寫入的空標記
		// （升級前已停在頁面上的元素）行為一致，刻意保留。
		if (el.textContent.includes(el.getAttribute("data-koine-translated"))) {
			return { disp: "SKIP_SUBTREE", cs: null };
		}
		// 落到這裡＝視為未譯，往下走一般分類，與任何未標記元素同路（新內容未必仍符合原地換字
		// 判準，退回並列插回是正常結果）。**刻意不在此清除殘留的 data 屬性**：採集期不寫 DOM
		// （§8 讀寫分離），且在走訪中途改屬性會再觸發 MutationObserver、把一次重採放大成迴圈。
		// 殘留值一律等到插回期才處理，兩條分支各接一半、合起來沒有漏網：新內容仍走原地換字
		// 就被新值整批蓋掉（replace 分支），退回並列插回則就地清掉（after-segment 分支）。
	}

	// [2] 硬標籤黑名單（Set.has O(1)、整棵剪枝）；MathML 命中根即整棵跳
	if (SKIP_SUBTREE_TAGS.has(tag) || tag === "MATH") return { disp: "SKIP_SUBTREE", cs: null };
	// <slot> 的子代是**後備內容**：有節點指派進來時畫面上顯示的是那些節點、後備內容不渲染。
	// 被指派的節點本身住在宿主的 light DOM、由 light 走訪採，這裡整棵跳過才不會把看不到的後備
	// 文字送翻、也不會讓它的 block 訊號上傳給宿主。沒有指派（含不在 shadow 樹內的 <slot>）照舊下行。
	if (tag === "SLOT" && slotHasAssignedNodes(el)) return { disp: "SKIP_SUBTREE", cs: null };

	// [3] PRE → SKIP；CODE（祖先無 PRE）→ OPAQUE
	if (tag === "PRE") return { disp: "SKIP_SUBTREE", cs: null };
	if (tag === "CODE") {
		const inPre = typeof el.closest === "function" && el.closest("pre");
		if (inPre) return { disp: "SKIP_SUBTREE", cs: null };
		// 自身過濾訊號優先於 OPAQUE 歸類（見 opaqueSelfSkips）：`<code aria-hidden="true">` 等
		// 一律整棵跳，不因為它是 OPAQUE 就繞過 [5]／[6]／[9]。
		if (opaqueSelfSkips(el, ctx)) return { disp: "SKIP_SUBTREE", cs: null };
		return { disp: "OPAQUE_INLINE", cs: null };
	}

	// [4] OPAQUE_INLINE_TAGS（trim 非空才併）
	if (OPAQUE_INLINE_TAGS.has(tag)) {
		if (opaqueSelfSkips(el, ctx)) return { disp: "SKIP_SUBTREE", cs: null };
		return hasText(el) ? { disp: "OPAQUE_INLINE", cs: null } : { disp: "SKIP_SUBTREE", cs: null };
	}

	// [5] 屬性隱藏 / 語意（純屬性讀取、無 reflow）
	if (hasAttrSkipSignal(el)) return { disp: "SKIP_SUBTREE", cs: null };

	// [6] translate-no（容器白名單護欄）
	if (respectsTranslateNo(el)) {
		// block 級 → SKIP_SUBTREE；行內留待 §6 buffer 當 OPAQUE 併（此處先整棵跳，行內 case 由覆寫表處理）
		return { disp: "SKIP_SUBTREE", cs: null };
	}

	// [7] 站台覆寫（hostname → selector，v1 空表）— 預留

	// [8] lang 自身為目標語（不繼承）。帶 cause：這條 skip 的理由是「不必翻」而非「不該外送」，
	// OPAQUE 子樹併字要據此區分（見 opaqueTextOf）。
	// 頁面根（`<html>` / `<body>`）豁免：它們身上的 lang 是整份文件的宣告、是下行語言種子，
	// 不是「這一塊不必翻」的訊號（見 isPageLevelElement）。比對順序是先問 lang、命中才付身分比對，
	// 於是沒有 lang 屬性的元素零增量。
	if (isAlreadyTargetLang(el, ctx.targetLang) && !isPageLevelElement(el)) {
		return { disp: "SKIP_SUBTREE", cs: null, cause: SKIP_CAUSE_ALREADY_TARGET };
	}

	// [9] getStyle（唯一一次）：display:none / visibility / content-visibility
	const cs = ctx.getStyle(el);
	if (cs.display === "none" || cs.display === "") return { disp: "SKIP_SUBTREE", cs };
	if (cs.contentVisibility === "hidden") return { disp: "SKIP_SUBTREE", cs };
	// visibility:hidden 不整棵跳（§3.7 B5）：自身不產段、續 walk 子孫 → 交給採集核心，此處放行
	return { disp: "WALK", cs };
}

/**
 * [5] 屬性隱藏 / 語意訊號（純屬性讀取、無 reflow）。抽出來給 classifyNode 的一般路徑與
 * OPAQUE 自檢共用——兩處各寫一份就是讓它們漂開的路（本函式的存在正因為 OPAQUE 曾經漏掉整組）。
 * @param {Element} el
 * @returns {boolean}
 */
function hasAttrSkipSignal(el) {
	if (el.getAttribute("aria-hidden") === "true") return true;
	if (el.hidden === true || el.hasAttribute("hidden")) return true;
	if (isContentEditable(el)) return true;
	const role = el.getAttribute("role");
	if (role && SKIP_ROLES.has(role.toLowerCase().trim())) return true;
	return hasSkipClass(el);
}

/**
 * OPAQUE（`<code>`／`<time>`）歸類前的自身過濾自檢：補上 [5]／[6]／[9] 三組**自身**訊號。
 *
 * 為什麼需要：OPAQUE 的 return 排在 [5] 之前，於是 `<code aria-hidden="true">`／`<code hidden>`／
 * `<code translate="no">`／`<code class="sr-only">`／`display:none` 的 `<code>` 一律照舊併進段落
 * 送往翻譯端點——同樣的訊號掛在 `<span>` 上都擋得住。違反的是網站作者與使用者的明示意圖，
 * `display:none` 那條另讓譯文混進看不到的文字。
 *
 * ⚠ 只補這三組、**不含 [8] `isAlreadyTargetLang`**：那條會改變「標了目標語的行內 `<code>` 該不該
 * 併進段落」的語義，屬另一題。也因為 [9] 進來，非 `<pre>` 內的 `<code>`／`<time>` 每顆多一次
 * `getStyle`（走 ctx 快取、同一元素一輪只算一次）。
 * @param {Element} el
 * @param {CollectContext} ctx
 * @returns {boolean}
 */
function opaqueSelfSkips(el, ctx) {
	if (hasAttrSkipSignal(el)) return true;               // [5]
	if (respectsTranslateNo(el)) return true;             // [6]
	const cs = ctx.getStyle(el);                          // [9]
	return cs.display === "none" || cs.display === "" || cs.contentVisibility === "hidden";
}

/** contenteditable 繼承（§3.4 安全紅線）。 */
function isContentEditable(el) {
	if (typeof el.isContentEditable === "boolean") return el.isContentEditable;
	const v = el.getAttribute("contenteditable");
	return v === "" || v === "true";
}

/** §3.4 sr-only / visually-hidden class 比對。 */
function hasSkipClass(el) {
	return el.classList.contains("sr-only") || el.classList.contains("visually-hidden");
}

/**
 * §3.5 / §3.6 頁面根身分：該元素是不是它自己那份文件的 `<html>` 或 `<body>`。
 *
 * 判身分、不判 tagName：手搭而未掛進任何文件的 `<body>` 元素不是頁面根，它身上的 `lang` 與
 * `translate` 與一般容器同義。掛在頁面根上的這兩個屬性是整份文件的宣告——`lang` 是下行語言
 * 種子、`translate="no"` 多半是框架把整站標成不翻——都不該被當成「這一塊不採」的剪枝訊號，
 * 否則 `<body lang="zh-TW">` 這類寫法會讓整頁一段都採不到，而 `<html>` 為採集根時同樣歸零。
 *
 * ⚠ 與本檔另一處的「頁面級回退」（沿祖先鏈取 `<html lang>` 當語言回退值）不是同一件事：
 * 那條講語言值怎麼取，這條只判節點身分、不產生任何值。
 *
 * @param {Element} el
 * @returns {boolean}
 */
function isPageLevelElement(el) {
	const doc = el.ownerDocument;
	return !!doc && (el === doc.documentElement || el === doc.body);
}

/**
 * `<slot>` 是否有節點指派進來（有＝後備內容不渲染）。不支援 `assignedNodes` 的環境一律回 false、
 * 照舊走後備內容——寧可多採一段看不到的字，不要把整個 slot 的內容丟掉。
 *
 * 只認「父節點不是這顆 slot」的回傳節點：指派進來的節點必定是宿主的 light 子代，而有的實作
 * 在沒有指派時回的是 slot 自己的後備子節點（攤平形），只數長度會把它誤判成有指派。
 * @param {Element} el
 * @returns {boolean}
 */
function slotHasAssignedNodes(el) {
	const assigned = /** @type {any} */ (el).assignedNodes;
	if (typeof assigned !== "function") return false;
	for (const n of assigned.call(el)) {
		if (n.parentNode !== el) return true;
	}
	return false;
}

/** §3.5 translate="no" / .notranslate，大容器降級不尊重。 */
function respectsTranslateNo(el) {
	// 只看元素自身明示訊號（attribute / class）；不用 el.translate IDL——該屬性會繼承
	// 祖先 translate="no"，使大容器降級放行後、內層非大容器子代仍被當 no 而整棵跳
	// （真 WebKit 實證：跑道 B fixture 13 產空段；linkedom 不實作此 IDL 故跑道 A 抓不到）。
	// 與 §3.6 lang「只看自身不繼承」一致；元素自帶 explicit translate=no 仍由 getAttribute 命中。
	const no = el.getAttribute("translate") === "no"
		|| el.classList.contains("notranslate");
	if (!no) return false;
	return !BULK_TRANSLATE_NO_TAGS.has(el.tagName) && !isPageLevelElement(el);
}

/**
 * 把語言標籤補齊成「語言＋書寫系統」（`uz` → `uz-Latn`、`sr` → `sr-Cyrl`）。
 *
 * native 端的 `LanguageTag.satisfies` 同樣先補齊再比語言與書寫系統。
 * @param {string} tag 容許底線分隔（`pt_BR`）
 * @returns {string | null} `null`＝標籤不合語法，或沒有指明語言（`und`）
 */
function languageAndScript(tag) {
	try {
		const locale = new Intl.Locale(tag.replace(/_/g, "-"));
		// `und` 補齊後會變成 `en-Latn`，等於把「語言未定」當成英文。各引擎對它回 `und` 或 `undefined`。
		if (!locale.language || locale.language === "und") return null;
		const { language, script } = locale.maximize();
		// 烏爾都文等語言 WebKit 補成 `Aran`（阿拉伯字母的 Nastaliq 書體）、V8 補成 `Arab`，當成同一種文字。
		return `${language}-${script === "Aran" ? "Arab" : script}`;
	} catch {
		return null;
	}
}

/**
 * §3.6 lang 自身為目標語（只看自身、不繼承祖先）。依傳入 targetLang 判斷，非硬編 zh。
 *
 * zh 目標一律走 classifyZhVariant + zhVariantSatisfies，不逐個目標語碼列舉分支。列舉式寫法曾
 * 讓沒被列到的中文目標語（`zh-HK`／`zh-MO`／`zh-SG` 等）落到只比語言的分支，頁面上每一個標了
 * 任何 `zh-*` 的段——包含簡中段——都被判成已達標而整棵跳過。
 *
 * 其他目標語同樣要比書寫系統、忽略地區。只比語言會讓西里爾字母的塞爾維亞文（`sr-Cyrl`）被當成
 * 已達 `sr-Latn` 目標而整棵跳過，native 端沒有機會補救。標籤認不出來時不算已達標，代價只是多送一次。
 *
 * @param {Element} el
 * @param {string} [targetLang]
 * @returns {boolean}
 */
function isAlreadyTargetLang(el, targetLang) {
	const lang = el.getAttribute("lang")?.toLowerCase().trim();
	if (!lang || !targetLang) return false;
	const target = targetLang.toLowerCase().trim();
	// zh 目標：script 變體需嚴格區分，簡中（zh-CN/zh-Hans）不視為已達繁中目標（待 Apple 支援度實測）。
	const targetVariant = classifyZhVariant(target);
	if (targetVariant) return zhVariantSatisfies(targetVariant, classifyZhVariant(lang));
	const resolved = languageAndScript(lang);
	return resolved !== null && resolved === languageAndScript(target);
}

/**
 * §3.6 目標語是否為繁中（`insertMode` 語言對軸用）。
 *
 * 走 `classifyZhVariant` + `zhVariantSatisfies`、**不自備語碼表**：問法是「繁體寫成的內容滿不滿足
 * 這個目標語」，答案為真即代表該目標語收繁體字——與段級 `isAlreadyTargetLang` 收斂到同一組
 * 變體定義。裸 `zh`（未指明書寫系統）照 `zhVariantSatisfies` 既有的非對稱行為算繁中目標。
 *
 * **為什麼不留字串前綴表**：這個判定與另兩處是同一組知識（哪些語言標籤算繁體），各自列舉就得
 * 人工同步，而漂掉的那一側不會有人發現——`zh-MO` 曾經就是漂掉的那一個。前綴比對本身也錯得
 * 兩頭都有：`zh_TW`（底線形，Apple 的 locale identifier 形狀）與 `zh-cmn-Hant-TW`（extlang 形）
 * 明明是繁體卻判 false；`zh-TWx`／`zh-hantx` 這種只是前綴恰好撞上的畸形標籤反而判 true。
 * 前者讓簡→繁就地取代整條軸永不觸發，後者讓它在認不出的標籤下反而開著。前綴比對也吃不下
 * 「script 子標籤位置無關、勝過地區」這條：`zh-TW-Hans` 明寫 Hans 卻被地區前綴判成繁體、
 * `zh-CN-Hant` 反之，改走分類器後一律由 script 翻案地區提示。
 *
 * 目標語今天恆為預設值 `zh-Hant`，該值下新舊實作同為 true、線上行為不變；上述分歧要等目標語
 * 可設定才現形。
 * @param {string} [targetLang]
 */
function isTraditionalChineseTarget(targetLang) {
	const targetVariant = classifyZhVariant(targetLang);
	// 非中文標籤的早退是**型別守衛**、不是行為分支：`zhVariantSatisfies` 收 `ZhVariant`（不含
	// null），而它對 null 本來就落到末行回 false。故拿掉它沒有測試會紅——留著是為了不讓
	// 「這個函式對非中文目標語回什麼」變成依賴另一支函式末行的隱含約定。
	if (!targetVariant) return false;
	return zhVariantSatisfies(targetVariant, "hant");
}

/**
 * §3.6 語碼是否為簡中變體（來源側）。走 `classifyZhVariant` + `zhVariantSatisfies`、**不自備
 * 語碼前綴表**——與目標側 `isTraditionalChineseTarget`、段級 `isAlreadyTargetLang` 收斂到
 * 同一組書寫變體定義。
 *
 * **為什麼不留字串前綴表**：原本 `lang === "zh-cn" || lang.startsWith("zh-hans")` 兩頭都錯——
 * `zh-SG`／`zh-MY`（星馬華文用簡化字）、`zh_CN`（底線形，Apple locale identifier 形狀）、
 * `zh-cmn-Hans-CN`（extlang 形）明明是簡體卻判 false；`zh-hansx` 這種只是前綴恰好撞上的畸形
 * 標籤反而判 true。分類器由 script 子標籤翻案地區提示、位置無關，四漏一誤一次補齊。
 *
 * @param {string|null|undefined} lang 語碼（大小寫／底線形皆可，`classifyZhVariant` 自行正規化）
 */
function isSimplifiedChinese(lang) {
	const langVariant = classifyZhVariant(lang);
	// 非中文標籤的早退是**型別守衛**、不是行為分支（同 `isTraditionalChineseTarget`）：
	// `zhVariantSatisfies` 收 `ZhVariant`（不含 null），對 null 也落到末行回 false。
	if (!langVariant) return false;
	return zhVariantSatisfies(langVariant, "hans");
}

/**
 * §3.6 元素自身的 `lang`，已小寫 trim。**三態、不可折成兩態**：
 * - `null`＝沒有 `lang` 屬性 → 語言由祖先決定（繼承）。
 * - `""`＝有 `lang` 但值為空 → HTML 規範的「語言未知」，**明確不繼承祖先**、到此為止。
 * - 其他＝該語碼。
 *
 * 把 `""` 折進 `null` 會讓 `lang=""` 靜默繼承祖先語言——正是這個函式最容易寫錯的地方，
 * 且錯的那一側是破壞性的（誤判成簡中就會就地取代、原文從頁面消失）。
 * @param {Element} el
 * @returns {string|null}
 */
function ownLangOf(el) {
	if (!el || typeof el.getAttribute !== "function") return null;
	const raw = el.getAttribute("lang");
	if (raw === null || raw === undefined) return null; // 無屬性 → 繼承
	return raw.toLowerCase().trim();                     // 含 "" → 語言未知、不繼承
}

/**
 * §3.6 段的**有效** lang：自身 `lang` 優先、否則取最近有 `lang` 的祖先（含 `<html>`＝頁面級回退）。
 *
 * 與 `isAlreadyTargetLang`「只看自身、不繼承」刻意不同——那條解的是「這段要不要翻」（繼承會讓
 * `<html lang="zh-TW">` 底下未標 lang 的英文段被誤跳），本函式解的是「這段是什麼語言」，
 * 繼承正是 HTML 對 lang 的定義。
 *
 * 只覆蓋「自身 lang」與「祖先／頁面 lang」兩層；**依內容文字偵測語言尚未實作**，查不到 lang
 * 即回 null、呼叫端保守處理（不確定就不動原文）。
 *
 * 採集路徑只在**非 WALK 節點**上呼叫本函式（見 `langOfNode`）：`walkAndLabel` 的下行增量
 * 只為 WALK 節點算過自身的 `lang`，而屬性段的宿主全是剪枝或不可分割的行內節點 ⇒ 那一類
 * 每段付一次 `closest("[lang]")` 的 walk-up，不是 O(1)。WALK 節點仍走下行增量值。
 * @param {Element} el
 * @returns {string|null} 三態同 `ownLangOf`：`null`＝整條祖先鏈都沒有 `lang` 屬性；
 *   `""`＝最近帶 `lang` 的祖先其值為空（語言未知）；否則為該語碼（已小寫 trim）。
 */
function effectiveLangOf(el) {
	if (!el || typeof el.closest !== "function") return null;
	const holder = el.closest("[lang]");
	if (!holder) return null;
	// 最近帶 lang 屬性的祖先（含自身）說了算，`lang=""` 亦然（＝語言未知、不再往上找）。
	// 必須與 walkAndLabel 的下行增量給出同一個答案——兩條路徑分歧時，錯的那一側會是破壞性的。
	return ownLangOf(/** @type {Element} */ (holder));
}



// ============================================================================
// §6.5 classifyRegion 區域分類（P3）：Segment 標 main / chrome，供 §10 排程消費
// ============================================================================

/** @typedef {'main'|'chrome'} RegionValue */

/** Region enum（UNKNOWN 折進 MAIN）。順序非範圍：chrome 降權後仍翻、不跳過。 */
const Region = Object.freeze({ MAIN: "main", CHROME: "chrome" });

/** §6.5 landmark tag 對照（最近祖先勝：`<article><nav>` 內 TOC 判 CHROME）。 */
const REGION_MAIN_TAGS = new Set(["MAIN", "ARTICLE"]);
const REGION_CHROME_TAGS = new Set(["NAV", "HEADER", "FOOTER", "ASIDE"]);
/** §6.5 landmark ARIA role 對照（banner=header、contentinfo=footer、complementary=aside）。 */
const REGION_MAIN_ROLES = new Set(["main", "article"]);
const REGION_CHROME_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search"]);

// §6.5 訊號① class/id regex（Readability unlikelyCandidates 式）。
// MAIN 先查＝both-match 偏 MAIN（非對稱預設的低害側，同 Readability okMaybeItsACandidate 救回）。
const RE_REGION_MAIN_HINT = /article|content|post|main|story|body|entry/i;
const RE_REGION_CHROME_HINT = /nav|menu|sidebar|footer|header|breadcrumb|widget|banner|promo|social|comment/i;

/**
 * 元素自身的 landmark region；非 landmark 回 null。role 先於 tag（顯式 ARIA 覆蓋隱式語意）。
 * @param {Element} el
 * @returns {RegionValue|null}
 */
function landmarkRegionOf(el) {
	if (typeof el.getAttribute === "function") {
		const role = el.getAttribute("role");
		if (role) {
			const r = role.toLowerCase().trim();
			if (REGION_MAIN_ROLES.has(r)) return Region.MAIN;
			if (REGION_CHROME_ROLES.has(r)) return Region.CHROME;
		}
	}
	const tag = el.tagName;
	if (REGION_MAIN_TAGS.has(tag)) return Region.MAIN;
	if (REGION_CHROME_TAGS.has(tag)) return Region.CHROME;
	return null;
}

/**
 * 元素自身的 class/id hint（§6.5 訊號①）；無訊號回 null。
 * @param {Element} el
 * @returns {RegionValue|null}
 */
function regionHintOf(el) {
	const cls = typeof el.className === "string" ? el.className : "";
	const id = el.id || "";
	if (!cls && !id) return null;
	const s = cls + " " + id;
	if (RE_REGION_MAIN_HINT.test(s)) return Region.MAIN;
	if (RE_REGION_CHROME_HINT.test(s)) return Region.CHROME;
	return null;
}

/**
 * §6.5 cascade 第 2/3 步：無 landmark 祖先時的三訊號 layout-free 評分（不讀 rect）。
 * ① 最近 class/id hint ±2；② link-density > 0.5 → CHROME +2；③ 文字長 >120 → MAIN +2、<40 → CHROME +1。
 * 同分/零訊號 → MAIN（非對稱預設：main 誤判 chrome 餓死正文＝高害、反向只是早譯＝低害）。
 * @param {Element} block
 * @param {RegionValue|null} hint  最近 class/id hint（含自身；由 walk stack 或 walk-up 提供）
 * @returns {RegionValue}
 */
function heuristicRegion(block, hint) {
	let main = 0;
	let chrome = 0;
	if (hint === Region.MAIN) main += 2;
	else if (hint === Region.CHROME) chrome += 2;
	const text = (block.textContent || "").trim();
	const len = text.length;
	if (len > 0 && typeof block.querySelectorAll === "function") {
		let linkLen = 0;
		for (const a of block.querySelectorAll("a")) linkLen += (a.textContent || "").trim().length;
		if (linkLen / len > 0.5) chrome += 2;
	}
	if (len > 120) main += 2;
	else if (len < 40) chrome += 1;
	return chrome > main ? Region.CHROME : Region.MAIN;
}

/**
 * §6.5 完整 cascade（walk-up 形；採集熱路徑用 walkAndLabel 下行 stack 增量等價版、O(1)/段）：
 * 1 最近 landmark 祖先（含自身）首個命中即定 → 2 無 landmark 時三訊號評分 → 3 不確定 MAIN。
 * @param {Element} el  段的 anchor.block
 * @returns {RegionValue}
 */
function classifyRegion(el) {
	for (let n = el; n && n.nodeType === NODE_ELEMENT; n = n.parentElement) {
		const r = landmarkRegionOf(n);
		if (r) return r;
	}
	/** @type {RegionValue|null} */
	let hint = null;
	for (let n = el; n && n.nodeType === NODE_ELEMENT; n = n.parentElement) {
		hint = regionHintOf(n);
		if (hint) break;
	}
	return heuristicRegion(el, hint);
}

// ============================================================================
// §9 Segment IR
// ============================================================================

const SegmentState = Object.freeze({
	PENDING: "pending", DRAFTING: "drafting", DRAFTED: "drafted",
	REFINING: "refining", REFINED: "refined", FAILED: "failed",
	SKIPPED: "skipped", STALE: "stale",
});

/**
 * 段內不可翻的原子區間（code / time）。
 *
 * ⚠ **位移基準＝ `Segment.source`**（正規化「後」的字串），半開區間 `[start, end)`。
 * `extractText` 內部先以未正規化的字串記位移，由 `remapSpansToSource` 在
 * `makeSegmentFromBuffer` 裡換算成 `source` 基準後才進 `meta`；段身上不帶 `extractText` 那條
 * 字串，故那一側的位移對任何下游都不可用。（`meta.replaceSnapshot` 雖然也是未正規化的文字，
 * 但它取自 `blockNode.textContent`、與 `extractText` 的產物不同源，一樣接不上這組位移。）
 *
 * ⚠ 區間邊界落在**正規化後**的字元上，故元素文字以空白起訖時邊界不對稱：該空白會與相鄰的
 * 段落空白塌成同一個字元，而那個字元屬於誰只能二選一。實測 `<code> useState()</code>` 夾在
 * 兩個字之間時，塌出來的空格算進區間（`slice` 得 `" useState()"`）；元素文字整段是空白時則
 * 塌成零長度區間。要逐字還原元素原文的取用端不能只靠這組位移。
 *
 * @typedef {object} ProtectedSpan
 * @property {number} start
 * @property {number} end
 * @property {string} kind   // 'code' | 'time'
 */

/**
 * §9.2 插回模式——譯文怎麼進 DOM。**replace 的唯一擴充點**，兩條觸發軸共用同一條 render 分支：
 * ①段的種類（§P4 button-class）②語言對（簡中→繁中）。詳見 collectSegments 的 decideInsertMode。
 * @typedef {'after-segment'|'replace'|'replace-attr'|'replace-text'} InsertMode
 */

/**
 * 採集單位——同一條管線上三種粒度的文字來源，差別只在 `worthTranslating` 的極短門檻與插回分支。
 * 目前實作 `segment`（inline 合併後的整段）、`attribute`（元素上的可見文字屬性）與
 * `fragment`（簡→繁就地換字時拆出的單顆 text node）。
 * @typedef {'segment'|'attribute'|'fragment'} TranslationUnit
 */

/**
 * @typedef {object} Segment
 * @property {string} id
 * @property {number} order
 * @property {RegionValue} region   // §6.5 / §9.1：採集期算、留 JS 端不過 bridge
 * @property {string} source
 * @property {object} anchor
 * @property {string} state
 * @property {string|null} [lang]   // §3.6 採集期算的有效 lang（最近帶 lang 的祖先，含 <html>）。
 *                                  // 送翻時當來源語的**回退**值——實際來源語由 native 端依內容
 *                                  // 偵測，信心不足才用這欄。三態同 `ownLangOf`。
 * @property {'block'|'button'|'attribute'|'fragment'} [kind]   // §P4：button-class 窄判準命中時 = "button"、
 *                                       // 屬性文字段 = "attribute"、碎片段 = "fragment"
 *                                       //（皆為「段的種類」分類；插回行為看 anchor.insertMode、
 *                                       // 不看本欄）
 * @property {{ protectedSpans?: ProtectedSpan[], skipReason?: string, charCount?: number, replaceSnapshot?: string }} [meta]
 *   replaceSnapshot：原地換字的段專用，採集當下的逐字副本（供插回時字面防呆比對）——
 *   insertMode = "replace" 存未過濾的原始 textContent、"replace-attr" 存屬性原值、
 *   "replace-text" 存該顆 text node 的 nodeValue
 */

/**
 * §9.2 碎片軸的結算單位：同一顆 block 的全部碎片共用一份，採集期（makeFragmentSegments）建立、
 * 掛在每顆碎片的 `anchor.fragmentGroup` 上，供 `insertTranslations` **跨呼叫**累積。
 * `total` 是該 block 產出的碎片數（`null` ＝手搭 segment 的退路，退回單次呼叫內結算）。
 * @typedef {object} FragmentPlan
 * @property {Element} block
 * @property {number|null} total
 * @property {number} arrived   // 已到達 render 的碎片數（寫得成與否都算）
 * @property {{ textNode: Text, snapshot: string, value: string }[]} writes
 * @property {{ textNode: Text, snapshot: string }[]} checks  // 不寫 DOM、但一樣要驗 drift 的碎片
 * @property {string|null} blockSnapshot  // 採集當下整顆 block 的 textContent（`null` ＝手搭退路，見上）
 * @property {WeakSet<Segment>} [seen]  // 已登記到達的碎片段（計相異碎片數、不計插回次數）
 * @property {boolean} refused  // 任一顆碎片失效 ⇒ 整顆 block 放棄，且不可回頭
 * @property {boolean} applied  // 已套用，重複呼叫不再寫第二次
 */

// ============================================================================
// §P5 純連結 run 拆單元：導覽列那種「一個 block 裡並排幾個短連結」的形狀
// ============================================================================

/**
 * 一個 flush 出來的 buffer 若**只由連結與分隔物組成**，就不該合成一段。
 *
 * 導覽列常寫成 `<p><a>Blog</a><br><a>Archives</a><br><a>Tag Cloud</a></p>`——四個獨立的
 * 導覽項在同一個 block 裡並排。整段採集會把它們併成一段送翻，譯文只能以一個 wrapper 掛在
 * `<p>` 之後：四個連結的譯文變成一整條不可點的文字，與原本一項一個連結的形狀對不上。
 *
 * 拆單元＝每個 `<a>` 各自成為一段、各自當自己的 anchor。短連結因此走得到就地換字
 * （`<a>` 與 `href` 都保留、仍可點），長連結退回並列而 wrapper 逐個掛在自己的連結後面。
 *
 * **只在整個 run 都是連結時才拆**：prose 裡的連結（`<p>Click <a>this link</a> here.</p>`）
 * 一拆就把一句話切成三截、語序與上下文全壞，那正是碎片軸刻意不做的事。判準因此是
 * 「除了連結，其餘節點都只是分隔物」——`<br>`、純空白，以及 `·`／`|`／`&middot;` 這類
 * 只有標點與符號的文字節點（沿用 §4 的 `RE_PUNCT_ONLY`，不另立一套標點集）。
 *
 * **至少兩個有實質文字的連結才拆**。單一連結的 block（`<li><a>…</a></li>`）拆了段數不變，唯一
 * 差別是 anchor 從 block 換成 `<a>`——那會改動既有頁面的插回落點，而好處只在導覽列那種語境才
 * 成立。那條路要的是「`<nav>` 內單一連結」這個額外條件，與本函式的「run 形狀」判準不同源，
 * 另由 `soleNavigationLink` 承擔（形狀判準與本函式共用 `linkRunCandidates`）。
 *
 * 「有實質文字」這個限定不是修飾語而是門檻本身：無文字的 `<a>`（jump target `<a id="top"></a>`、
 * 只包 icon 的 `<a><img></a>`）產不出段，把它算進 ≥2 等於讓上一段那條排除項被繞過。
 *
 * ⚠ **「有沒有實質文字」必須與 `makeSegmentFromBuffer` 走同一條路**（`extractText` ＋
 * `normalizeSource`），不可圖快改用 `el.textContent`：無障礙 icon 最常見的寫法是把文字藏在
 * 會被 §3 濾掉的子樹裡（`<a><span class="sr-only">RSS</span></a>`、
 * `<a><svg><title>X</title></svg></a>`、`aria-hidden`／`translate="no"` 包裝），這類連結
 * `textContent` 非空而 `source` 為空。兩條路一漂開，上一段那道保護對它們就整條失效：只有一個
 * 真連結的 block 照樣被拆，anchor 由 block 漂到 `<a>`、插回模式跟著由並列變成破壞性的就地換字。
 * @param {Node[]} buf  flush 當下的 buffer（文件序）
 * @param {((node: Node) => NodeLabel)} [labelOf]  走訪層算好的 label 查詢函式。
 *   **採集路徑一律要傳**——沒有它，下面的 `extractText` 取不到 §3 的過濾結果，門檻就退化成
 *   `textContent`（見上方 ⚠）。省略只保留給「單獨拿這支工具函式問判準」的呼叫端。
 * @returns {Element[]|null}  拆出的連結（≥2 且各自有實質文字），不該拆則 null
 */
function pureLinkRunLinks(buf, labelOf) {
	const candidates = linkRunCandidates(buf);
	// 形狀先判、文字後算：prose 與混了其他元素的 run 在形狀那關就回 null，不必為它們各走一趟子樹
	// （每個候選的 `extractText` 之後在 `makeSegmentFromBuffer` 還會再走一次，這裡只算真的要拆的）。
	if (!candidates || candidates.length < 2) return null;
	const links = substantiveLinks(candidates, labelOf);
	return links.length >= 2 ? links : null;
}

/**
 * §P5 的形狀判準：buffer 是否**只由連結與分隔物組成**，是則回傳其中的 `<a>`（文件序、尚未
 * 依文字過濾），否則 null。分隔物集合見 `pureLinkRunLinks` 的說明，兩條路共用這一份。
 * @param {Node[]} buf
 * @returns {Element[]|null}
 */
function linkRunCandidates(buf) {
	/** @type {Element[]} */
	const candidates = [];
	for (const n of buf) {
		if (n.nodeType === NODE_TEXT) {
			const v = n.nodeValue || "";
			if (v === "" || RE_PUNCT_ONLY.test(v)) continue; // 空白／標點＝分隔物
			return null;                                    // 任何實質文字 ⇒ 這是 prose、不拆
		}
		if (n.nodeType !== NODE_ELEMENT) return null;
		const el = /** @type {Element} */ (n);
		if (el.tagName === "A") { candidates.push(el); continue; }
		if (el.tagName === "BR") continue;                  // §6.2 的換行＝分隔物
		return null;                                        // 其餘元素（`<code>`／`<span>`…）⇒ 不拆
	}
	return candidates;
}

/**
 * 留下有實質文字的連結：判法與 `makeSegmentFromBuffer` 同一條路（`extractText` ＋
 * `normalizeSource`），理由見 `pureLinkRunLinks` 的 ⚠。無實質文字的連結視同分隔物（與 `<br>`
 * 同級）：它在 `makeSegmentFromBuffer` 會因 `source === ""` 早退、成不了段。
 * @param {Element[]} candidates
 * @param {((node: Node) => NodeLabel)} [labelOf]
 * @returns {Element[]}
 */
function substantiveLinks(candidates, labelOf) {
	return candidates.filter((el) => {
		const src = normalizeSource(extractText([el], labelOf).text);
		return src !== "" && !RE_PUNCT_ONLY.test(src);
	});
}

/**
 * §P5 導覽區內的單一連結：block 的 inline 內容只有**一個**連結（其餘是分隔物）、該連結有實質
 * 文字、且 block 最近的 landmark 是導覽區時，回傳該連結；否則 null。
 *
 * 導覽選單最常見的寫法是一項一個 `<li>`、`<a>` 是 `<li>` 的唯一內容（`<nav><ul><li><a>Home</a>
 * </li>…`）。這種 block 不經過 `pureLinkRunLinks`（≥2 才拆），整段軸的 anchor 是 `<li>`、而 `<li>`
 * 不是 button-class ⇒ 每一項都在底下多掛一行不可點的譯文、選單高度加倍。導覽區內的單一連結
 * 與 run 拆出來的連結單元是同一類東西（一個獨立的導覽項），故比照它走 button-class 的判準。
 *
 * **只認導覽區、不認整個 CHROME**：頁首、頁尾、側欄（`<header>`／`<footer>`／`<aside>`）裡的單一
 * 連結常是一句話的唯一內容（「Privacy policy」「Contact the editorial team」），那裡把 anchor
 * 從 block 換成 `<a>` 的好處不成立、卻一樣改動既有頁面的插回落點。導覽區的判法與 §6.5 同源：
 * **最近的** landmark 祖先（含 block 自身）決定，role 先於 tag（`<nav role="main">` 不算導覽區、
 * `<div role="navigation">` 算）；最近的是 `<main>`／`<article>` 就不算，即使更外層還有 `<nav>`。
 *
 * 形狀判準與 `pureLinkRunLinks` 共用 `linkRunCandidates`：形狀上不只一個 `<a>` 的 block（含混了
 * icon 連結的「icon＋文字連結」）不歸這條路，維持整段一段——那不是「唯一內容」。
 * @param {Node[]} buf  flush 當下的 buffer（文件序）
 * @param {Node} blockNode  該 buffer 所屬的 block
 * @param {((node: Node) => NodeLabel)} [labelOf]  同 `pureLinkRunLinks`，採集路徑一律要傳
 * @returns {Element|null}
 */
function soleNavigationLink(buf, blockNode, labelOf) {
	const candidates = linkRunCandidates(buf);
	if (!candidates || candidates.length !== 1) return null;
	// 導覽區先判、文字後算：絕大多數單一連結的 block 不在導覽區內，不必為它們走一趟子樹。
	if (!isInNavigationLandmark(blockNode)) return null;
	const links = substantiveLinks(candidates, labelOf);
	return links.length === 1 ? links[0] : null;
}

/**
 * 最近的 landmark 祖先（含自身）是否為導覽區。判法與 `landmarkRegionOf` 同源：role 只在它是
 * §6.5 認得的 landmark role 時才覆蓋 tag，其餘 role（`list` 之類）不影響 tag 的判定。
 * 非 Element（容器錨）或整條祖先鏈都沒有 landmark ⇒ false。
 * @param {Node} node
 * @returns {boolean}
 */
function isInNavigationLandmark(node) {
	for (let n = node; n && n.nodeType === NODE_ELEMENT; n = n.parentElement) {
		const el = /** @type {Element} */ (n);
		if (landmarkRegionOf(el) === null) continue;
		const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
		const r = role ? role.toLowerCase().trim() : "";
		if (REGION_MAIN_ROLES.has(r) || REGION_CHROME_ROLES.has(r)) return r === "navigation";
		return el.tagName === "NAV";
	}
	return false;
}

// ============================================================================
// 中繼資料行整行不送翻：留言標頭、文章資訊列這類「作者・時間・計數」組成的一行
// ============================================================================

/** 中繼資料行的連結詞數上限（以空白分詞）。 */
const METADATA_LINK_MAX_WORDS = 3;
/** 中繼資料行的連結中，漢字／假名／諺文合計的上限（不以空白分詞的文字改用字數）。 */
const METADATA_LINK_MAX_CJK_CHARS = 4;
const RE_CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
/**
 * 數量片語認得的英文計數單位（小寫、單複數各列）。只認這幾個：「數字＋任意詞」會把
 * `3 people liked` 這類句子當成計數。
 */
const METADATA_COUNT_UNITS = Object.freeze([
	"point", "points", "comment", "comments", "reply", "replies", "vote", "votes", "view", "views",
]);
/** 英文數量片語：數字、計數單位，可再接一個 `by`（`123 points by` 後面接作者連結）。 */
const RE_COUNT_PHRASE_LATIN = new RegExp(
	`^\\p{N}[\\p{N}.,]*\\s*(?:${METADATA_COUNT_UNITS.join("|")})(?:\\s+by)?$`, "iu");
/** 中日韓數量片語：數字後只接漢字／假名／諺文（`12 則留言`），字數另以上限擋。 */
const RE_COUNT_PHRASE_CJK = /^\p{N}[\p{N}.,]*\s*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
/** 中繼資料行的分隔符：`|`、`·`、`•`、`/`、`,`、`;`、`>`、`»`、`›`、破折號、括號、換行、連續空白。 */
const RE_METADATA_SEPARATOR = /\s*[|·•/,;>»›–—[\]()\n]\s*|\s{2,}/u;

/**
 * 留言頁每則留言上方那一行（`使用者名 58 days ago | parent | [–]`）、文章列表的資訊列
 * （`259 points by 使用者名 4 hours ago | 168 comments`）由名字、時間與計數組成，翻了只會在
 * 每則留言底下多掛一行譯文，使用者名還被當句子送翻。拆成逐連結也沒有用：拆開後過得了
 * `worthTranslating` 的通常只剩使用者名，正是最不該送的那一段。因此這種行整行不送翻。
 *
 * 這條判準排在 §P5 兩條路**之後**：§P5 接手的 buffer（純連結 run、導覽區單一連結）不會走到
 * 這裡。它與 §P5 的形狀判準不同源——時間連結常包在帶 `title` 的 `<span>` 裡，`linkRunCandidates`
 * 遇到 `<span>` 就回 null，所以這裡要穿過行內包裝找連結。
 *
 * 全部成立才算中繼資料行：
 * 1. **有結構時間標記**：buffer 內（濾掉的子樹不算）至少一個值整段是 ISO 8601 日期（時間）形的
 *    `<time>`（值取 `datetime`，沒有就取文字），或 `title` 整段是該形的元素（見 `isTimeMarker`）。
 *    只靠文字形狀（`58 days ago`）不算——那會撞上數字開頭的導覽連結與帶日期的標題清單。
 * 2. **項目 ≥ 2**：項目＝有實質文字的連結，加上帶時間標記、本身不是連結的元素（後者整顆算一個
 *    時間項，裡面的連結不另計）。
 * 3. **每個連結與時間項都短**：≤ `METADATA_LINK_MAX_WORDS` 個以空白分隔的詞，且漢字／假名／諺文
 *    合計 ≤ `METADATA_LINK_MAX_CJK_CHARS` 個。後半條補的是不以空白分詞的文字：一個中日文標題整串
 *    只算一個詞，只看詞數會把「標題連結＋`<time>`」的文章清單整行擋掉。時間項同受此閘：帶時間
 *    標記的元素可以包住整段文字（例如帶 ISO 形 `title` 的 `<span>`）。
 * 4. **連結與時間項以外的文字都是分隔或計數**：切開分隔符後，每片都是純標點、純數字，或數量片語
 *    （見 `isCountPhrase`：`123 points by`、`46 comments`、`12 則留言`）。
 *
 * 連結文字的取法與 §P5 同一條路（`extractText` ＋ `normalizeSource`，濾掉的子樹不算）。
 * @param {Node[]} buf  flush 當下的 buffer（文件序）
 * @param {((node: Node) => NodeLabel)} labelOf  走訪層算好的 label 查詢函式
 * @returns {boolean}
 */
function isMetadataLine(buf, labelOf) {
	// 結構時間標記先判、其餘後算：絕大多數 buffer 裡沒有任何時間標記，不必為它們走一趟子樹。
	if (!buf.some(hasTimeMarkerWithin)) return false;
	/** @type {string[]} */
	const links = [];
	/** @type {string[]} */
	const timeItems = [];
	/** @type {string[]} */
	const residual = [];
	let marked = false;
	/**
	 * @param {Node} n
	 * @param {boolean} inItem  已在某個連結或時間項裡（文字歸該項、不算殘餘）
	 */
	const walk = (n, inItem) => {
		if (n.nodeType === NODE_TEXT) {
			if (!inItem) residual.push(n.nodeValue || "");
			return;
		}
		if (n.nodeType !== NODE_ELEMENT) return;
		if (labelOf(n).disp === "SKIP_SUBTREE") return;
		const el = /** @type {Element} */ (n);
		if (el.tagName === "BR") {
			if (!inItem) residual.push("\n");
			return;
		}
		const isMarker = isTimeMarker(el);
		if (isMarker) marked = true;
		if (!inItem && (isMarker || el.tagName === "A")) {
			const text = normalizeSource(extractText([el], labelOf).text);
			(el.tagName === "A" ? links : timeItems).push(text);
			for (let c = el.firstChild; c; c = c.nextSibling) walk(c, true);
			return;
		}
		for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inItem);
	};
	for (const n of buf) walk(n, false);
	if (!marked) return false;
	const substantive = (/** @type {string} */ t) => t !== "" && !RE_PUNCT_ONLY.test(t);
	const linkTexts = links.filter(substantive);
	if (linkTexts.length + timeItems.filter(substantive).length < 2) return false;
	if (!linkTexts.every(isShortMetadataLink)) return false;
	if (!timeItems.filter(substantive).every(isShortMetadataLink)) return false;
	return residual.join("").split(RE_METADATA_SEPARATOR).every((piece) => {
		const p = piece.trim();
		return p === "" || RE_PUNCT_ONLY.test(p) || (RE_NUMERIC.test(p) && RE_HAS_NUM.test(p))
			|| isCountPhrase(p);
	});
}

/**
 * @param {string} text  已 normalize 的連結文字
 * @returns {boolean}
 */
function isShortMetadataLink(text) {
	if (text.split(/\s+/u).length > METADATA_LINK_MAX_WORDS) return false;
	return (text.match(RE_CJK_CHAR) || []).length <= METADATA_LINK_MAX_CJK_CHARS;
}

/**
 * 數量片語：英文只認計數單位（`METADATA_COUNT_UNITS`），中日韓文字的單位至多
 * `METADATA_LINK_MAX_CJK_CHARS` 個字。
 * @param {string} p  已去頭尾空白的殘餘文字片
 * @returns {boolean}
 */
function isCountPhrase(p) {
	if (RE_COUNT_PHRASE_LATIN.test(p)) return true;
	return RE_COUNT_PHRASE_CJK.test(p) && (p.match(RE_CJK_CHAR) || []).length <= METADATA_LINK_MAX_CJK_CHARS;
}

/**
 * 結構時間標記：值整段是 ISO 8601 日期（時間）形的 `<time>`（值取 `datetime`，沒有就取文字），
 * 或 `title` 整段是該形的元素。`datetime` 只在 `<time>` 上算：`<ins>`／`<del>` 也帶 `datetime`，
 * 但它們包的是增刪的內文。
 * @param {Element} el
 * @returns {boolean}
 */
function isTimeMarker(el) {
	if (el.tagName === "TIME") {
		const value = el.getAttribute("datetime") ?? el.textContent ?? "";
		if (RE_ISO_DATETIME.test(value.trim())) return true;
	}
	const title = el.getAttribute("title");
	return title != null && RE_ISO_DATETIME.test(title.trim());
}

/**
 * `isMetadataLine` 的前置篩：節點自身或子孫有沒有可能的時間標記（不看過濾，寬於正式判準）。
 * @param {Node} n
 * @returns {boolean}
 */
function hasTimeMarkerWithin(n) {
	if (n.nodeType !== NODE_ELEMENT) return false;
	const el = /** @type {Element} */ (n);
	if (isTimeMarker(el)) return true;
	for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (hasTimeMarkerWithin(c)) return true;
	return false;
}

// ============================================================================
// §6 採集演算法（兩遍 walk + buffer flush）
// ============================================================================

/** 子節點走訪：open shadow root 穿透（§5 C1）。 */
function* childNodes(node) {
	for (const c of node.childNodes) yield c;
}

/**
 * @typedef {object} NodeLabel
 * @property {NodeDisposition} disp
 * @property {StyleInfo|null} cs
 * @property {boolean} isBlock         // shallow block ∨ 含 block 子（forceBlock 上傳）
 * @property {boolean} hasBlockDescendant // §P4：isBlock 拆解出的純子代旗標（不含自身 shallowBlock），
 *                                         // 供 button-class 窄判準「無 block 子」核對（KO-5）
 * @property {boolean} transparent     // §2.4 display:contents：本身無盒，第二遍就地展開子節點重判
 * @property {string|null} lang        // §3.6 有效 lang（三態、同 ownLangOf）：自身 lang，否則繼承祖先
 *                                     // （含 <html>）；`""`＝語言未知（不繼承）、`null`＝整鏈皆無 lang
 * @property {RegionValue|null} region     // §6.5 最近 landmark 祖先（含自身）；無 landmark 為 null
 * @property {RegionValue|null} regionHint // §6.5 最近 class/id hint（含自身）；無訊號為 null
 * @property {string} [cause]          // SKIP_SUBTREE 的理由（見 SKIP_CAUSE_ALREADY_TARGET）；其餘處置不帶
 */

/**
 * 第一遍：標籤 + forceBlock 上傳 + 算 hasBlockDescendant + region landmark/hint 下行增量（§6.5）。
 * @param {Element|Document|DocumentFragment} root  同 collectSegments：元素或容器節點
 * @param {CollectContext} ctx
 * @returns {WeakMap<Node, NodeLabel>}
 */
function walkAndLabel(root, ctx) {
	/** @type {WeakMap<Node, NodeLabel>} */
	const labels = new WeakMap();

	// §6.5 region 初始 context：root 祖先鏈的最近 landmark / hint（root 自身由 visit 首層算）。
	/** @type {RegionValue|null} */
	let rootLandmark = null;
	/** @type {RegionValue|null} */
	let rootHint = null;
	// §3.6 lang 同走下行增量（最近者勝）：root 的起始值取自祖先鏈（root ＝ <body> 時通常是 <html lang>）。
	/** @type {string|null} */
	let rootLang = null;
	const rootEl = /** @type {Element} */ (root);
	// 容器根沒有 `parentElement`，但 ShadowRoot 有宿主：自 `host` **含自身**起上溯，shadow 內的段
	// 因此沿用宿主的有效 lang 與 region——與第一遍走訪進 `el.shadowRoot` 時傳下去的值同一個答案
	// （見 visit 的 shadowRoot 分支），也才讓「同一棵 shadow 樹換個根重採」拿到相同標記。
	// `Document`／`DocumentFragment` 無宿主 ⇒ 無種子，`lang`／`region` 由子代自己的屬性決定。
	const seedStart = rootEl.parentElement || containerHostOf(root);
	for (let n = seedStart; n && n.nodeType === NODE_ELEMENT; n = n.parentElement) {
		if (!rootLandmark) rootLandmark = landmarkRegionOf(n);
		if (!rootHint) rootHint = regionHintOf(n);
		if (rootLang === null) rootLang = ownLangOf(n); // "" 也算找到（語言未知）、停止上溯
		if (rootLandmark && rootHint && rootLang !== null) break;
	}

	/**
	 * @param {Node} node
	 * @param {RegionValue|null} landmark  繼承的最近 landmark region
	 * @param {RegionValue|null} hint      繼承的最近 class/id hint
	 * @param {string|null} lang           繼承的最近 lang（§3.6）
	 * @returns {boolean} hasBlockDescendant（含自身為 block）
	 */
	function visit(node, landmark, hint, lang) {
		const { disp, cs, cause } = classifyNode(node, ctx);
		if (disp === "SKIP_SUBTREE") {
			labels.set(node, {
				disp, cs, isBlock: false, hasBlockDescendant: false, transparent: false,
				lang, region: landmark, regionHint: hint, cause,
			});
			return false;
		}
		if (disp === "OPAQUE_INLINE") {
			labels.set(node, {
				disp, cs, isBlock: false, hasBlockDescendant: false, transparent: false,
				lang, region: landmark, regionHint: hint,
			});
			// **子孫仍要標記**：§6.2 併字改成查 label 過濾（子樹內 `aria-hidden`／`hidden`／
			// `translate="no"`／`display:none` 的內容不得混進 source），沒標的子孫在 WeakMap 上是
			// miss、過濾就落回 fail-open。標記不改變 OPAQUE 自身的語義：本節點仍回 false（不可分割、
			// 視為 inline），子孫的 block 訊號一律不上傳、也不會各自成段（第二遍不展開 OPAQUE）。
			// 子孫的 lang／region 沿用繼承值：OPAQUE 子孫永不成段，這幾欄只有成段時才被讀。
			for (const child of childNodes(/** @type {Element} */ (node))) {
				visit(child, landmark, hint, lang);
			}
			return false; // 不展開、不可分割、視為 inline
		}
		// WALK
		if (node.nodeType === NODE_TEXT) {
			labels.set(node, {
				disp, cs, isBlock: false, hasBlockDescendant: false, transparent: false,
				lang, region: landmark, regionHint: hint,
			});
			return false;
		}

		const el = /** @type {Element} */ (node);
		// §6.5 下行增量：最近者勝（更近 landmark / hint 覆蓋繼承值）、O(1)/段。
		const region = landmarkRegionOf(el) || landmark;
		const nearHint = regionHintOf(el) || hint;
		// `??` 不能換成 `||`：`lang=""`（語言未知）是有效值、不得回退成繼承（見 ownLangOf）。
		const ownLang = ownLangOf(el);
		const nearLang = ownLang === null ? lang : ownLang;
		let hasBlockChild = false;
		for (const child of childNodes(el)) {
			if (visit(child, region, nearHint, nearLang)) hasBlockChild = true;
		}
		if (el.shadowRoot) {
			// shadow 內的段沿用宿主元素的有效 lang（`closest` 不跨 shadow 邊界、下行增量會，
			// 方向上更接近使用者對「這塊是什麼語言」的直覺）。
			let shadowHasBlockChild = false;
			for (const child of childNodes(el.shadowRoot)) {
				if (visit(child, region, nearHint, nearLang)) shadowHasBlockChild = true;
			}
			if (shadowHasBlockChild) hasBlockChild = true;
			// shadow root 自己也記一筆：第二遍會把它當巢狀容器走（見 collect 尾端），頂層 run 的
			// anchor 就是它，段 region 要從這筆讀到宿主所在的區。值與「以這棵 shadow 樹為根」時
			// 種子自宿主含自身上溯得到的相同，兩條路採出同一組標記。
			labels.set(el.shadowRoot, {
				disp: "WALK", cs: null, isBlock: shadowHasBlockChild,
				hasBlockDescendant: shadowHasBlockChild, transparent: false,
				lang: nearLang, region, regionHint: nearHint,
			});
		}

		const shallowBlock = isShallowBlock(el, cs);
		// §2.4 透明穿透：display:contents 不產生盒 → 標透明，第二遍就地展開子節點當父的子節點重判。
		// FORCE_BLOCK 白名單與 role=button 一律贏（§2.2 / §P4 KO-5）：isShallowBlock 已為 true 就不透明，
		// 該元素照常當 block flush 邊界，其子代仍各自成段——差別只在容器內的裸 inline 不與容器外的相鄰
		// inline 併段，屬保守側，不必為此在集合規則上再開特例。
		const transparent = !shallowBlock && !!cs && isTransparentDisplay(cs.display);
		// forceBlock 上傳：自身 block，或含 block 子（混排）→ 走 block flush 分支。
		// 透明元素回傳的是「子代有沒有 block」——穿透後那些 block 就是父的直接子代，訊號照樣要上傳，
		// 父才會走混排 flush 分支（§2.5）。
		const isBlock = shallowBlock || hasBlockChild;
		labels.set(node, {
			disp, cs, isBlock, hasBlockDescendant: hasBlockChild, transparent,
			lang: nearLang, region, regionHint: nearHint,
		});
		return isBlock;
	}

	visit(root, rootLandmark, rootHint, rootLang);
	return labels;
}

/** §2.2 shallow block 判斷（白名單先、computed 後）。 */
function isShallowBlock(el, cs) {
	if (FORCE_BLOCK_TAGS.has(el.tagName)) return true;
	// §P4 KO-5：role=button 強制視為 block flush 邊界（不受 computed display 影響），
	// 讓 <span role="button">…</span> 這類非天生 block 標籤也能取得自身 anchor。
	if (hasButtonRole(el)) return true;
	const d = cs ? cs.display : "";
	if (d === "none" || d === "") return false;
	return !isInlineDisplay(d);
}

/**
 * 第二遍：用 labels 組翻譯單位（consecutiveInline 累積、block 邊界 flush）。
 * @param {Element|Document|DocumentFragment} root  元素或容器節點（`Document`／`DocumentFragment`／
 *   `ShadowRoot`）。容器根的保證面見尾端 root 閘：`Document` 與連接態 `ShadowRoot` 全程可用；
 *   detached 的 `DocumentFragment` 接受但無保證（其元素在真引擎下 computed display 為空字串、
 *   §5 [9] 會整批剪掉，只剩頂層裸文字）。
 * @param {CollectContext} ctx
 * @param {{ walkId?: number }} [opts]
 * @returns {Segment[]}
 */
function collectSegments(root, ctx, opts = {}) {
	const labels = walkAndLabel(root, ctx);
	const walkId = opts.walkId ?? 0;
	/** @type {Segment[]} */
	const segments = [];
	let order = 0;

	function labelOf(node) {
		return labels.get(node) || classifyLabel(node, ctx);
	}
	function classifyLabel(node, c) {
		const { disp, cs, cause } = classifyNode(node, c);
		const isBlock = node.nodeType === NODE_ELEMENT && disp === "WALK"
			&& isShallowBlock(/** @type {Element} */ (node), cs);
		const transparent = !isBlock && node.nodeType === NODE_ELEMENT && disp === "WALK"
			&& !!cs && isTransparentDisplay(cs.display);
		// 未知子代資訊時保守視為「有 block 子」，防禦路徑不誤判為 button-class（§P4）。
		return {
			disp, cs, isBlock, hasBlockDescendant: true, transparent,
			lang: null, region: null, regionHint: null, cause,
		};
	}
	/**
	 * §2.4 透明穿透：`display:contents` 元素不產生盒，走訪時就地以其子節點取代自身（可巢狀）。
	 * 攤平發生在組段之前，所以容器內外的 inline 會併進同一段、容器不再是 flush 邊界。
	 *
	 * ⚠ **適用範圍是有條件的、不是全稱**：只有 `transparent` 為真者會被攤平，而 `transparent`
	 * 在 `isShallowBlock` 已判 true 時恆為假（見 §2.2 註記處）——FORCE_BLOCK 白名單與
	 * `role=button` 排在讀 `display` 之前、一律優先（§2.2 / §P4 KO-5）。所以能講的只有
	 * 「**非** FORCE_BLOCK、**非** `role=button` 的 `display:contents` 容器不再當 anchor」；
	 * 這兩類容器仍會成為自己的 `anchor.block`，即使 computed display 是 `contents`（無盒）。
	 *
	 * 殘留後果照舊要知道：無盒元素當 anchor 時 `getBoundingClientRect()` 全零，於是 `defaultMeasure`
	 * 落在「相交」分支回 0 → `keyOf` 的 band 與 bucket 皆為 0。也就是**它永遠量不出「已離開視窗」**：
	 * 不論實際捲到哪裡都照 band 0 計價，因而壓過真正已捲出視窗的段（那些是 band 1）。
	 * ⚠ 但**無盒這件事不會讓它贏過**同樣在視窗內的段——`keyOf` 回的是 `[band, rank, bucket, order]`，而真正
	 * 相交的段 band 與 bucket 同樣是 0，勝負因此落在 `rank`（CHROME 段 1、其餘 0）與 `order`
	 * （文件序）上；同 rank 下，文件序在後的無盒 anchor 仍排在較早的可見段之後。
	 * 譯文插入位置也可能錯位。
	 * **這是已知殘留、由測試釘住，不是「不可能發生」。** 要消掉它得先決定「`role=button` 的
	 * contents 容器該不該有自己的 anchor」，方向與上述兩條既有優先規則相反，屬另一題。
	 * 回傳 [節點, label] 對，省掉呼叫端重查一次 label。
	 * @param {Node} node
	 * @returns {Generator<[Node, NodeLabel]>}
	 */
	function* effectiveChildren(node) {
		for (const child of childNodes(node)) {
			const label = labelOf(child);
			if (label.transparent) {
				// §3.9 攤平點是透明元素在整條走訪裡**唯一一次**露面的地方——它自己從不被 yield，
				// 呼叫端那條「走訪到的元素採自身 title」因此永遠看不到它。無盒元素的 tooltip 照樣
				// 顯示，少了這裡，`display:contents` 容器上的 `title` 是永遠採不到、也不會自癒的漏譯。
				// `walked` 成立：`transparent` 只在 `disp === "WALK"` 時為真（見 visit 與
				// classifyLabel），自身閘早已過。採自身一次即止，子代由下面的遞迴各自處理。
				if (hasOwnTitle(/** @type {Element} */ (child))) {
					collectAttributes(child, { walked: true });
				}
				yield* effectiveChildren(child);
				continue;
			}
			yield [child, label];
		}
	}
	/**
	 * §6.5 段 region：landmark 由第一遍 walk stack 增量取得；無 landmark 時 flush 點三訊號評分。
	 * @param {Node} blockNode
	 * @returns {RegionValue}
	 */
	function regionOfBlock(blockNode) {
		if (!blockNode) return Region.MAIN;
		// 已算好的 region 先讀、再落 nodeType 守衛：容器錨（`ShadowRoot`／`DocumentFragment`）
		// 的段也在 `labels` 內，它那一筆的 region 由種子（`ShadowRoot.host` 上溯）算出，是正解。
		// 守衛擺前面會讓非 Element 的容器錨一律短路成 MAIN，與同一棵樹內元素錨的段 region 相反。
		const label = labels.get(blockNode);
		if (label && label.region) return label.region;
		// 守衛留在這裡：無 landmark 的容器落 §6.5 的保守 MAIN，且永不進 `heuristicRegion`
		// （那裡讀 `el.textContent` 與連結密度，容器上量不到有意義的值）。
		if (blockNode.nodeType !== NODE_ELEMENT) return Region.MAIN;
		const el = /** @type {Element} */ (blockNode);
		if (label) return heuristicRegion(el, label.regionHint);
		return classifyRegion(el); // 不在 labels（防禦路徑）→ 完整 walk-up cascade
	}

	/**
	 * §3.6 段的有效 lang：`walkAndLabel` 的下行增量值優先，其餘走 `effectiveLangOf` 的 walk-up。
	 *
	 * ⚠ **只有 WALK 節點的 `label.lang` 算過自身的 `lang` 屬性**：`walkAndLabel` 的
	 * SKIP_SUBTREE 與 OPAQUE_INLINE 兩個分支存的是**繼承值**（原本的前提是那兩類節點的子孫
	 * 永不成段、該欄沒有讀者）。而屬性段的宿主恰恰全在那兩類裡——`<img>`／`<input>`／
	 * `<textarea>` 是 SKIP_SUBTREE、`<code>`／`<time>` 的 `title` 是 OPAQUE ⇒ 照採 `label.lang`
	 * 會讓 `<img lang="en" alt="…">` 拿到頁面的 `lang`、宿主自己標的那個被丟掉。
	 *
	 * 三態原樣傳出去（`null`＝整條祖先鏈都沒有 `lang`、`""`＝最近的 `lang` 值為空＝語言未知）：
	 * 把它們折成同一個值會讓「沒人標過」與「明講不知道」在送翻時變成同一件事，而 HTML 對
	 * `lang=""` 的定義正是「不要繼承祖先」。
	 * @param {Node} node
	 * @returns {string|null}
	 */
	function langOfNode(node) {
		const label = labels.get(node);
		if (label && label.disp === "WALK") return label.lang; // 文字節點亦走這條（無 lang 屬性可言）
		if (!node || node.nodeType !== NODE_ELEMENT) return label ? label.lang : null;
		return effectiveLangOf(/** @type {Element} */ (node));
	}

	/**
	 * §P4 KO-5 完整判準：標籤／role 命中 + 無 block 子（含自身、含各深度子代）+ 段落原文 ≤20 字 +
	 * 只有純文字子代（防原地換字用 textContent 整個覆寫時，連帶砍掉 icon 等非文字元素子節點）。
	 *
	 * `linkUnit` 是 §P5 拆出來的連結單元：它以**所在位置**取代標籤／role 那道閘——一個只由連結
	 * 組成的 run 裡，每個連結就是一個獨立的導覽項，與按鈕同類。**其餘三道閘一條都不放**：長度、
	 * 無 block 子照樣要過；「只有純文字子代」對連結單元放寬成「寫入目標下探得到」
	 * （`replaceWriteTarget`：`<a><span>…</span></a>` 這類透明包裝），下探不到就照常退回並列。
	 * 按鈕軸不放寬：`<button><span>…</span></button>` 維持原判準。
	 * @param {Node} blockNode
	 * @param {string} source  已 normalize 的段落原文（此段的翻譯來源文字）
	 * @param {{ linkUnit?: boolean }} [opts]
	 * @returns {boolean}
	 */
	function isButtonClassCandidate(blockNode, source, opts = {}) {
		if (!blockNode || blockNode.nodeType !== NODE_ELEMENT) return false;
		if (!opts.linkUnit && !isButtonClassElement(/** @type {Element} */ (blockNode))) return false;
		if (source.length > BUTTON_CLASS_MAX_CHARS) return false;
		const el = /** @type {Element} */ (blockNode);
		if (!(opts.linkUnit ? replaceWriteTarget(el) : hasOnlyTextChildren(el))) return false;
		const label = labels.get(blockNode);
		const hasBlockDescendant = label ? label.hasBlockDescendant : true; // 未知時保守判有
		return !hasBlockDescendant;
	}

	/**
	 * §9.2 插回模式決策——`insertMode` 是 replace 的**唯一**擴充點，兩條觸發軸走同一條 render 分支：
	 * - ①**段的種類**：button-class 窄判準命中（§P4 KO-5/6/7；並列插回會破按鈕排版）。
	 * - ②**語言對**：簡中來源 → 繁中目標（§3.6；簡繁字面幾乎相同，並排只是重複且難看）。
	 *
	 * 兩軸共用一組**結構安全前提**：只有純文字子代。原地換字用 `textContent` 整個覆寫、會連帶
	 * 砍掉 icon／inline 標記且無法還原，不安全者一律退回 `after-segment`——並列 wrapper 只加
	 * sibling、不動原文，天生安全。①軸的這道閘在 `isButtonClassCandidate` 內（窄判準的一部分），
	 * ②軸在本函式補上。
	 *
	 * ②軸的結構閘**不再是二選一**：帶 inline 子代（`<strong>`／`<a>`／icon）的簡中段改回
	 * `replace-text`——逐個 text node 各自換字、一個元素節點都不碰，破壞性比整段覆寫更低，
	 * 故不必退回並列。仍退回並列的是**有 block 子代**的段：那種段的 buffer 只涵蓋它的一部分
	 * 文字，而防自吞標記記在 block 上、值是整顆元素的 `textContent`（見 insertTranslations），
	 * 子 block 自己那段之後被換掉就會讓標記與現值對不上、把已譯的碎片重採一輪。
	 * ①軸不走碎片：按鈕的窄判準本來就要求只有純文字子代，不存在「有 inline 子代的按鈕」這一路。
	 *
	 * **兩軸不共用**的是①軸的 `BUTTON_CLASS_MAX_CHARS` 長度閘——那是按鈕排版的約束、不是語言
	 * 的約束。為免②軸把①軸刻意退回的長按鈕撿走，本函式對所有 button-class 元素直接退回。
	 * @param {Node} blockNode
	 * @param {string} source        已 normalize 的段落原文（②軸的 script 安全閘要用）
	 * @param {boolean} buttonClass  已算好的 §P4 窄判準結果（其內部已含結構安全前提）
	 * @returns {InsertMode}
	 */
	function decideInsertMode(blockNode, source, buttonClass) {
		if (buttonClass) return "replace";
		if (!blockNode || blockNode.nodeType !== NODE_ELEMENT) return "after-segment";
		const el = /** @type {Element} */ (blockNode);
		// ①軸的元素沒通過窄判準＝刻意退回（太長／有 block 子／有元素子代），②軸不得從旁邊撿走
		// ——否則 21 字的按鈕在簡中頁會繞過 ≤20 字閘，換字照樣撐破按鈕排版。
		if (isButtonClassElement(el)) return "after-segment";
		// 文件／頁面根不就地取代：覆寫 <body> 的 textContent 不是「段」層級該做的事。
		if (el.tagName === "BODY" || el.tagName === "HTML") return "after-segment";
		if (!isTraditionalChineseTarget(ctx.targetLang)) return "after-segment";
		const label = labels.get(blockNode);
		if (!isSimplifiedChinese(langOfNode(blockNode))) return "after-segment";
		// **安全閘**：lang 常來自頁面級回退（`<html lang="zh-CN">`），簡中站內未標 lang 的
		// 英文留言區、日文引用段都會落在同一個 lang 底下。就地取代是破壞性的（原文從頁面
		// 消失、只剩 data 屬性），而「簡繁字面幾乎相同所以不必並排」的理由對這些段完全不成立。
		// 故再要求段自身的文字真的是漢字且無假名／諺文（沿用 §4.9 同一組 script 判準）。
		// 這**不是**依內容偵測語言那一層：它只會縮小 replace 的範圍、判不出來一律退回並列。
		if (!RE_HAS_HAN.test(source) || RE_HAS_KANA.test(source) || RE_HAS_HANGUL.test(source)) {
			return "after-segment";
		}
		if (hasOnlyTextChildren(el)) return "replace";
		// 碎片軸的適用面比整段軸窄一層：有 block 子代的段退回並列（理由見上方 header）。
		const hasBlockDescendant = label ? label.hasBlockDescendant : true; // 未知時保守判有
		return hasBlockDescendant ? "after-segment" : "replace-text";
	}

	function collect(node) {
		/** @type {Node[]} */
		let buffer = [];
		const flushHere = () => {
			if (buffer.length) {
				// §P5：整個 run 都是連結時逐連結各成一段（anchor 換成該 `<a>`），否則照舊整段一段。
				const links = pureLinkRunLinks(buffer, labelOf);
				if (links) {
					// region 沿用所在 block 的值、不讓拆出的單元自己重算：`heuristicRegion` 的
					// 連結密度算的是**子代**連結（`block.querySelectorAll("a")`），anchor 本身就是
					// `<a>` 時 linkLen 恆為 0 ⇒ 導覽列賴以判 CHROME 的那道訊號永不觸發，region 會
					// 由 CHROME 翻成 MAIN、rootMargin 與 eager 預算跟著錯層（導覽列搶在正文之前
					// 取譯）。拆單元是同一個 block 的細分、畫面位置沒變，region 本該與拆前同值。
					const region = regionOfBlock(node);
					for (const a of links) makeSegmentFromBuffer([a], a, { linkUnit: true, region });
				} else {
					// §P5 導覽區內的單一連結：只在它**真的走得到就地換字**時才把 anchor 換成 `<a>`。
					// 過不了 button-class 判準的（太長、帶寫入目標下探不到的元素子代）照舊以 block 當 anchor 整段一段——
					// 那時換 anchor 唯一的效果是把並列 wrapper 從 block 之後挪到 `<a>` 之後，改動既有
					// 頁面的插回落點卻換不到任何好處。region 不必像上面那樣由呼叫端給定：這條路只在導覽區
					// landmark 內成立，`<a>` 與 block 的 region 都由同一個 landmark 決定（chrome）、恆同值。
					const navLink = soleNavigationLink(buffer, node, labelOf);
					const navSource = navLink ? normalizeSource(extractText([navLink], labelOf).text) : "";
					if (navLink && isButtonClassCandidate(navLink, navSource, { linkUnit: true })) {
						makeSegmentFromBuffer([navLink], navLink, { linkUnit: true });
					} else {
						// §P5 兩條路都不接手之後才判：留言標頭這類中繼資料行整行不送翻（見 isMetadataLine）。
						makeSegmentFromBuffer(buffer, node, { metadataLine: isMetadataLine(buffer, labelOf) });
					}
				}
			}
			buffer = [];
		};
		for (const [child, label] of effectiveChildren(node)) {
			if (child.nodeType === NODE_COMMENT || child.nodeType === NODE_PI) continue; // G5
			const { disp, isBlock } = label;
			if (disp === "SKIP_SUBTREE") {
				// 標籤黑名單（`<img>`／`<input>`／`<textarea>`／`<area>`）擋下的元素仍可能帶使用者
				// 讀得到的屬性文字；其餘 skip 訊號（自家標記／hidden／translate="no"／display:none／
				// 自身 lang 已是目標語）由 collectAttributes 自己補檢，見該函式。
				collectAttributes(child);
				continue; // 不切段：跳過不可見/無關子樹，buffer 續接
			}
			// 走訪到的元素：採它自身的 `title`（全域屬性，任何標籤都可能掛）。放在所有分支之前、
			// 每顆子元素恰好一次——底下三條路各自只處理子孫（遞迴 collect／collectAttributesWithin
			// 都從子節點起算），不會重複採同一顆。被攤平的 `display:contents` 容器不會走到這裡，
			// 它在 effectiveChildren 的攤平點採一次（那是它唯一露面的地方）。
			// 熱路徑：`hasAttribute` 這一道守衛寫在呼叫端，讓沒有 `title` 的絕大多數元素連函式
			// 呼叫都省掉（collectAttributes 內仍自己再檢一次，不依賴呼叫端）。
			if (child.nodeType === NODE_ELEMENT && hasOwnTitle(/** @type {Element} */ (child))) {
				collectAttributes(child, { walked: true });
			}
			if (child.nodeType === NODE_ELEMENT && /** @type {Element} */ (child).tagName === "BR") {
				buffer.push(child); // §6.2 BR→\n（extractText 處理）
				continue;
			}
			if (disp === "OPAQUE_INLINE") { buffer.push(child); continue; }
			// 行內節點整顆推進 buffer、不再遞迴（文字由 extractText 抽），但**屬性宿主可能就藏在
			// 這顆行內節點底下**——`<p><a><img alt="…"></a> …</p>` 是真實頁面最常見的圖片擺法。
			// 這條補走行內子樹的屬性；文字面的行為一個字都沒改。
			if (!isBlock) {
				if (child.nodeType === NODE_ELEMENT) collectAttributesWithin(child);
				buffer.push(child);
				continue; // inline / text → 累積
			}
			// block → 先 flush 既有 buffer，再遞迴
			flushHere();
			collect(child);
		}
		flushHere();
		// §5 C3：宿主帶 open shadow root 時，light 子代走完後再把 shadow 樹當巢狀容器走一輪。
		// 兩邊在渲染樹上不相鄰（shadow 內容取代宿主的 light 內容、light 節點只經 <slot> 露面），
		// 上面先 flush、shadow 頂層 run 另起一段，不與 light 的 run 併在一起。頂層 run 的 anchor
		// 是 shadow root 本身，插回與觀察由 resolveInsertRef／resolveObserveTarget 承接。
		// closed shadow root 的 `shadowRoot` 為 null，結構上走不進去。
		if (node.nodeType === NODE_ELEMENT && /** @type {Element} */ (node).shadowRoot) {
			collect(/** @type {Element} */ (node).shadowRoot);
		}
	}

	/**
	 * §3.9 屬性文字採集：收元素身上的可見屬性文字，逐屬性各成一段。兩種來源——① 因標籤黑名單
	 * 而整棵跳過的元素（`ATTRIBUTE_TARGETS` 表內三個宿主）的表列屬性；② 走訪到的元素自身的全域
	 * `title`（呼叫端帶 `walked` 表明，見 GLOBAL_ATTRIBUTE_TARGET）。
	 *
	 * 屬性段與段落的切分完全正交——不進 buffer、不觸發 flush，也就不影響任何既有段的邊界；
	 * 它只是把原本零產出的空元素（`<img>`／`<input>`）第一次變成採集對象。
	 * @param {Node} node  走訪中的子節點：被標成 SKIP_SUBTREE 者，或帶 `walked` 的走訪到元素
	 * @param {{ walked?: boolean }} [opts]  walked＝該元素已過 classifyNode 的自身閘，只補檢 [8] 自身 lang
	 */
	function collectAttributes(node, opts = {}) {
		if (node.nodeType !== NODE_ELEMENT) return;
		const el = /** @type {Element} */ (node);
		const attrs = ATTRIBUTE_TARGETS.get(el.tagName);
		// 走訪到的元素才有資格採全域的 `title`（見 GLOBAL_ATTRIBUTE_TARGET）；表格裡那三個宿主
		// 即使因標籤黑名單整棵跳過也算數——它們是渲染出來的圖片與表單控制項，tooltip 看得到。
		//
		// 第三種宿主＝**帶著我方原地換字標記而被整棵跳過的元素**。它是被我方自己的標記擋下的，
		// 不是被頁面的訊號擋下的：上一輪走訪時它過了全部自身閘、也確實渲染在頁面上。少了這條，
		// 站台事後在這種元素上新增或改寫 `title`（內文一個字沒動 ⇒ 標記仍命中 ⇒ 恆走 SKIP_SUBTREE）
		// 就永遠採不到，是一條不會自癒的漏譯。下面的自身訊號補檢照跑，事後才加的 `hidden` 仍擋得住。
		const takesTitle = el.hasAttribute(GLOBAL_ATTRIBUTE_TARGET)
			&& (opts.walked === true || !!attrs || el.hasAttribute("data-koine-translated"));
		// 熱路徑快速退場：頁面上絕大多數元素既不在白名單、也沒有 `title`，到此為止只付一次
		// Map.get 與一次 hasAttribute（皆不觸發 reflow）。下面的自身訊號補檢因此不會攤到每顆元素。
		if (!attrs && !takesTitle) return;
		if (opts.walked === true) {
			// 走訪到的元素已由 classifyNode 評估過 [1]／[5]／[6]／[9]（過了才會是 WALK／OPAQUE），
			// 在此重跑只是白付一次 getStyle 與一輪屬性讀取。**唯獨 [8] 要補**：OPAQUE 的 return
			// 排在 [8] 之前（見 opaqueSelfSkips 的註解），`<code lang="zh-TW" title="…">` 的自身
			// lang 從未被評估過。
			//
			// 屬性軸刻意不套 isPageLevelElement 的身分豁免：`collect` 只採子代的 title、從不採
			// 採集根自身的，所以頁面根一旦豁免，`<body title>` 會在 `<html>` 為根時成段、在
			// `<body>` 為根時不成段——反而把兩種採集根的輸出拆開。這裡不是漏套身分豁免，是刻意不套。
			if (isAlreadyTargetLang(el, ctx.targetLang)) return;
		} else {
			// 這批標籤在 classifyNode [2] 的標籤黑名單就返回了，[1]／[5]／[6]／[8]／[9] 五道**自身**
			// 訊號對它們從未評估過——一律在此補齊，判準直接借既有函式、不另寫一份（`<img hidden alt>`、
			// `<input translate="no" placeholder>`、`display:none` 的輸入框都該一個字都不採）。
			// 祖先方向的剪枝則是免費的：祖先落 SKIP_SUBTREE 時 collect 根本不會遞迴進來。
			if (el.hasAttribute("data-koine-id") || el.classList.contains("koine-translated")) return;
			if (opaqueSelfSkips(el, ctx)) return;                 // [5] 屬性訊號 + [6] translate="no" + [9] style
			if (isAlreadyTargetLang(el, ctx.targetLang)) return;  // [8] 自身 lang 已是目標語
		}
		if (attrs) for (const attr of attrs) collectOneAttribute(el, attr);
		if (takesTitle) collectOneAttribute(el, GLOBAL_ATTRIBUTE_TARGET);
	}

	/**
	 * §3.9 單一屬性成段（白名單與剪枝由呼叫端 collectAttributes 判完）。
	 * @param {Element} el
	 * @param {string} attr
	 */
	function collectOneAttribute(el, attr) {
		if (!attributeApplies(el, attr)) return;
		const raw = el.getAttribute(attr);
		if (raw == null) return;
		// 逐屬性防自吞：標記值＝上一輪寫進去的譯文逐字副本，與現值全等＝我方譯文還在原位、
		// 這個屬性這一輪不必再採。不等＝站台自己改過（SPA 換文案），當作新內容重新採集。
		//
		// 判準用**全等**、不是段落軸那條「仍含」：段落軸要容忍站台在同一顆元素上追加子節點
		// （計數 badge、icon）而譯文仍在原位，屬性值沒有子節點這回事，改了就是整個被換掉。
		// 殘留的兩個 data 屬性一律留到插回期才處理（§8 讀寫分離：採集期不寫 DOM）——
		// 新值仍走屬性軸就被整批蓋掉，是這條路上唯一的結局。
		if (el.getAttribute(attributeTranslatedMark(attr)) === raw) return;
		const source = normalizeSource(raw);
		if (source === "") return;
		const wt = worthTranslating(source, { unit: "attribute" });
		const id = makeId(walkId, order);
		const region = regionOfBlock(el);
		// anchor.block 是 Element ⇒ observeSegments 的 observe 與 defaultMeasure 的 rect 量測
		// 天生可用，屬性軸不需要另開一條排程路徑。refNode 只有並列插回會讀。
		const anchor = { block: el, insertMode: "replace-attr", attr, refNode: null };
		const lang = langOfNode(el);
		if (!wt.worth) {
			segments.push({
				id, order, region, source, lang, kind: "attribute", anchor,
				state: SegmentState.SKIPPED, meta: { skipReason: wt.reason, charCount: source.length },
			});
			order++;
			return;
		}
		segments.push({
			id, order, region, source, lang, kind: "attribute", anchor,
			state: SegmentState.PENDING, meta: { replaceSnapshot: raw },
		});
		order++;
	}

	/**
	 * §3.9 行內子樹裡的屬性宿主。走法與 collect 的分支語義一致：SKIP_SUBTREE 的元素交給
	 * collectAttributes（白名單與剪枝訊號由它自己判，非白名單者連帶不下探——`<span hidden><img>`
	 * 因此整棵擋住）、OPAQUE_INLINE 不下探（`<code>`／`<time>` 是不可分割原子）、其餘續往下走。
	 * 走訪到的元素（含 OPAQUE_INLINE 自身）的全域 `title` 一律交給 collectAttributes 帶 `walked` 採。
	 * @param {Node} node
	 */
	function collectAttributesWithin(node) {
		for (const [child, label] of effectiveChildren(node)) {
			if (child.nodeType !== NODE_ELEMENT) continue;
			if (label.disp === "SKIP_SUBTREE") { collectAttributes(child); continue; }
			// 走訪到的元素自身仍可能掛 `title`（`<p><a title="…">…</a></p>`）——採它、不下探
			// 的規則不變：OPAQUE 是不可分割原子，它的子樹不再走。
			if (hasOwnTitle(child)) collectAttributes(child, { walked: true });
			if (label.disp === "OPAQUE_INLINE") continue;
			collectAttributesWithin(child);
		}
	}

	/**
	 * 把一段 buffer 結算成 Segment。
	 * @param {Node[]} buf
	 * @param {Node} blockNode
	 * @param {{ linkUnit?: boolean, region?: RegionValue, metadataLine?: boolean }} [opts]  §P5 拆出的連結單元
	 *   （`linkUnit` 見 isButtonClassCandidate；`region` 由呼叫端給定，用於沿用所在 block 的值）；
	 *   `metadataLine`＝這段是中繼資料行（見 isMetadataLine），整段 skipped、不送翻
	 */
	function makeSegmentFromBuffer(buf, blockNode, opts = {}) {
		const { text, spans } = extractText(buf, labelOf);
		// spans 的位移必須跟著 `source` 走（見 remapSpansToSource），故有 span 的段才要索引對照表；
		// 沒有 span 的段不為此配置陣列。（有 span 但走下面任一條早退的段仍會白配置一次——純空白段
		// 的 `source === ""`、以及被 `worthTranslating` 判掉的段，兩條路上對照表都用不到。兩個判斷
		// 都要先有 `source`，而 `source` 與對照表同一趟算出來，要避開就得為這種段多跑一趟折疊。）
		const { source, map } = spans.length
			? normalizeSourceWithMap(text)
			: { source: normalizeSource(text), map: null };
		if (source === "") return; // §6 / C2：純空白間隔不產段（連 skipped 都不建）
		const wt = worthTranslating(source);
		const region = opts.region ?? regionOfBlock(blockNode);
		const lang = langOfNode(blockNode);
		// 文字本身不值得翻的理由優先：中繼資料行的判定只把原本會送翻的段改成不送。
		const skipReason = !wt.worth ? wt.reason : opts.metadataLine ? "metadata-line" : null;
		if (skipReason) {
			segments.push({
				id: makeId(walkId, order), order, region, source, lang,
				anchor: makeAnchor(buf, blockNode),
				state: SegmentState.SKIPPED, meta: { skipReason, charCount: source.length },
			});
			order++;
			return;
		}
		// §9.2：插回模式在採集期決定（render 只認 anchor.insertMode、不再各自判斷觸發條件）。
		const buttonClass = isButtonClassCandidate(blockNode, source, opts);
		const insertMode = decideInsertMode(blockNode, source, buttonClass);
		// §9.2 碎片軸：整段成一段的路到此為止，改由 makeFragmentSegments 逐 text node 各產一段。
		// 整段的 `source`／`spans` 在此之前已算過，但那是**這條分支的前置條件**、不是白算：
		// `worthTranslating` 的各條判準（URL／email／檔名…）與 `decideInsertMode` 的漢字安全閘
		// 都問「這整段值不值得、該不該就地換字」，碎片化只在整段已通過之後才細分粒度。
		if (insertMode === "replace-text") {
			makeFragmentSegments(buf, blockNode, region, lang);
			return;
		}
		/** @type {Segment} */
		const seg = {
			id: makeId(walkId, order), order, region, source, lang,
			anchor: makeAnchor(buf, blockNode, insertMode), state: SegmentState.PENDING,
		};
		// §P4：button-class 是「段的種類」分類，保留供觀測／後續規則用；插回行為看 insertMode。
		if (buttonClass) seg.kind = "button";
		// §P5 透明包裝：寫入目標不是 block 自己時記在 anchor 上，插回時拿它核「結構沒變」。
		// 只在下探過的連結單元才記；其餘 replace 段的寫入目標恆為 block、anchor 形狀不變。
		if (insertMode === "replace" && opts.linkUnit) {
			const target = replaceWriteTarget(/** @type {Element} */ (blockNode));
			if (target && target !== blockNode) seg.anchor.writeTarget = target;
		}
		// replaceSnapshot 存採集當下「未過濾」的原始 textContent（非 source——source 已被 extractText
		// 過濾掉 SKIP_SUBTREE 子代／ruby 注音等）：插回時只需拿它與插回當下的 textContent 做同一
		// property 兩次讀值的字面比對，不必重放 collect() 的過濾規則、不會有兩套還原邏輯彼此漂移的風險。
		const replaceMode = insertMode === "replace";
		if (spans.length || replaceMode) {
			seg.meta = {};
			// map 非 null ⟺ 這段有 span（上面依 spans.length 決定要不要產表）。
			if (map) { seg.meta.protectedSpans = remapSpansToSource(spans, map); seg.meta.charCount = source.length; }
			if (replaceMode) seg.meta.replaceSnapshot = blockNode.textContent || "";
		}
		segments.push(seg);
		order++;
	}

	/**
	 * §9.2 碎片軸：buffer 內每個 text node 各成一段（`insertMode = "replace-text"`）。
	 *
	 * **只服務簡→繁就地換字這一條路**（`decideInsertMode` 的②軸）。一般翻譯軸不碎片化：
	 * 逐 text node 送翻等於把一句話拆成幾截各自翻，語序與上下文都會壞；簡→繁不重排語序，
	 * 拆開送翻與整段送翻的結果逐字相同，才換得到「元素結構一個都不碰」這個好處。
	 *
	 * 文字來源與 `extractText` 同一套過濾（見 fragmentTextNodes）：SKIP_SUBTREE 子樹不採、
	 * `<rt>`／`<rp>` 注音不採、OPAQUE（`<code>`／`<time>`）整棵不採——後者順帶讓
	 * `protectedSpans` 在碎片段上恆為空：不可翻的原子直接不進碎片，比事後靠位移保護更強。
	 * `<br>` 在整段軸是接一個 `\n`、在碎片軸則自然落在兩個 text node 的邊界上。
	 *
	 * @param {Node[]} buf
	 * @param {Node} blockNode
	 * @param {RegionValue} region  整段軸已算好的段 region，碎片共用（同一個 block、同一個區域）
	 * @param {string|null} lang  整段軸已算好的有效 lang，供未進 labels 的 text node 回退
	 */
	function makeFragmentSegments(buf, blockNode, region, lang) {
		// 同一顆 block 的碎片共用一份結算計畫：render 端逐段被呼叫（translateSegment →
		// insertTranslations([seg])），沒有這份跨呼叫的共用物件，「全有或全無」就只在批次呼叫
		// 的測試裡成立，生產路徑上每次呼叫都只看得到一顆碎片、必然逐顆各寫各的。
		// 另存整顆 block 的逐字文字：碎片各自的快照只蓋得住「會成為碎片的那些 text node」，而防自吞
		// 標記的值是整顆 textContent。落在標記內、卻不在任何碎片裡的文字有兩類——判掉的碎片
		// （數字／標點／網址，不進 total、也沒有 replaceSnapshot）與剪枝子樹裡的文字
		// （hidden／aria-hidden／translate=no，fragmentTextNodes 根本不走訪）。站台在採集後改掉
		// 這兩類文字，逐碎片的檢查全數通過、整批照寫，標記於是把站台剛換上的新內容一起包了進去
		// ⇒ classifyNode [1] 的「標記值仍在現值裡」恆成立、整棵跳過，新內容被鎖成已譯且不自癒。
		// 整段軸本來就有這道 block 級比對（`block.textContent !== snapshot` 即放棄），碎片軸補上。
		/** @type {FragmentPlan} */
		const group = {
			block: /** @type {Element} */ (blockNode),
			total: 0, arrived: 0, writes: [], checks: [], refused: false, applied: false,
			blockSnapshot: typeof blockNode.textContent === "string" ? blockNode.textContent : null,
		};
		for (const textNode of fragmentTextNodes(buf, labelOf)) {
			// raw 是這顆 text node 的逐字原值：既當插回時的防呆快照，也是寫回時要保留的前後空白來源。
			const raw = textNode.nodeValue || "";
			const source = normalizeSource(raw);
			if (source === "") continue; // §6 / C2 同一條：純空白節點不產段（連 skipped 都不建）
			// 極短門檻對碎片無效（unit）：`<p>看 <strong>這裡</strong> 吧</p>` 拆出來的「看」「吧」
			// 是完整、使用者讀得到的字，套段落的門檻會把它們整批判掉、只剩中間那截被換字。
			const wt = worthTranslating(source, { unit: "fragment" });
			// 碎片的 lang 逐顆各算：同一顆 block 裡可能夾著 `<span lang="ja">`，而碎片軸的插回是
			// 破壞性的就地換字，套 block 級的答案會連它一起換掉。未進 labels 的 text node（防禦
			// 路徑）退回 block 級——那是碎片化之前就算好的同一顆 block 的有效 lang。
			const fragmentLabel = labels.get(textNode);
			const fragmentLang = fragmentLabel ? fragmentLabel.lang : lang;
			const anchor = { block: blockNode, insertMode: "replace-text", textNode, refNode: textNode };
			if (!wt.worth) {
				segments.push({
					id: makeId(walkId, order), order, region, source, lang: fragmentLang, anchor,
					state: SegmentState.SKIPPED, meta: { skipReason: wt.reason, charCount: source.length },
				});
				order++;
				continue;
			}
			// 只有 PENDING 的碎片會走到 render，故也只有它們計進 total；SKIPPED 的碎片永遠不會
			// 到達，計進去會讓整顆 block 永遠等不到齊。
			anchor.fragmentGroup = group;
			group.total++;
			segments.push({
				id: makeId(walkId, order), order, region, source, lang: fragmentLang, kind: "fragment", anchor,
				state: SegmentState.PENDING,
				meta: { replaceSnapshot: raw, charCount: source.length },
			});
			order++;
		}
	}

	// root 自身的處置也算數：`walkAndLabel` 會分類 root，落 SKIP_SUBTREE / OPAQUE_INLINE 就整棵
	// 不採。少了這道閘，`collect` 直接走 `effectiveChildren(root)`，而子代根本沒進 `labels`
	// （visit 在 SKIP_SUBTREE root 即 return），於是全落 `classifyLabel` 防禦路徑被重判成 WALK
	// ——root 的 `translate="no"` / `hidden` / `aria-hidden` / `contenteditable` / `display:none`
	// 被靜默吃掉。生產路徑 root 恆為 `<body>`（且 BODY 在 §3.5 降級集合裡）故現況不變，
	// 但以**元素**子樹為 root 呼叫（動態重採）時這是必要的。
	//
	// ⚠ 範圍：`root` 可以是元素，也可以是容器節點（`Document`／`DocumentFragment`／`ShadowRoot`）。
	// 容器根經 `classifyNode` 的容器分支落 WALK，此閘因而放行；容器頂層直接掛裸文字或 inline 時，
	// 段就在容器上成形、`anchor.block` 是容器本身（非 Element）。**下游兩個 consumer 都有對應的
	// 解析步**：`insertTranslations` 以 `resolveInsertRef` 退到段末節點插回，`observeSegments` 以
	// `resolveObserveTarget` 退到 `ShadowRoot.host`、無代理者不觀察而直接入列。兩者皆不再靜默
	// 丟譯文、也不再把非 Element 餵進 `observe()`（WebIDL 簽名只收 `Element`、真引擎會丟 TypeError）。
	//
	// 保證面分三級：`Document` 與 body 根同輸出（root-invariance，由測試逐 fixture 釘住）；
	// 連接態 `ShadowRoot` 全程可用（種子取 host、觀察取 host、插回落在 shadow 樹內）；
	// detached 的 `DocumentFragment`（`<template>.content`）接受但**無保證**——真引擎對未連接節點的
	// computed display 回空字串，§5 [9] 會把它的元素整批剪掉、只剩頂層裸文字，且它永遠不與視窗相交。
	//
	// （順帶更正兩個容易寫錯的因果，逐項實測過：①子代不在 `labels` **不等於**剪枝失效——
	// 它們改走 `classifyLabel` 重算、`disp` 原樣保留，document root 下 `<head>`／`<script>`／
	// `hidden` 全都照跳。②**lang 與 region 也沒掉**：兩者各有等價回退（`regionOfBlock` 對未進
	// labels 者跑完整 walk-up cascade、`decideInsertMode` 對未進 labels 者改呼 `effectiveLangOf`），
	// 實測 doc-root 與 body-root 的 region 逐項相同。真正掉的是**兩件與「子代結構」有關的事**，
	// 因為 `classifyLabel` 只算 `isShallowBlock`、沒有子代資訊：`isBlock` 少了 `hasBlockChild`
	// 上傳 ⇒ §2.5 混排 flush 分支失效（實測 `<span>裸字 <p>block 子</p> 裸字</span>` 由 3 段垮成
	// 1 段、anchor 落到 `<body>`、block 子代文字被整個吞進同一段）；`hasBlockDescendant` 保守判
	// true ⇒ button-class 窄判準永遠不命中，該段的 `insertMode` 因此也跟著不同。再加上 root
	// 自身的處置被吃掉——後者正是本閘要補的。）
	//
	// 容器根本來擋著的兩個風險都已各自解掉、不再是本閘的理由：① 頁面級的剪枝豁免原本掛在
	// `<body>` 的標籤上，往上移到 `<html>` 會讓 `<html lang="zh-TW">`／`<html class="notranslate">`
	// 這類主流寫法整份文件歸零——現由 `isPageLevelElement` 以**身分**豁免（§3.5／§3.6），三種根同
	// 輸出；② 容器頂層裸文字／inline 的非 Element anchor——現由上述兩支解析器承接。
	//
	// 第二遍走訪也會主動進 `el.shadowRoot`（§5 C3，見 collect 尾端）：以 `<body>` 為根時，
	// block 宿主的 shadow 樹當巢狀容器走，頂層 run 的 anchor 一樣是 shadow root、同走上述兩支解析器。
	// inline 宿主不在此列——它整顆進 buffer、由 extractText 抽字，而 extractText 不跨 shadow 邊界。
	if (labelOf(root).disp === "WALK") collect(root);
	return segments;
}

/** §8.1 id = "k" + base36(walkId) + "-" + base36(order)。 */
function makeId(walkId, order) {
	return "k" + (walkId >>> 0).toString(36) + "-" + (order >>> 0).toString(36);
}

/**
 * §6.4 / §9.2 anchor 載體：block = 正在收的 block 容器（collect frame 透傳，
 * 比事後 closestBlock(段末節點) 準——巢狀 inline 的段末是 inline 父，會落錯位）；
 * refNode 指段末節點（re-query / v2 替換用）；insertMode 是 render 的唯一分派鍵（§9.2）。
 * @param {Node[]} buf
 * @param {Node} blockNode
 * @param {InsertMode} [insertMode]
 */
function makeAnchor(buf, blockNode, insertMode = "after-segment") {
	return { block: blockNode || null, insertMode, refNode: buf[buf.length - 1] };
}

/**
 * §9.2 並列插回的參考節點：譯文 wrapper 要落在**誰**後面。
 *
 * 元素 anchor 一律回 block 自身（既有行為、一字未改）。容器 anchor（`Document`／
 * `DocumentFragment`／`ShadowRoot`）沒有 `after()`——`ChildNode.after` 是子節點介面，容器不是
 * 任何人的子節點——改回段末節點（`anchor.refNode`，`Text` 與 `Element` 都有 `after()`）。
 * 段末節點正是這段原文在容器頂層的最後一顆節點，wrapper 落在它之後＝落在整段原文之後，
 * 與元素 anchor 的視覺結果相同（譯文接在原文下方）。
 *
 * `contains` 守衛擋的是「採集與插回之間站台把那顆節點搬走了」：容器 anchor 沒有別的落點可退
 * （元素 anchor 至少還有 block 自己的位置），錯位插回會把譯文丟到不相干的地方。守不住就回
 * `null`、由呼叫端放棄本次插回，下一輪採集重來。
 * @param {Node} block
 * @param {{ refNode?: Node }} anchor
 * @returns {Node|null}
 */
function resolveInsertRef(block, anchor) {
	if (!block) return null;
	if (typeof /** @type {any} */ (block).after === "function") return block;
	const ref = anchor && anchor.refNode;
	if (!ref || typeof /** @type {any} */ (ref).after !== "function") return null;
	if (typeof /** @type {any} */ (block).contains !== "function") return null;
	return /** @type {any} */ (block).contains(ref) ? ref : null;
}

/**
 * §10.1 觀察目標：這顆 anchor 要拿**哪個元素**去問 IntersectionObserver「進場了沒」。
 *
 * 元素 anchor 回自身。`ShadowRoot` 回宿主元素——宿主在文件裡、進場時機與 shadow 內的內容一致。
 * 其餘容器回 `null`＝沒有可觀察的代理，呼叫端據此改為立即入列（不觀察）：detached 容器永遠
 * 不與視窗相交，等 IO 等於永遠不翻。
 *
 * **只有容器走特例**：非容器的 block 一律原樣回，手搭 segment（測試與防禦路徑，`block` 可能是
 * 任意物件）因此與改動前行為逐字相同——這裡要縮的是容器，不是順便替既有呼叫端加型別檢查。
 * @param {Node} block
 * @returns {Element|null}
 */
function resolveObserveTarget(block) {
	if (!block) return null;
	if (isContainerNode(block)) return containerHostOf(block);
	return /** @type {Element} */ (block);
}

// ============================================================================
// §6.2 extractText 特判（br / ruby）+ 記 code/time protectedSpans
// ============================================================================

/**
 * ⚠ 回傳的 `spans` 位移記在 **`text`**（未正規化）上，與 `ProtectedSpan` 對外宣告的
 * `source` 基準不同——`makeSegmentFromBuffer` 會過 `remapSpansToSource` 換算後才寫進 `meta`。
 * 直接取用本函式回傳值的呼叫端（測試）要自己記得這一層。
 *
 * @param {Node[]} buf
 * @param {((node: Node) => NodeLabel)} [labelOf]  走訪層算好的 label 查詢函式。
 *   **採集路徑一律要傳**——沒有它，這裡的遞迴取不到 §3 的過濾結果（見 appendNode 的註解）。
 *   省略只保留給「單獨拿這支工具函式抽文字」的呼叫端，該路徑不套用任何過濾。
 * @returns {{ text: string, spans: ProtectedSpan[] }}
 */
function extractText(buf, labelOf) {
	let text = "";
	/** @type {ProtectedSpan[]} */
	const spans = [];
	for (const node of buf) {
		text = appendNode(node, text, spans, labelOf);
	}
	return { text, spans };
}

/**
 * §9.2 碎片軸的文字來源：buffer 攤成逐個 text node，套用與 `extractText` **同一套**過濾。
 *
 * 逐條對應（走同一份 tag 特判，不另立第二套規則）：
 * - `<br>`：整段軸接一個 `\n`，碎片軸不必特判——`<br>` 本來就把文字切成兩顆 text node。
 * - `<rt>`／`<rp>`：ruby 只取 base，同樣不採。
 * - OPAQUE（`<code>`／`<time>`）：整段軸併成不可翻的原子並記 `protectedSpan`，碎片軸**整棵不採**
 *   ——碎片是逐節點換字，原子既然不可翻就不該有自己的段，也沒有位移需要保護。
 * - 其餘 inline：遞迴子節點，`labelOf` 命中 SKIP_SUBTREE 的子樹整棵不取（隱私過濾，見 appendNode
 *   的註解；碎片軸的呼叫端一律傳 `labelOf`）。
 *
 * @param {Node[]} buf
 * @param {((node: Node) => NodeLabel)} [labelOf]
 * @returns {Text[]} 文件序的 text node（不含純空白的篩選由呼叫端做——那是「值不值得翻」那一層）
 */
function fragmentTextNodes(buf, labelOf) {
	/** @type {Text[]} */
	const out = [];
	const visit = (node) => {
		if (node.nodeType === NODE_TEXT) { out.push(/** @type {Text} */ (node)); return; }
		if (node.nodeType !== NODE_ELEMENT) return;
		const el = /** @type {Element} */ (node);
		const tag = el.tagName;
		if (tag === "BR" || tag === "RT" || tag === "RP") return;
		if (OPAQUE_INLINE_TAGS.has(tag)) return;
		for (const child of childNodes(el)) {
			if (labelOf && labelOf(child).disp === "SKIP_SUBTREE") continue;
			visit(child);
		}
	};
	for (const node of buf) visit(node);
	return out;
}

/**
 * @param {Node} node
 * @param {string} text
 * @param {ProtectedSpan[]} spans
 * @param {((node: Node) => NodeLabel)} [labelOf]
 * @returns {string}
 */
function appendNode(node, text, spans, labelOf) {
	if (node.nodeType === NODE_TEXT) return text + (node.nodeValue || "");
	if (node.nodeType !== NODE_ELEMENT) return text;
	const el = /** @type {Element} */ (node);
	const tag = el.tagName;
	if (tag === "BR") return text + "\n";                 // §6.2-1
	if (tag === "RT" || tag === "RP") return text;        // §6.2-2 ruby 只取 base
	if (OPAQUE_INLINE_TAGS.has(tag)) {                    // code/time 原子 + 記 protectedSpan
		// 原子性不變（併出來仍是單一連續字串、仍不可翻），但**不再一行 textContent 取完**：
		// `textContent` 不看子代的 disp，於是巢在 `<code>`／`<time>` 內的 `aria-hidden`／`hidden`／
		// `sr-only`／`translate="no"`／`display:none` 內容照樣被送往翻譯端點。改走查 label 的遞迴。
		const piece = opaqueTextOf(el, labelOf);
		// 內容全被濾掉 → 不併字、也不記零長 span（[4] 的 hasText 閘讀的是未過濾的 textContent，
		// 擋不住這個情形）。
		if (!piece) return text;
		const start = text.length;
		text += piece;
		spans.push({ start, end: text.length, kind: tag.toLowerCase() });
		return text;
	}
	// 其餘 inline 元素：遞迴子節點（ruby base、巢狀 inline）。`display:contents` 容器不會整個進
	// buffer（走訪層已就地攤平），巢狀在 buffer 內某個 inline 底下時由這條遞迴取到。
	//
	// ⚠ **下面那行 `labelOf` 判斷是隱私過濾的一環、不是可省的最佳化**：這條遞迴自己不跑
	// `classifyNode`，對元素只認得 tagName。**在 `labelOf` 傳進來之前**它什麼都不跳，於是同一份
	// markup 會因為擺在哪個位置而行為不同——直接掛在 block 容器底下被走訪層濾掉，包進一層 `<em>`
	// 就整棵被取進 source 送出去。漏的正是明示不該外送的東西：`display:none`／`hidden`／
	// `aria-hidden`／視覺隱藏類 class／`translate="no"`／`contenteditable` 的使用者輸入／
	// `<script>` 原始碼／自家插回的舊譯文。**現已改成查走訪層算好的 disp**：`labelOf` 先讀
	// `walkAndLabel` 的 WeakMap，走訪過的節點不會為此多跑一次 computed style；命中 SKIP_SUBTREE
	// 的子樹整棵不取。
	// 另注意 `labelOf` 是選用參數、且以 `labelOf &&` 守衛 ⇒ 沒傳就整條過濾靜默失效（不報錯、
	// 型別也擋不住）。採集路徑（`makeSegmentFromBuffer`）一律要傳。
	for (const child of childNodes(el)) {
		if (labelOf && labelOf(child).disp === "SKIP_SUBTREE") continue;
		text = appendNode(child, text, spans, labelOf);
	}
	return text;
}

/**
 * OPAQUE 子樹的文字，套用走訪層的過濾結果。
 *
 * 與 `appendNode` 的差別：這裡**不套 `<br>`／ruby 的 tag 特判**——OPAQUE 的語義是「整棵當一段
 * 不可翻的原子字串」，起點是 `textContent`，但會挖掉走訪層判為 SKIP_SUBTREE 的子樹。⚠ 那組
 * SKIP 不只「明示不該外送」的訊號，也含標籤黑名單（`<svg>`／`<script>`／`<rt>`／`<pre>` 等），
 * 故巢在 OPAQUE 內的注音與 SVG 文字同樣不併——與一般 inline 路徑一致，但**與 `textContent` 不等價**。
 * 巢狀 OPAQUE（`<time>` 內的 `<code>`）同樣只併字、不另記 span，與改動前一致。
 *
 * ⚠ **`labelOf` 缺席時退回未過濾的 `textContent`**：這是原地保留既有行為（`extractText` 的
 * `labelOf` 是選用參數、`appendNode` 也以 `labelOf &&` 守衛），但寫成明寫的分支而非靜默失效——
 * 採集路徑（`makeSegmentFromBuffer`）一律要傳，沒傳就是「單獨拿工具函式抽文字」那條不套過濾的
 * 呼叫端。要把它改成 fail-closed 得先決定該路徑的契約，屬另一題。
 * @param {Node} node
 * @param {((node: Node) => NodeLabel)} [labelOf]
 * @returns {string}
 */
function opaqueTextOf(node, labelOf) {
	if (node.nodeType === NODE_TEXT) return node.nodeValue || "";
	if (node.nodeType !== NODE_ELEMENT) return "";
	const el = /** @type {Element} */ (node);
	if (!labelOf) return el.textContent || "";
	let out = "";
	for (const child of childNodes(el)) {
		const label = labelOf(child);
		// **[8]（自身 lang 已是目標語）不參與這裡的過濾**：那條 skip 的意思是「不必另外翻」，
		// 文字仍在頁面上看得見——挖掉它會讓 `<code>rm <var lang="zh-TW">檔名</var></code>` 只送出
		// `rm `，譯句與 protectedSpan 都缺字。不該外送的那些（自家標記、標籤黑名單、隱藏、
		// `translate="no"`）照挖。
		if (label.disp === "SKIP_SUBTREE" && label.cause !== SKIP_CAUSE_ALREADY_TARGET) continue;
		out += opaqueTextOf(child, labelOf);
	}
	return out;
}

/** 空白判定：`[^\S\n]`、`\n`、`String.prototype.trim` 三者的空白集合聯集恰為 `\s`。 */
const RE_WHITESPACE = /\s/u;
/**
 * 同上、抓極大空白 run。模組層共用一顆，避免每次呼叫都配置。
 *
 * 進 `normalizeSourceCore` 時重設 `lastIndex` 屬**防禦性**、目前用不到：迴圈一定跑到 `exec`
 * 回 `null` 才結束，而規格要求那時自動歸零。日後若在迴圈中加提前 `break`／`return`，那行就
 * 從冗餘變成必要——所以留著。
 */
const RE_WHITESPACE_RUN = /\s+/gu;

/**
 * 空白正規化但保 \n（§11.3）：折疊空白為單一空格、保留換行、trim 兩端。單趟掃描，
 * 可一併就地產出「原字串索引 → `source` 索引」對照表。
 *
 * 折疊語意：**每一段極大空白 run 塌成單一字元——run 內含換行則塌成 `\n`、否則塌成空格——
 * 再 trim 兩端**。這與本函式改寫前的三道 regex 鏈（`[^\S\n]+`→空格、` *\n *`→`\n`、
 * `\n{2,}`→`\n`、`.trim()`）逐字等價，等價性由 `Tests/dom/protected-spans.test.mjs`
 * 以那條 regex 鏈當 oracle 對拍釘住。
 *
 * 之所以不繼續用那條鏈：`protectedSpans` 的位移得換算到 `source` 上（見 `remapSpansToSource`），
 * 而鏈式 `replace` 產不出索引對照表。改成以 `\s+` 逐段抓 run、自己接字串，接的時候順手就記下
 * 每個原索引的落點。與其在產品碼裡留兩套折疊邏輯各自漂移，不如收斂成這一套、讓鏈式版退進
 * 測試當 oracle。
 *
 * @param {string} text
 * @param {number[] | null} map 非 null 時就地填入對照表；呼叫端須配置 `text.length + 1` 格。
 * @returns {string}
 */
function normalizeSourceCore(text, map) {
	let out = "";
	let last = 0;
	RE_WHITESPACE_RUN.lastIndex = 0;
	for (let m = RE_WHITESPACE_RUN.exec(text); m !== null; m = RE_WHITESPACE_RUN.exec(text)) {
		// run 之前的非空白整段 slice 搬走。這裡刻意不逐字元接字串——拿 `Tools/gen-synthetic-page.mjs`
		// 的合成頁抽出真實段字串量過，逐字元版比本函式取代掉的 regex 鏈慢約 3 倍，整段 slice 版才
		// 回到與它同一量級。
		if (m.index > last) {
			if (map) for (let k = last; k < m.index; k++) map[k] = out.length + (k - last);
			out += text.slice(last, m.index);
		}
		// 整段 run 塌成一個字元，run 內每個原索引都落在該字元上。
		if (map) for (let k = m.index; k < m.index + m[0].length; k++) map[k] = out.length;
		out += m[0].includes("\n") ? "\n" : " ";
		last = m.index + m[0].length;
	}
	if (last < text.length) {
		if (map) for (let k = last; k < text.length; k++) map[k] = out.length + (k - last);
		out += text.slice(last);
	}
	if (map) map[text.length] = out.length;
	// trim：run 已極大化（相鄰 run 不可能存在），故 out 的頭尾各最多一個空白字元。
	const lead = out.length > 0 && RE_WHITESPACE.test(out[0]) ? 1 : 0;
	let end = out.length;
	if (end > lead && RE_WHITESPACE.test(out[end - 1])) end--;
	const source = out.slice(lead, end);
	// 被 trim 掉的兩端沒有對應位置，夾到最近的合法端點（頭 → 0、尾 → source.length）。
	if (map) {
		for (let k = 0; k <= text.length; k++) {
			const shifted = map[k] - lead;
			map[k] = shifted < 0 ? 0 : shifted > source.length ? source.length : shifted;
		}
	}
	return source;
}

/** 空白正規化但保 \n（§11.3）。不需要索引對照表時走這條，不配置陣列。 */
function normalizeSource(text) {
	return normalizeSourceCore(text, null);
}

/**
 * 同 `normalizeSource`，另回索引對照表。
 *
 * @param {string} text
 * @returns {{ source: string, map: number[] }} `map[i]` ＝原字串索引 i 在 `source` 上的落點；
 *   長度 `text.length + 1`，尾巴那格是哨兵，供 `[start, end)` 的 end 換算。
 */
function normalizeSourceWithMap(text) {
	/** @type {number[]} */
	const map = new Array(text.length + 1);
	const source = normalizeSourceCore(text, map);
	return { source, map };
}

/**
 * 把 `extractText` 產的 span 位移從**原字串**換算到 **`source`**（§6.2）。
 *
 * 基準取 `source` 這一側，因為段身上只帶得走 `source`：`extractText` 的未正規化字串在
 * `makeSegmentFromBuffer` 返回後就不存在了，位移記在它上面等於指向一個下游拿不到的字串、
 * 無從據以切片。同一個 `meta` 裡的 `charCount` 本來就數 `source.length`，兩欄基準也就此對齊。
 *
 * 條數守恆：逐條就地換算，不新增也不丟棄。內容整段被折疊掉的 span（例如只含空白的 `<code>`）
 * 換算後是零長度區間——那正是它在 `source` 上的實況：沒有任何字元屬於它。
 *
 * ⚠ 就地改寫、**不具冪等性**：同一組 span 換算兩次會變成 `map[map[start]]`，而 `map` 與 `spans`
 * 不同源時 `map[span.start]` 會是 `undefined` 並靜默寫進去。呼叫端須保證「同一次 `extractText`
 * 的產物、只換算一次」——目前唯一呼叫點在 `makeSegmentFromBuffer`。
 *
 * @param {ProtectedSpan[]} spans 就地改寫
 * @param {number[]} map `normalizeSourceWithMap` 產的對照表（須與產出 `spans` 的同一條原字串同源）
 * @returns {ProtectedSpan[]} 同一個陣列
 */
function remapSpansToSource(spans, map) {
	for (const span of spans) {
		span.start = map[span.start];
		span.end = map[span.end];
	}
	return spans;
}

// ============================================================================
// §7.1 並列插回 render 層（採集之後的獨立 pass；§8 讀寫分離：採集期不寫 DOM）
// ============================================================================

/**
 * 把帶譯文的 segment 並列插回 DOM：對每個 `drafted` 且有譯文的 segment，
 * 在其 `anchor.block` 之後（`block.after`）插一個雙語譯文 wrapper（§7.1）。
 *
 * wrapper 帶 `data-koine-id` + `koine-translated` class——再次採集時 classifyNode [1]
 * 先擋自家標記、整棵跳過，故插回不會被自己重採（§7.1 (c) 自吞防護）。
 * 只新增 sibling、不改動原文節點的內容（§7.1 (b)）。唯一會碰到原文節點的是**清除**：該節點
 * 上一輪若走過原地換字、這一輪退回並列插回，插 wrapper 前會把原地換字軸留下的兩個標記清掉
 * （見下方 after-segment 分支），否則沒有任何路徑會再刷新它們。
 *
 * §9.2 例外：`anchor.insertMode === "replace"` 的段改走**原地換字**——不建 wrapper，直接覆寫
 * `block.textContent`，原文存 `data-koine-original`，並以 `data-koine-translated`
 * 當防自吞標記——**值＝寫入的譯文逐字副本**，標記消失或值對不上當下內容都視為未譯、下次採集
 * 會重新產生待譯段（站台自己改字的情形見 classifyNode [1]）。
 *
 * **本分支是 replace 的唯一實作**：觸發條件（§P4 button-class／簡→繁語言對）全在採集期收斂成
 * `insertMode`，render 只看這一個鍵——兩條軸不各做一套、行為不會漂移。
 *
 * §9.2 另一例外：`anchor.insertMode === "replace-text"` 的段（碎片軸）只改一顆 text node 的
 * `nodeValue`，元素節點完全不動；標記與備份仍記在 `anchor.block` 上。碎片**以 block 為單位
 * 全有或全無**：同一顆 block 的碎片只要有一顆寫不成，整顆一個字都不寫、不留標記——理由見
 * 下方套用迴圈。**結算跨呼叫**：生產路徑是每段各自 `insertTranslations([seg])`（見
 * `translateSegment`），計畫因此掛在採集期建立的 `anchor.fragmentGroup` 上、活過單次呼叫。
 *
 * @param {Segment[]} segments
 * @param {{ tag?: string, ledger?: RenderLedger }} [opts]   tag 預設 `div`（M1 固定 block；tag-mirror 留後續；
 *   replace 段不適用）。給了 `ledger` 就把每一筆寫入記進去，供 restoreTranslations 還原。
 * @returns {Element[]} 已插入的 wrapper 或原地換字的元素（依處理序）。碎片軸的 block 只在
 *   「同顆 block 的碎片全數到齊」的那一次呼叫裡套用 ⇒ 一顆 block 至多出現一次、且排在該次
 *   回傳陣列的末端；兄弟尚未到齊的呼叫回傳裡沒有它。
 */
/**
 * §9.2 碎片寫入此刻是否仍成立：值仍是採集當下的逐字快照、且節點此刻仍掛在自己的 block 底下。
 *
 * 字面相等還不夠：站台把整顆節點從 DOM 拆下來（SPA 換版、`element.replaceChildren`）之後，
 * 拆下來的那顆仍留著原值 ⇒ 快照照樣對得上，而寫進去的譯文永遠不會顯示在頁面上，標記卻已經
 * 記成「這段譯好了」。缺快照（防禦路徑、呼叫端手搭 segment）一律視為不可信。
 *
 * **到達時與套用前各檢一次**：碎片是延後套用的（等同顆 block 的兄弟到齊），兩個時刻之間
 * 站台仍可能改字或換掉節點。
 *
 * @param {Element} block
 * @param {Node|null|undefined} textNode
 * @param {string|null} snapshot
 * @returns {boolean}
 */
function fragmentWriteStillValid(block, textNode, snapshot) {
	return !!textNode && textNode.nodeType === NODE_TEXT && typeof snapshot === "string"
		&& textNode.nodeValue === snapshot
		&& typeof block.contains === "function" && block.contains(textNode);
}

function insertTranslations(segments, opts = {}) {
	const tag = opts.tag || "div";
	const ledger = opts.ledger;
	/** @type {Element[]} */
	const inserted = [];
	/** 手搭 segment（`anchor.fragmentGroup` 缺席的防禦路徑）的退路：退回「本次呼叫內結算」。
	 * @type {Map<Element, FragmentPlan>} */
	const callScopedPlans = new Map();
	/** 本次呼叫碰過的碎片計畫，走完迴圈逐一判斷是否已可套用。
	 * @type {Set<FragmentPlan>} */
	const touchedPlans = new Set();
	/**
	 * 登記一顆碎片段「已到達 render」（不論最後寫不寫得成），回傳它所屬的計畫；非碎片段回 `null`。
	 *
	 * **到達數是結算的唯一依據**：譯失敗的段停在 FAILED、根本不會進本函式（見 `translateSegment`），
	 * 於是該顆 block 的計畫永遠差一顆、一個字都不寫、不留標記，下一輪採集照樣撈得回整段未譯內容
	 * ——那正是全有或全無要的結果，不必另設失敗回報路徑。
	 * @param {Segment} seg
	 * @returns {FragmentPlan|null}
	 */
	function arriveFragment(seg) {
		if (!seg.anchor || seg.anchor.insertMode !== "replace-text") return null;
		const block = seg.anchor.block;
		if (!block) return null;
		// 計的是「相異碎片數」、不是「插回次數」：同一顆碎片被插回兩次就會湊足到齊數，於是兄弟
		// 還沒回來就整批寫入、只寫得出半顆區塊，防自吞標記卻照樣寫上——正是全有或全無要擋的鎖死。
		// 生產路徑到不了（translateSegment 以段狀態守住、譯好的段不會再送一次），但呼叫端手動
		// 重送是既有的防禦路徑，這裡一併守住。
		let plan = seg.anchor.fragmentGroup;
		if (!plan) {
			plan = callScopedPlans.get(block);
			if (!plan) {
				// 手搭路徑沒有採集期，block 級快照無從取得（此刻讀到的已經是「插回當下」的值、
				// 比了等於自己跟自己比）⇒ 記 `null`、退回逐碎片檢查，與 `total: null` 同一條退路。
				plan = { block, total: null, arrived: 0, writes: [], checks: [], refused: false, applied: false, blockSnapshot: null };
				callScopedPlans.set(block, plan);
			}
		}
		if (!plan.seen) plan.seen = new WeakSet();
		if (!plan.seen.has(seg)) {
			plan.seen.add(seg);
			plan.arrived++;
		}
		touchedPlans.add(plan);
		return plan;
	}
	/**
	 * 登記一顆「不寫 DOM 的碎片」進計畫的 drift 檢查清單。
	 *
	 * **無寫入不等於免驗**：譯文＝原文（空字串）或根本沒有譯文的碎片不進 `writes`，而 `writes`
	 * 正是到達時與套用前兩道 drift 檢查掃的唯一清單 ⇒ 這種碎片對兩道檢查都是盲的。站台在這段
	 * 期間換掉它那顆 text node，整顆 block 照樣被判「全員到齊且全員有效」而寫入譯文與防自吞
	 * 標記（值＝整顆 textContent），於是 classifyNode [1] 之後每輪採集整棵跳過——站台剛換上的
	 * 新內容被鎖成已譯、不自癒，正是本軸「全有或全無」要擋的失效模式。
	 *
	 * 故改成一樣記進計畫、只是記在另一份清單：不產生任何 `nodeValue` 寫入（回寫同值仍會產出
	 * mutation record，與本檔既有的 MutationObserver 再入顧慮相衝），只讓兩道檢查掃得到它。
	 * 缺快照／快照對不上一律 refuse 整顆 block，與有譯文的碎片同一條紀律。
	 * @param {FragmentPlan} plan
	 * @param {Segment} seg
	 * @returns {void}
	 */
	function checkSilentFragment(plan, seg) {
		const block = plan.block;
		if (typeof block.contains !== "function") { plan.refused = true; return; }
		const textNode = seg.anchor.textNode;
		const snapshot = seg.meta && typeof seg.meta.replaceSnapshot === "string" ? seg.meta.replaceSnapshot : null;
		if (!fragmentWriteStillValid(block, textNode, snapshot)) { plan.refused = true; return; }
		plan.checks.push({ textNode, snapshot });
	}
	for (const seg of segments) {
		if (seg.state !== SegmentState.DRAFTED) continue; // 只消費 drafted（pending / skipped 跳過）
		const text = seg.refined ?? seg.draft;            // §9.1 並列取值 refined ?? draft
		// 型別守衛不可省，且**替 replace 分支擋的比 after-segment 更要緊**：非字串的 text 會被
		// `block.textContent = text` 寫成 "[object Object]"，同時 `data-koine-translated` 被設上
		// → 標記值與被寫壞的 textContent 恰好一致，classifyNode [1] 之後每次採集都整棵跳過，
		// **只要該節點沒被換掉、標記沒被清掉、站台也沒再改字就不會自癒**，而原文只剩在
		// `data-koine-original`（關掉翻譯才換得回來）。同一個壞值走 after-segment 只是多一個垃圾
		// wrapper、原文完好。`seg.refined` 目前全 repo 無寫入端（§9.1 給 v2／外部的預留欄），
		// `Segment` typedef 也沒宣告 draft／refined、tsc 抓不到壞的寫入端。
		// 分工：`text == null` 吃掉 null／undefined（loose `==` 只對這兩者為真、不誤吃 0／false／NaN），
		// 下面那條 `typeof` 只剩非字串。**別把 `text == null` 當冗餘刪掉**——刪了之後 null／undefined
		// 這個完全正常的未譯終態會掉進 warn 分支，每個未譯段噴一則。
		//
		// 兩條分開寫、不併成一條：`text == null` 與 `""` 是**有效終態**（未譯／譯文＝原文，見 §9.1），
		// 靜默跳過是對的；非字串是**程式錯誤**（呼叫端或未來的 refine 寫入端寫壞），靜默跳過會讓
		// 現場呈現成「翻了但沒出現」且無從追——這條值得吵一聲。
		// 有效終態：無譯文 / 譯文＝原文。碎片段仍得登記到達——「譯文＝原文」在碎片軸是常態
		// （`<p>看 <strong>这里</strong> 吧</p>` 拆出來的「看」「吧」簡繁同形），不登記的話
		// 同顆 block 的計畫永遠差這一顆、其餘碎片跟著一個字都寫不出來。
		// 不寫 DOM 仍得驗 drift：見 checkSilentFragment。`text == null`（未譯）與 `""`（譯文＝原文）
		// 在碎片軸是同一種終態——都不寫字、都必須參與整顆 block 的 drift 結算。
		if (text == null || text === "") {
			const silentPlan = arriveFragment(seg);
			if (silentPlan) checkSilentFragment(silentPlan, seg);
			continue;
		}
		if (typeof text !== "string") {
			console.warn("[雅言] 譯文非字串、跳過插回", seg.id, typeof text);
			// 碎片軸：非字串是程式錯誤、不是有效終態 ⇒ 整顆 block 放棄（與 drift 同處置）。
			const badPlan = arriveFragment(seg);
			if (badPlan) badPlan.refused = true;
			continue;
		}
		const block = seg.anchor && seg.anchor.block;
		if (!block) continue;

		// §3.9 replace-attr：屬性文字原地覆寫。元素結構一個都不動、不加 wrapper——屬性沒有子節點
		// 可破壞，故不需要段落軸那道 hasOnlyTextChildren 結構閘，其餘 drift 紀律完全相同。
		if (seg.anchor.insertMode === "replace-attr") {
			const attr = seg.anchor.attr;
			if (typeof attr !== "string" || attr === "") continue;
			if (typeof block.setAttribute !== "function" || typeof block.getAttribute !== "function") continue;
			// 防呆：採集與插回之間是非同步的，屬性值可能已被站台自身 JS 換掉（表單重置、SPA 換文案）。
			// 拿「插回當下」的屬性值對比採集當下存的逐字快照，不符＝譯文對不上目前狀態，放棄本次
			// 覆寫、不留任何標記，下一輪採集會依當下的值重新產生待譯段。缺快照（防禦路徑、呼叫端
			// 手搭 segment）一律視為不可信、放棄覆寫。
			const attrSnapshot = seg.meta && typeof seg.meta.replaceSnapshot === "string" ? seg.meta.replaceSnapshot : null;
			if (attrSnapshot === null || block.getAttribute(attr) !== attrSnapshot) continue;
			// 原文逐字備份在先：中途若 setAttribute 丟例外，頁面上至少留得住還原所需的原值。
			block.setAttribute(attributeOriginalMark(attr), attrSnapshot);
			block.setAttribute(attr, text);
			// 防自吞標記寫在最後，值＝剛寫進去的譯文逐字副本（見 collectAttributes 的比對）。
			block.setAttribute(attributeTranslatedMark(attr), text);
			if (ledger) ledger.attributed.add(block);
			inserted.push(block);
			continue;
		}

		// §9.2 replace-text：碎片軸的原地換字——只寫一顆 text node 的 nodeValue，元素節點一個都不碰。
		// 本迴圈只做**驗收**、不寫 DOM：同一顆 block 的碎片要一起成立才寫（見下方套用迴圈），
		// 而 drift 可能出現在任何一顆上，非得整批看過才知道。
		if (seg.anchor.insertMode === "replace-text") {
			const plan = arriveFragment(seg);
			if (!plan) continue;
			if (typeof block.setAttribute !== "function" || typeof block.contains !== "function") {
				plan.refused = true;
				continue;
			}
			const textNode = seg.anchor.textNode;
			const snapshot = seg.meta && typeof seg.meta.replaceSnapshot === "string" ? seg.meta.replaceSnapshot : null;
			if (!fragmentWriteStillValid(block, textNode, snapshot)) {
				plan.refused = true;
				continue;
			}
			// 前後空白照原樣留住：`source` 過 normalizeSource 已 trim，直接寫譯文會把
			// `<em>強調</em> 之後` 這種 inline 之間的間隔吃掉（元素外觀保留不可退讓）。
			const [, lead, , trail] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(snapshot);
			plan.writes.push({ textNode, snapshot, value: lead + text + trail });
			continue;
		}

		// §9.2 replace：原地換字，不加 wrapper（§P4 KO-5/6/7 與簡→繁共用本分支）。
		if ((seg.anchor.insertMode || "after-segment") === "replace") {
			if (typeof block.setAttribute !== "function") continue;
			// 防呆：採集與插回之間是非同步的（IntersectionObserver lazy 進場 + bridge 往返），
			// 若元素在這段期間被頁面自身 JS 改動（如登入/登出切換文字），代表譯文已對不上目前狀態——
			// 放棄本次覆寫，保留元素目前的真實內容，不標記 data-koine-translated，下次採集會依
			// 當下內容重新產生待譯段。
			//
			// 比對法：拿「插回當下」的 textContent 對比「採集當下」存的 replaceSnapshot——兩次讀同一個
			// property，不重放 collect() 的過濾/擷取規則（曾踩：改用 extractText 版還原比對，
			// 仍會漏掉 aria-hidden / sr-only / SVG <title> 等 SKIP_SUBTREE 子代文字，導致這些完全
			// 未變動的按鈕被誤判 drift 而永遠翻不了）。缺快照（防禦路徑）一律視為不可信、放棄覆寫。
			const snapshot = seg.meta && typeof seg.meta.replaceSnapshot === "string" ? seg.meta.replaceSnapshot : null;
			if (snapshot === null || block.textContent !== snapshot) continue;
			// textContent 字串相等不保證結構沒變：插入一個不含文字的元素子代（如 icon svg）不會讓
			// textContent 出現差異，但仍會被緊接著的 textContent 覆寫整個砍掉。插回前必須用採集時
			// 同一套「只有純文字子代」判準重新核一次目前的即時結構，結構已變同樣視為 drift、放棄覆寫。
			// 透明包裝（`anchor.writeTarget`，見 replaceWriteTarget）同一道檢查：此刻下探到的寫入目標
			// 必須正是採集當下那一顆。沒記的段寫入目標就是 block 自己，與「只有純文字子代」等價。
			const target = seg.anchor.writeTarget || block;
			if (replaceWriteTarget(/** @type {Element} */ (block)) !== target) continue;
			// KO-7 原文存 data 屬性（純資料、無 AT 影響）。這裡刻意存**未過濾的 snapshot**、不是
			// seg.source——它是還原用的逐字副本，連原始空白一起留住才還原得回去。
			// 還原（restoreTranslations）時內文讀 `data-koine-original`（逐字），`title` 另有自己的
			// 一份備份（`data-koine-original-title`，見屬性軸）——兩條軸各存各的、不互相代讀。
			block.setAttribute("data-koine-original", snapshot);
			const targetOriginal = target.textContent || "";
			target.textContent = text;                              // 原地換字（包裝元素原樣留著）
			if (ledger) {
				ledger.blocks.set(block, [{ textNode: target.firstChild, original: targetOriginal, translated: text }]);
			}
			// KO-7 防自吞標記：值＝剛寫進去的譯文逐字副本。classifyNode [1] 拿它跟當下的
			// textContent 比，仍含它才跳過（站台追加子節點時譯文還在原位、照舊跳過）；標記消失、
			// 或整段被換掉到不再含這份副本，才視為未譯、下次採集重新產生待譯段。
			block.setAttribute("data-koine-translated", text);
			inserted.push(block);
			continue;
		}

		// 插回參考點：元素 anchor 就是它自己，容器 anchor 退到段末節點（見 resolveInsertRef）。
		// 解析不出來＝這段的落點已經不可信，放棄插回並留一則警訊——舊版在這裡是靜默 `continue`，
		// 段已經送翻、譯文卻無聲丟失，查起來只看得到「有些段就是沒出現」。
		const ref = resolveInsertRef(block, seg.anchor);
		if (!ref) {
			console.warn("[雅言] 段的插回參考點已失效、略過本次插回", seg.id);
			continue;
		}
		const doc = ref.ownerDocument;
		if (!doc) continue;
		// 這一段上一輪走原地換字、這一輪落到並列插回：站台把文字換成新內容後重新採集，而新原文
		// 不再符合原地換字判準（按鈕軸超過 BUTTON_CLASS_MAX_CHARS 是最常見的一種），
		// decideInsertMode 就會改回 after-segment。原地換字軸留在元素上的兩個標記都指向**上一輪**
		// 的內容，而刷新它們的碼只寫在 replace 分支 ⇒ 不在這裡清，這顆元素會永遠帶著停在上一輪的
		// 快照與防自吞標記，往後每一輪都落在這條路徑、沒有人會刷新。
		// 清除與 wrapper 的插入同屬寫入期，不違 §8 讀寫分離。
		// `title` 不在此處理：它自成一段（屬性軸），刷新與清除由該軸自己的標記負責。
		if (typeof block.hasAttribute === "function" && block.hasAttribute("data-koine-translated")) {
			block.removeAttribute("data-koine-translated");
			block.removeAttribute("data-koine-original");
		}
		const wrapper = doc.createElement(tag);
		wrapper.setAttribute("data-koine-id", seg.id);
		wrapper.className = "koine-translated";
		wrapper.textContent = text;
		ref.after(wrapper);
		if (ledger) ledger.wrappers.add(wrapper);
		inserted.push(wrapper);
	}

	// §9.2 碎片軸的套用：**以 block 為單位全有或全無**。
	//
	// 整段軸的 drift 表現成「一個字都不寫、不留標記」，下一輪採集因此看得到那段新內容。碎片軸
	// 若逐顆各寫各的就少了這個性質：一顆 drift、其餘照寫，最後那道防自吞標記（值＝整顆
	// textContent）仍會被寫上，於是 classifyNode [1] 判「標記值仍在現值裡」成立、整顆 block
	// 從此跳過——**站台剛換上去的那顆新內容被鎖成已譯、且不會自癒**，正是該標記要擋的事。
	// 一起成立才寫、否則整批放棄，下一輪重採，與整段軸同一條紀律。
	//
	// 「一起」的範圍是**同顆 block 的全部碎片**、不是「本次呼叫收到的碎片」：生產路徑逐段呼叫
	// （`translateSegment` → `insertTranslations([seg])`），每次呼叫只看得到一顆碎片。故計畫
	// 掛在採集期建立的 `anchor.fragmentGroup` 上、`total` 是該 block 產出的碎片數，到齊才套用。
	for (const plan of touchedPlans) {
		const block = plan.block;
		if (plan.applied || plan.refused || plan.writes.length === 0) continue;
		if (plan.total != null && plan.arrived < plan.total) continue; // 兄弟未到齊：留給最後到的那次呼叫
		// 延後套用開出一段時間窗：到達時驗過的快照，到這一刻站台仍可能改字或把節點換掉。整批
		// 重驗一次，任一顆不過＝整顆放棄（與到達時同一條紀律，不因為已經等過就放寬）。
		// 不寫字的碎片（譯文＝原文／未譯）同樣要過這一關：它們不在 `writes` 裡，漏掉就等於在
		// 整批寫入前對它們閉眼，drift 會被寫進防自吞標記而鎖死整顆 block。
		const stillValid = (w) => fragmentWriteStillValid(block, w.textNode, w.snapshot);
		if (!plan.writes.every(stillValid) || !plan.checks.every(stillValid)) {
			plan.refused = true;
			continue;
		}
		// 再比一次整顆 block 的文字：逐碎片的檢查掃不到「不是碎片的那些文字」（判掉的碎片、剪枝
		// 子樹內的文字），而防自吞標記的值是整顆 textContent ⇒ 漏比就等於把站台剛換上的新內容
		// 包進標記、鎖成已譯且不自癒（理由全文見 makeFragmentSegments 的 blockSnapshot 註解）。
		// 排在任何寫入之前：這一行到寫標記之間全是同步碼，沒有第二個窗口。
		// 只比這一次、不在到達時比：碎片到達與整批套用之間站台若改了又改回去，並不會造成鎖死，
		// 真正要擋的是「寫入當下對不上」；而每顆碎片到達各讀一次整顆 textContent 是逐節點的白工。
		if (plan.blockSnapshot !== null && (block.textContent || "") !== plan.blockSnapshot) {
			plan.refused = true;
			continue;
		}
		// 原文逐字備份在先（同整段軸），且只存第一次寫入前的完整原文：這裡尚未動過任何節點，
		// 讀到的就是還原所需的原樣；已有備份代表上一輪存過，不覆寫成半譯的中間態。
		if (typeof block.hasAttribute === "function" && !block.hasAttribute("data-koine-original")) {
			block.setAttribute("data-koine-original", block.textContent || "");
		}
		for (const { textNode, value } of plan.writes) textNode.nodeValue = value;
		if (ledger) {
			// plan.writes 是譯文抵達的順序、不是文件序；還原時要依文件序對位，記帳前先排好。沒翻的字
			// （<code>、本來就是繁體的段）也記一筆：站台重寫內容後，才分得出哪些字從來不是譯文。
			const writeOf = new Map(plan.writes.map((w) => [/** @type {Node} */ (w.textNode), w]));
			ledger.blocks.set(block, textNodesOf(block).flatMap((node) => {
				const w = writeOf.get(node);
				const value = node.nodeValue || "";
				if (!w && !value.trim()) return [];
				return [{ textNode: node, original: w ? w.snapshot : value, translated: w ? w.value : value }];
			}));
		}
		// 防自吞標記：值＝寫入後 block 的整顆 textContent。classifyNode [1] 的「仍含標記值」
		// 判準因此對碎片段照舊成立。
		block.setAttribute("data-koine-translated", block.textContent || "");
		plan.applied = true;
		inserted.push(block);
	}
	return inserted;
}

// ============================================================================
// 還原：把 insertTranslations 寫進頁面的三種東西（並列 wrapper／就地換字／換屬性）收回來
// ============================================================================

/**
 * 一輪翻譯寫進頁面的全部紀錄。還原不能只掃整份文件：`document.querySelectorAll` 進不了 shadow root，
 * 也看不到暫時被站台拆下（稍後會掛回來）的節點；碎片軸還得知道原文分屬哪幾顆文字節點。
 * @typedef {object} RenderLedger
 * @property {Set<Element>} wrappers     並列插回的譯文 wrapper
 * @property {Map<Element, { textNode: Node|null, original: string, translated: string }[]>} blocks
 *   就地換字的 block → 這顆 block 上的文字節點（整段換字一筆；碎片軸每顆一筆，沒翻的兩值相同）
 * @property {Set<Element>} attributed   換過屬性的元素（改了哪幾個屬性由元素上的標記認）
 */

/** @returns {RenderLedger} */
function createRenderLedger() {
	return { wrappers: new Set(), blocks: new Map(), attributed: new Set() };
}

/** §3.9 會被換字的屬性名全集：各標籤白名單的聯集，加上全域的 `title`。 */
const TRANSLATED_ATTRIBUTES = Object.freeze(
	[...new Set([...ATTRIBUTE_TARGETS.values()].flat().concat(GLOBAL_ATTRIBUTE_TARGET))]);

/** 頁面上任何一種自家寫入痕跡（wrapper、就地換字標記、各屬性標記）。 */
const RENDERED_SELECTOR = ["[data-koine-id]", "[data-koine-translated]"]
	.concat(TRANSLATED_ATTRIBUTES.map((attr) => `[${attributeTranslatedMark(attr)}]`))
	.join(",");

/**
 * 還原一顆元素上被換過的屬性。屬性現值已不是我方譯文＝站台自己改過，保留站台的值、只清標記。
 * @param {Element} el
 */
function restoreAttributes(el) {
	for (const attr of TRANSLATED_ATTRIBUTES) {
		const translated = el.getAttribute(attributeTranslatedMark(attr));
		if (translated === null) continue;
		const original = el.getAttribute(attributeOriginalMark(attr));
		if (original !== null && el.getAttribute(attr) === translated) el.setAttribute(attr, original);
		el.removeAttribute(attributeTranslatedMark(attr));
		el.removeAttribute(attributeOriginalMark(attr));
	}
}

/** 收集 `root` 底下的文字節點（文件序）。 */
function textNodesOf(root, out = []) {
	for (const child of root.childNodes) {
		if (child.nodeType === NODE_TEXT) out.push(child);
		else if (child.nodeType === NODE_ELEMENT) textNodesOf(child, out);
	}
	return out;
}

/**
 * 還原一顆就地換過字的 block。
 *
 * 記下的文字節點還在，就在它裡面找這一筆落在哪裡。站台若在同一顆元素上重寫過內容
 * （`el.innerHTML = el.innerHTML`、`normalize()`），畫面上仍是我方譯文、記下的節點卻已離線，
 * 這時交給 `alignWrites` 在現有的文字節點裡對位。譯文被接上別的字（`譯文 (3)`）時只換回譯文那一段，
 * 站台加的字留著；找到的已經是原文、或兩者都找不到（站台換成了新內容）就不動。
 * 每一筆都處理完才清標記：漏一筆，下一輪就會把譯文當原文再翻，原文從此找不回來。
 * @param {Element} block
 * @param {{ textNode: Node|null, original: string, translated: string }[]} writes  依文件序
 */
function restoreBlock(block, writes) {
	const spots = [];
	const detached = [];
	for (const write of writes) {
		const { textNode: node, original, translated } = write;
		if (node) {
			// 節點還是原來那顆：站台併進來或接上的字多半在後面，取最早出現的；同一處取較長的。
			const [first] = [translated, original]
				.map((text) => ({ write, node, start: text ? (node.nodeValue || "").indexOf(text) : -1, text }))
				.filter(({ start }) => start >= 0)
				.sort((x, y) => x.start - y.start || y.text.length - x.text.length);
			if (first) spots.push(first);
		}
		if (!node || !block.contains(node)) detached.push(write);
	}
	if (detached.length) spots.push(...alignWrites(detached, textNodesOf(block), spots));
	// 位置全部定好才寫回：邊找邊寫的話，剛寫回的原文若含有另一筆的譯文，會被當成譯文再換一次。
	// 同一顆節點由後往前換，前面的位置才不會因為字數改變而跑掉。
	spots.sort((x, y) => y.start - x.start);
	for (const { write, node, start, text } of spots) {
		if (text === write.original) continue;
		const value = node.nodeValue || "";
		node.nodeValue = value.slice(0, start) + write.original + value.slice(start + text.length);
	}
	block.removeAttribute("data-koine-translated");
	block.removeAttribute("data-koine-original");
}

/**
 * 替每一筆紀錄在 `nodes` 裡找出它現在落在哪裡：順序與紀錄一致、位置不重疊，對上的總字數最多。
 *
 * 一筆紀錄在頁面上可能仍是譯文，也可能已被站台寫回原文，兩種都要對：只找譯文的話，一段的譯文
 * 恰是另一段的原文（或其中的詞）時，會把站台寫好的原文再換一次。逐筆找第一個符合的也不夠：同一段落
 * 常有重複的詞，前一筆配錯位置，後面的就會漏掉。字數相同時譯文優先於原文、佔滿整顆文字節點的優先於
 * 夾在別的字中間的。找不到位置的（站台已刪掉或換成新內容）不在結果裡。
 * @template {{ original: string, translated: string }} W
 * @param {W[]} writes  依文件序
 * @param {Node[]} nodes  依文件序
 * @param {{ node: Node, start: number, text: string }[]} taken  已經有主的位置，不再分給別筆
 * @returns {{ write: W, node: Node, start: number, text: string }[]} `text` 是在該處找到的字（譯文或原文）
 */
function alignWrites(writes, nodes, taken) {
	/** @typedef {{ end: number, score: number, spot: any, prev: any }} Chain */
	// 到目前為止的最佳接法，`end`（佔用到的位置）與 `score` 都嚴格遞增。
	/** @type {Chain[]} */
	let chains = [{ end: 0, score: 0, spot: null, prev: null }];
	const perCharacter = writes.length * 3 + 1; // 同分時的加分（每筆最多 3）加總起來也抵不過一個字
	for (const write of writes) {
		/** @type {Chain[]} */
		const extended = [];
		for (const text of new Set([write.translated, write.original])) {
			if (!text) continue;
			let base = 0; // 這顆節點的第一個字在整段文字裡的位置
			let k = 0;
			for (const node of nodes) {
				const value = node.nodeValue || "";
				for (let start = value.indexOf(text); start >= 0; start = value.indexOf(text, start + 1)) {
					if (taken.some((t) => t.node === node && start < t.start + t.text.length && t.start < start + text.length)) continue;
					while (k + 1 < chains.length && chains[k + 1].end <= base + start) k++;
					const bonus = (text === write.translated ? 2 : 0) + (text === value ? 1 : 0);
					const score = chains[k].score + text.length * perCharacter + bonus;
					extended.push({ end: base + start + text.length, score, spot: { write, node, start, text }, prev: chains[k] });
				}
				base += value.length;
			}
		}
		if (!extended.length) continue;
		const merged = chains.concat(extended).sort((x, y) => x.end - y.end || y.score - x.score);
		chains = [];
		for (const chain of merged) {
			if (!chains.length || chain.score > chains[chains.length - 1].score) chains.push(chain);
		}
	}
	const spots = [];
	for (let chain = chains[chains.length - 1]; chain.spot; chain = chain.prev) spots.push(chain.spot);
	return spots;
}

/**
 * 還原一顆有標記、但不在紀錄裡的就地換字元素——站台把譯過的節點 `cloneNode` 出去（輪播、
 * 虛擬列表）就會有這種複本。只認「整段都還是我方譯文、且寫入目標只有純文字」的形狀；碎片軸的複本
 * 混著未被改寫的元素，光憑整段備份分不回各顆文字節點，留著不動（標記也留著，下次採集照舊跳過）。
 * @param {Element} block
 */
function restoreClonedBlock(block) {
	const original = block.getAttribute("data-koine-original");
	const translated = block.getAttribute("data-koine-translated");
	const target = replaceWriteTarget(block);
	if (original === null || !target || target.textContent !== translated) return;
	// 備份存的是整顆 block 的文字，寫入目標可能是內層包裝：扣掉包裝外側的空白才是目標自己的原文。
	const whole = block.textContent || "";
	const lead = whole.indexOf(translated);
	const trail = whole.length - lead - translated.length;
	target.textContent = original.slice(lead, original.length - trail);
	block.removeAttribute("data-koine-translated");
	block.removeAttribute("data-koine-original");
}

/**
 * 把一輪翻譯對頁面的改動全部收回：移除譯文 wrapper、就地換字寫回原文、屬性寫回原值，並清掉標記，
 * 讓下一輪採集看到的頁面與沒翻過一樣。
 *
 * 只覆寫「現在仍是我方譯文」的地方：站台在翻譯之後自己改過的內容是較新的，寫回舊原文會蓋掉它。
 * 就地換字動的是文字節點、不是整顆元素，站台事後在旁邊追加的子節點因此留得住。
 * 紀錄收完後再掃一次標記，處理站台從譯過的節點複製出去的複本。範圍是整份文件，
 * 加上紀錄內每個節點此刻所在的樹（shadow root、或被站台拆下來的那一塊）。
 * @param {RenderLedger} ledger
 */
function restoreTranslations(ledger) {
	/** @type {Set<Node>} */
	const scopes = new Set();
	for (const nodes of [ledger.wrappers, ledger.blocks.keys(), ledger.attributed]) {
		for (const node of nodes) scopes.add(node.ownerDocument).add(node.getRootNode());
	}

	for (const wrapper of ledger.wrappers) {
		wrapper.remove();
		// 站台若正單獨拿著這顆 wrapper（逐一拆下子節點、稍後再掛回），remove 擋不住它回到頁面，
		// 只能讓它掛回來時沒有內容。
		wrapper.textContent = "";
		wrapper.setAttribute("hidden", "");
	}
	for (const [block, writes] of ledger.blocks) restoreBlock(block, writes);
	for (const el of ledger.attributed) restoreAttributes(el);

	for (const scope of scopes) {
		if (typeof /** @type {any} */ (scope).querySelectorAll !== "function") continue;
		for (const el of /** @type {ParentNode} */ (/** @type {unknown} */ (scope)).querySelectorAll(RENDERED_SELECTOR)) {
			if (el.hasAttribute("data-koine-id")) { el.remove(); continue; }
			if (el.hasAttribute("data-koine-translated")) restoreClonedBlock(el);
			restoreAttributes(el);
		}
	}
}

// ============================================================================
// §10 進場排程（P3 tiered dispatch + priorityGate；lazy 進場才觸發取譯）
// ============================================================================

/** §10.1 eager 預算：文件序前 N 個 MAIN pending 段載入即發（chrome 永不 eager）。 */
const EAGER_MAIN_BUDGET = 10;
/** §10.1 tiered IO rootMargin：main 讀前預取、chrome 近了才排。 */
const MAIN_ROOT_MARGIN = "1200px";
const CHROME_ROOT_MARGIN = "400px";
/** §10.2 distanceBucket 桶寬（px）：微滾動不重洗牌。 */
const DISTANCE_BUCKET_PX = 300;
/** §10.2 滾動 re-sort throttle（ms）：≈ dispatch cadence（daemon ~3 段/秒、更快是白工）。 */
const RESORT_THROTTLE_MS = 200;

/**
 * 瀏覽器預設 observer 工廠：包 `IntersectionObserver`。
 * 跑道 A（linkedom）無此 API，故 body 內才 new——測試一律由 opts 注入 stub、不會走到這。
 * @param {IntersectionObserverCallback} cb
 * @param {IntersectionObserverInit} options
 * @returns {IntersectionObserver}
 */
function defaultMakeObserver(cb, options) {
	return new IntersectionObserver(cb, options);
}

/**
 * 瀏覽器預設段距視窗量測：block 距視窗邊緣的 px（0 = 相交）。
 * 只在 priorityGate 的 throttled re-bucket 批次讀呼叫、不進採集/分類路徑（§8 讀寫分離不破）。
 * 跑道 A（linkedom）由 opts.measure 注入 stub。
 *
 * 收的是**觀察目標**（見 resolveObserveTarget），多數情形即 anchor 的 block 自身；沒有可觀察
 * 代理的容器會原樣傳進來，量不到 rect ⇒ 回 0＝當作與視窗相交，與那類段「立即入列」一致。
 * @param {Element|Node} block
 * @returns {number}
 */
function defaultMeasure(block) {
	if (!block || typeof block.getBoundingClientRect !== "function") return 0;
	const rect = block.getBoundingClientRect();
	const vh = typeof innerHeight === "number" ? innerHeight : 0;
	if (rect.bottom < 0) return -rect.bottom;  // 已滾過（視窗上方）
	if (rect.top > vh) return rect.top - vh;    // 未到（視窗下方）
	return 0;                                   // 相交
}

/**
 * §10 排程：對 `pending` segment 做 tiered dispatch + priorityGate（P3）。
 *
 * tiered dispatch（§10.1）——所有觸發餵進同一個 priorityGate：
 * - main eager：文件序前 `eagerBudget`（預設 EAGER_MAIN_BUDGET=10）個 MAIN 段**載入即發**、不等 IO。
 * - main lazy：IO rootMargin 1200px（讀前預取）；chrome lazy：IO rootMargin 400px（近了才排）。
 * - 進場即 unobserve（一次性）；已入列段不重複入列；全段已 eager 的 block 免觀察。
 *
 * priorityGate（§10.2）——FIFO → min-first 優先佇列：
 * - sortKey = (viewportBand, regionRank, distanceBucket@300px, order)，lexicographic、dequeue 最小。
 * - 滾動 re-sort：scroll → throttle ~200ms trailing → rAF → 只 re-bucket 未 dispatch 段。
 * - 併發閘門 maxInFlight（預設 6）不變（§10 D3，on-device 硬約束；真閘門是 daemon ~3 段/秒）。
 *
 * 只做「排程 + 閘門 + 呼鉤子」、不碰 bridge——`onEnter` 由呼叫端注入（C 接 native bridge、
 * 測試塞 fake）。只排 `pending` 段（skipped / drafted / 無 block 跳過）；每個**觀察目標**只
 * observe 一次（多段共用同一目標時進場一併入列）。觀察目標由 `resolveObserveTarget` 給：
 * 元素 anchor 是它自己、`ShadowRoot` anchor 是宿主元素、其餘容器沒有目標 ⇒ 不觀察、直接入列。
 *
 * @param {Segment[]} segments
 * @param {{
 *   onEnter: (seg: Segment) => (void | Promise<void>),
 *   maxInFlight?: number,
 *   makeObserver?: (cb: Function, options: object) => { observe: Function, unobserve: Function, disconnect?: Function },
 *   measure?: (block: Element | Node) => number,
 *   eagerBudget?: number,
 *   rootMargin?: string,        // 覆寫兩層（相容舊單層呼叫）
 *   mainRootMargin?: string,
 *   chromeRootMargin?: string,
 *   threshold?: number,
 * }} opts
 * @returns {{ observer: object|null, observers: object[], resort: () => void, disconnect: () => void }}
 *   disconnect() 停 observer + 清未 dispatch 的排隊段；resort() 手動觸發 re-bucket（測試 / throttle 目標）
 */
function observeSegments(segments, opts) {
	const onEnter = opts.onEnter;
	if (typeof onEnter !== "function") {
		throw new TypeError("observeSegments: opts.onEnter 必須為 function（取譯觸發鉤子、必填）");
	}
	const maxInFlight = opts.maxInFlight ?? 6;
	const makeObserver = opts.makeObserver || defaultMakeObserver;
	const measure = opts.measure || defaultMeasure;
	const eagerBudget = opts.eagerBudget ?? EAGER_MAIN_BUDGET;

	// 觀察目標 → 綁在該目標上的 pending 段（多段共用同一目標時進場一併入列）。
	// 鍵是**觀察目標**而非 anchor.block：容器 anchor 的 block 沒有 `observe()` 收得下的身分，
	// ShadowRoot 用宿主元素代理（見 resolveObserveTarget）；同一顆宿主上的 light DOM 段與 shadow
	// 頂層段因此共用同一次進場觸發——它們在畫面上本來就是同一個位置。
	/** @type {Map<Element, Segment[]>} */
	const targetToSegs = new Map();
	/** 沒有可觀察代理的段（detached 容器）：不進 IO、eager 之後直接入列。
	 * @type {Segment[]} */
	const unobservable = [];
	/** @type {Segment[]} */
	const pendings = [];
	for (const seg of segments) {
		if (seg.state !== SegmentState.PENDING) continue; // 只排待譯段
		const block = seg.anchor && seg.anchor.block;
		if (!block) continue;
		pendings.push(seg);
		const target = resolveObserveTarget(block);
		if (!target) { unobservable.push(seg); continue; }
		let arr = targetToSegs.get(target);
		if (!arr) { arr = []; targetToSegs.set(target, arr); }
		arr.push(seg);
	}

	// ---- priorityGate（§10.2）----------------------------------------------
	/** @type {Segment[]} */
	const queued = [];                 // 已觸發、未 dispatch 的段（min-first）
	const enqueuedSet = new WeakSet(); // 防重複入列（eager 與 IO 觸發可能重疊）
	/** @type {Map<Segment, number[]>} */
	const keys = new Map();            // seg → sortKey tuple（re-bucket 時全量 re-key）
	let dirty = false;                 // 佇列需重排（入列 / re-key 後 lazy sort）
	let inFlight = 0;
	let disconnected = false;

	/** sortKey = (viewportBand, regionRank, distanceBucket, order)（§10.2、dequeue 最小）。 */
	function keyOf(seg) {
		// 量的是觀察目標（容器 anchor 量它的宿主）；無代理者量不到、`defaultMeasure` 回 0＝當作
		// 與視窗相交，與「立即入列」的處置一致。
		const block = seg.anchor && seg.anchor.block;
		const d = Number(measure(resolveObserveTarget(block) || block)) || 0;
		const band = d <= 0 ? 0 : 1;                                  // 0 = 與視窗相交、壓過一切
		const rank = seg.region === Region.CHROME ? 1 : 0;            // offscreen 時 region 壓過 distance
		const bucket = d <= 0 ? 0 : Math.floor(d / DISTANCE_BUCKET_PX);
		return [band, rank, bucket, seg.order || 0];
	}
	function compareSegs(a, b) {
		const ka = keys.get(a);
		const kb = keys.get(b);
		for (let i = 0; i < 4; i++) {
			if (ka[i] !== kb[i]) return ka[i] - kb[i];
		}
		return 0;
	}
	function enqueue(seg) {
		if (enqueuedSet.has(seg)) return;
		enqueuedSet.add(seg);
		keys.set(seg, keyOf(seg));
		queued.push(seg);
		dirty = true;
	}
	function dequeueMin() {
		if (dirty) {
			queued.sort(compareSegs); // 集合小（pending 遞縮）、sorted-array 與 heap 等效（§10.2）
			dirty = false;
		}
		return queued.shift();
	}
	/** re-bucket：只 re-key 未 dispatch 段（量測批次讀、throttled）。 */
	function resort() {
		if (disconnected || queued.length === 0) return;
		for (const seg of queued) keys.set(seg, keyOf(seg));
		dirty = true;
	}
	function pump() {
		while (!disconnected && inFlight < maxInFlight && queued.length > 0) {
			const seg = dequeueMin();
			inFlight++;
			// 包進 promise 鏈：吸收 onEnter 的同步 throw / 回傳 Promise，settle 後補位。
			Promise.resolve().then(() => onEnter(seg)).then(settle, settle);
		}
	}
	function settle() {
		inFlight--;
		pump();
	}

	// ---- 滾動 re-sort throttle（§10.2：scroll → ~200ms trailing → rAF → resort）----
	/** @type {any} */
	let resortTimer = null;
	const raf = typeof requestAnimationFrame === "function"
		? requestAnimationFrame
		: /** @param {() => void} fn */ (fn) => { fn(); return 0; };
	function scheduleResort() {
		if (disconnected || resortTimer != null) return; // throttle：窗內合併、窗尾（trailing）必觸發
		resortTimer = setTimeout(() => {
			resortTimer = null;
			raf(() => resort());
		}, RESORT_THROTTLE_MS);
	}
	const scrollTarget = typeof window !== "undefined" ? window : null;
	const onScroll = scrollTarget ? () => scheduleResort() : null;
	if (scrollTarget && onScroll) scrollTarget.addEventListener("scroll", onScroll, { passive: true });

	// ---- tiered dispatch（§10.1）--------------------------------------------
	// main eager：文件序前 N 個 MAIN pending 段、載入即發（不等 IO callback）。
	if (eagerBudget > 0) {
		const mains = pendings
			.filter((s) => s.region !== Region.CHROME) // region 缺省折進 MAIN（§6.5 非對稱預設）
			.sort((a, b) => (a.order || 0) - (b.order || 0));
		const n = Math.min(eagerBudget, mains.length);
		for (let i = 0; i < n; i++) enqueue(mains[i]);
	}

	// lazy：兩層 IO（main / chrome 各一、rootMargin 不同），全段已 eager 的 block 免觀察。
	const threshold = opts.threshold ?? 0.1;
	const tierMargins = {
		main: opts.rootMargin || opts.mainRootMargin || MAIN_ROOT_MARGIN,
		chrome: opts.rootMargin || opts.chromeRootMargin || CHROME_ROOT_MARGIN,
	};
	/** @type {{ main: Element[], chrome: Element[] }} */
	const tierBlocks = { main: [], chrome: [] };
	for (const [target, segs] of targetToSegs) {
		if (segs.every((s) => enqueuedSet.has(s))) continue; // 全 eager → 免觀察
		tierBlocks[segs[0].region === Region.CHROME ? "chrome" : "main"].push(target);
	}
	// 無代理可觀察的段：eager 預算之後補進佇列。不排＝永遠不翻（detached 容器不會進場），
	// 立即入列＝當作在視窗內；兩者之中只有後者譯得出來。
	for (const seg of unobservable) enqueue(seg);
	const ioCallback = (entries, obs) => {
		if (disconnected) return;
		let added = false;
		for (const entry of entries) {
			if (!entry.isIntersecting) continue;
			obs.unobserve(entry.target); // 進場即 unobserve：一次性、不重複觸發
			const segs = targetToSegs.get(entry.target);
			if (!segs) continue;
			for (const seg of segs) {
				if (enqueuedSet.has(seg)) continue;
				enqueue(seg);
				added = true;
			}
		}
		if (added) pump();
	};
	/** @type {object[]} */
	const observers = [];
	for (const tier of /** @type {const} */ (["main", "chrome"])) {
		if (!tierBlocks[tier].length) continue;
		const obs = makeObserver(ioCallback, { root: null, rootMargin: tierMargins[tier], threshold });
		observers.push(obs);
		for (const block of tierBlocks[tier]) obs.observe(block);
	}

	pump(); // eager 段即刻 dispatch（載入即發）

	return {
		observer: observers[0] || null,
		observers,
		resort, // 手動 re-bucket（測試用；throttle 路徑的目標函式）
		// disconnect：停 observer + 清空尚未 dispatch 的排隊段（已 in-flight 的 onEnter 無法取消）。
		disconnect() {
			disconnected = true;
			queued.length = 0;
			keys.clear();
			if (resortTimer != null) { clearTimeout(resortTimer); resortTimer = null; }
			if (scrollTarget && onScroll) scrollTarget.removeEventListener("scroll", onScroll);
			for (const obs of observers) {
				if (typeof obs.disconnect === "function") obs.disconnect();
			}
		},
	};
}

// ============================================================================
// §9.4 bridge 串接：onEnter 取譯 → 狀態機 pending→drafting→drafted/failed → 插回
// ============================================================================

/**
 * 取樣文字要有多少比例的漢字，才算「這頁是中文」。
 *
 * 0.3 取在「中文頁夾雜英文術語與程式碼」（實測仍遠高於此）與「英文頁掛一條中文語言切換連結」
 * （遠低於此）之間；判準本身比門檻值重要，值本身是可調的。
 */
const PAGE_SAMPLE_HAN_RATIO = 0.3;

/**
 * 整份文件都沒有 `lang` 時的來源語回退值：取樣文字像中文就回目標語本身。
 *
 * 只分得出書寫系統、分不出簡繁，故給的是「假定這頁已經滿足目標語」這個強度——偵測器對信心
 * 足夠的簡體段仍會翻案（那正是它的用處），信心不足時則至少不會拿一段中文去走英文→中文。
 * 少了這條，缺 `lang` 的頁面會落到線上契約的預設來源語（英文），而「沒人標過語言」與
 * 「標了英文」在協定上是同一個狀態、native 端分不出來。
 *
 * 判準取**漢字占比**、不是「有沒有漢字」：這個值會套到全頁每一個沒有標記的段上，而語言切換
 * 連結（`English | 中文`）就足以讓一個純英文站命中——那會讓站上的短英文文案（`Login`／
 * `Menu`）在偵測信心不足時被判成已達標而整批不翻。占比也比絕對字數合理：短頁面的五個漢字
 * 與長頁面的五個漢字不是同一回事。
 *
 * ⚠ 占比判準對**取樣輸入的乾淨程度**很敏感：整份 `textContent` 會把 `<script>`／`<style>`
 * 的原始碼一起算進去，`<body>` 開頭一段追蹤碼就足以把視窗灌滿非漢字、把中文頁稀釋到門檻
 * 以下。故輸入由 `fallbackSourceLang` 自段的原文組出——採集器早已把那些標籤剪掉。
 *
 * 目標語非中文時一律不猜：取樣認得出的只有書寫系統，表達不了「這頁已經是日文」。
 * @param {string} sample 取樣文字（呼叫端組出並截斷）
 * @param {string} targetLang
 * @returns {string|undefined}
 */
function sampledPageLang(sample, targetLang) {
	if (!classifyZhVariant(targetLang)) return undefined;
	if (RE_HAS_KANA.test(sample) || RE_HAS_HANGUL.test(sample)) return undefined;
	let han = 0;
	let visible = 0;
	for (const c of sample) {
		if (RE_WHITESPACE_ONLY.test(c)) continue; // 單一字元下即「這個字元是空白嗎」
		visible++;
		if (RE_HAS_HAN.test(c)) han++;
	}
	if (visible === 0) return undefined;
	return han / visible >= PAGE_SAMPLE_HAN_RATIO ? targetLang : undefined;
}

/**
 * 全頁共用的來源語回退值：只在真有段需要時才算，且只拿**那些段自己的原文**去取樣。
 *
 * 取樣輸入要濾掉兩種雜訊，少一種占比判準就失效：
 *
 * 1. **非文字內容**——故取段的原文、不取 `document.body.textContent`（後者含 `<script>`／
 *    `<style>` 的原始碼，而那些標籤在 `SKIP_SUBTREE_TAGS` 內、根本不產段）。
 * 2. **判掉的段**——URL／路徑／信箱／純數字依定義就是非漢字，對分母是單向貢獻，一排頁首
 *    連結就能把一份中文頁稀釋到門檻以下。`from` 本來也只有 pending 的段讀得到。
 *
 * 附帶好處是標好 `lang` 的頁面連一次字串接合都不必付。
 * @param {Segment[]} segments
 * @param {string} targetLang
 * @returns {string|undefined}
 */
function fallbackSourceLang(segments, targetLang) {
	const unlabelled = segments.filter((seg) => !seg.lang && seg.state === SegmentState.PENDING);
	if (!unlabelled.length) return undefined;
	return sampledPageLang(unlabelled.map((seg) => seg.source).join(" ").slice(0, 500), targetLang);
}

/**
 * 送翻時該帶哪個 `from`。
 *
 * 段自己的有效 lang 優先；**沒有可用的標記**時才用呼叫端給的回退值（`main()` 給的是取樣所得
 * ——由內容導出、不是從祖先繼承來的，故拿它補在這裡不違反 `lang=""` 的「別繼承祖先」語義）。
 *
 * 兩種「沒有可用標記」一視同仁：`null`＝整條祖先鏈都沒標過、`""`＝最近的 `lang` 明講語言未知。
 * 回 `undefined` 會讓線上契約補上預設來源語（英文），而「沒人標過」與「標了英文」在協定上是
 * 同一個狀態、native 端分不出來——一段中文因此可能被拿去走英文→中文。
 *
 * @param {Segment} seg
 * @param {string|undefined} fallback
 * @returns {string|undefined}
 */
function sourceLangOf(seg, fallback) {
	return seg.lang || fallback;
}

/**
 * 單段取譯：送 { id, source, from, to } 過 bridge → 回 { id, text } / { id, error } →
 * 落狀態機並在成功時插回。進場觀察的 onEnter 掛此函式（B 的鉤子由此接真 send）。
 * `send` 由呼叫端注入（瀏覽器走 background sendMessage、測試塞 fake）、回 Promise。
 * M1 不 retry（failed 即終態、記 meta.failReason）。
 *
 * `from` 送的是**這一段**的有效 lang（段上沒有可用標記時才用 `opts.from`，判準見 `sourceLangOf`），
 * 且它只是回退值——來源語以 native 端的內容偵測為準。
 *
 * `isCancelled` 回真＝這一輪翻譯已被關掉：還沒送的不送；已送出的無法收回，但回來的譯文一律丟棄、
 * 不寫進頁面，段退回 pending。
 *
 * @param {Segment} seg
 * @param {(req: { id: string, source: string, from?: string, to?: string }) => Promise<any>} send
 * @param {{ from?: string, to?: string, insertOpts?: object, isCancelled?: () => boolean }} [opts]
 * @returns {Promise<void>}
 */
async function translateSegment(seg, send, opts = {}) {
	const isCancelled = opts.isCancelled || (() => false);
	if (seg.state !== SegmentState.PENDING) return; // 只譯 pending
	if (isCancelled()) return;
	seg.state = SegmentState.DRAFTING;
	let res;
	try {
		res = await send({ id: seg.id, source: seg.source, from: sourceLangOf(seg, opts.from), to: opts.to });
	} catch (e) {
		seg.state = SegmentState.FAILED;
		seg.meta = Object.assign({}, seg.meta, { failReason: String(e) });
		return;
	}
	if (isCancelled()) {
		seg.state = SegmentState.PENDING;
		return;
	}
	if (!res || res.error != null || typeof res.text !== "string") {
		seg.state = SegmentState.FAILED;
		seg.meta = Object.assign({}, seg.meta, {
			failReason: (res && res.error != null) ? String(res.error) : "no-text",
		});
		return;
	}
	// §9.1：res.text === "" = 譯文＝原文、不顯示（有效終態、非失敗）；insertTranslations 自會跳過。
	seg.draft = res.text;
	seg.state = SegmentState.DRAFTED;
	// render 獨立 pass：insert 例外不回溯污染已定案的 drafted（§7.1 讀寫分離、關注點分離）。
	insertTranslations([seg], opts.insertOpts);
}

/**
 * 組 native bridge 訊息（background 轉 sendNativeMessage）。抽成具名純函式供測試斷言線上形狀。
 * @param {{ id: string, source: string, from?: string, to?: string }} req
 * @returns {{ type: string, id: string, source: string, from?: string, to?: string }}
 */
function buildBridgeMessage(req) {
	return { type: "translate", id: req.id, source: req.source, from: req.from, to: req.to };
}

// ============================================================================
// 全域開關：工具列按鈕寫 storage、每個分頁各自跟著翻或還原
// ============================================================================

/** 開關狀態在 `storage.local` 的鍵。寫入端是 background.js，兩邊各寫一份字面、須一致。 */
const ENABLED_STORAGE_KEY = "translationEnabled";

/** 只有明確存成 `false` 才算關：沒存過（剛安裝、資料被清）＝預設開。 */
function isEnabledValue(value) {
	return value !== false;
}

/**
 * 本頁的翻譯開關。開＝整頁重新採集一輪並翻；關＝停止送翻、把頁面還原。
 *
 * 每次開都是全新一輪（段、style 快取、寫入紀錄都不沿用）：關著的期間站台可能已經改過頁面。
 * 前一輪還在路上的譯文由該輪自己的 `cancelled` 擋下，不會混進新的一輪。
 *
 * 併發上限（observeSegments 的 `maxInFlight`）是每一輪各自計：已送出的請求收不回，關了馬上再開時，
 * 新一輪會與前一輪未回的請求並存，譯文因此晚一點到。
 *
 * @param {{
 *   getRoot: () => Element,   // 每次現取：站台換頁時可能整顆換掉 body
 *   send: (req: { id: string, source: string, from?: string, to?: string }) => Promise<any>,
 *   getStyle?: (el: Element) => StyleInfo,
 *   observe?: object,         // 轉交 observeSegments 的排程選項（測試注入 observer／量測）
 * }} opts
 * @returns {{ apply: (enabled: boolean) => void }}
 */
function createTranslationSwitch(opts) {
	/** @type {{ cancelled: boolean, ledger: RenderLedger, observation: { disconnect: () => void }|null }|null} */
	let session = null;
	let walkId = 0;

	function turnOn() {
		/** @type {NonNullable<typeof session>} */
		const current = { cancelled: false, ledger: createRenderLedger(), observation: null };
		session = current;
		const ctx = makeContext({ targetLang: DEFAULT_TARGET_LANG, getStyle: opts.getStyle });
		walkId++;
		const segments = collectSegments(opts.getRoot(), ctx, { walkId });
		if (!segments.length) return;
		// 各段的 `from` 由自己的有效 lang 給（`walkAndLabel` 的下行增量已把 `<html lang>` 含在那條
		// 祖先鏈裡），頁面語言因此是回退值、不是所有段共用的答案。這裡補的是**段上沒有可用標記**
		// 的那些——整份文件都沒標，或最近的 `lang` 明講語言未知。
		const from = fallbackSourceLang(segments, ctx.targetLang);
		current.observation = observeSegments(segments, Object.assign({}, opts.observe, {
			onEnter: (seg) => translateSegment(seg, opts.send, {
				from,
				to: ctx.targetLang,
				insertOpts: { ledger: current.ledger },
				isCancelled: () => current.cancelled,
			}),
		}));
	}

	function turnOff() {
		if (!session) return;
		const ending = session;
		session = null;
		ending.cancelled = true;
		if (ending.observation) ending.observation.disconnect();
		restoreTranslations(ending.ledger);
	}

	return {
		apply(enabled) {
			if (enabled === (session !== null)) return;
			if (enabled) turnOn(); else turnOff();
		},
	};
}

/**
 * 讓 `apply` 跟著儲存的開關狀態走：先讀一次現值，之後聽變更。
 *
 * 讀取是非同步的，等待期間收到的變更一定比讀到的值新，此時丟棄讀取結果。讀取失敗就不翻：
 * 無從得知使用者是不是已經關掉，不能當成預設開。
 *
 * 看不到的分頁收到「關」照樣立刻還原，收到「開」則等切回來才翻：一次打開開關時所有分頁同時送翻，
 * 會把裝置端的翻譯佇列塞滿，正在看的這一頁反而等不到譯文。
 *
 * 從往返快取回來的頁面（`pageshow` 且 `persisted`）在凍結期間可能漏掉變更，要重讀一次。
 *
 * @param {any} storage  `browser.storage`
 * @param {(enabled: boolean) => void} apply
 * @param {any} view  頁面的 window（取 `pageshow` 與 `document` 的可見狀態）
 * @returns {Promise<void>} 首次讀取並套用完成
 */
function followEnabledState(storage, apply, view) {
	let revision = 0;
	let deferred = false;

	async function refresh() {
		const asked = revision;
		let stored;
		try {
			stored = await storage.local.get(ENABLED_STORAGE_KEY);
		} catch (error) {
			console.warn("[雅言] 讀不到開關狀態、本頁不翻:", error);
			return;
		}
		if (asked === revision) apply(isEnabledValue(stored[ENABLED_STORAGE_KEY]));
	}

	storage.onChanged.addListener((changes, areaName) => {
		// 事件沒帶 areaName（undefined）時視同 local：漏掉一次變更，這一頁就會停在舊狀態。
		if (areaName !== undefined && areaName !== "local") return;
		if (!Object.hasOwn(changes, ENABLED_STORAGE_KEY)) return;
		revision++;
		const enabled = isEnabledValue(changes[ENABLED_STORAGE_KEY].newValue);
		deferred = enabled && view.document.hidden;
		if (!deferred) apply(enabled);
	});
	view.document.addEventListener("visibilitychange", () => {
		if (!deferred || view.document.hidden) return;
		deferred = false;
		refresh();
	});
	view.addEventListener("pageshow", (event) => {
		if (event.persisted) refresh();
	});
	return refresh();
}

// ============================================================================
// 瀏覽器自動執行：讀開關 → 採集 → 進場觀察 → 取譯 → 插回（M1 完整管線）
// ============================================================================

function main() {
	console.log("[雅言] content script loaded");
	const translationSwitch = createTranslationSwitch({
		getRoot: () => document.body,
		send: (req) => browser.runtime.sendMessage(buildBridgeMessage(req)),
	});
	followEnabledState(browser.storage, translationSwitch.apply, window);
}

if (typeof document !== "undefined" && typeof browser !== "undefined") {
	main();
}

// ============================================================================
// 測試取用尾巴（browser classic script：module 不存在、globalThis 沙盒安全）
// ============================================================================

const __koineExports = {
	FORCE_BLOCK_TAGS, SKIP_SUBTREE_TAGS, OPAQUE_INLINE_TAGS, ATTRIBUTE_TARGETS, SegmentState,
	Region, EAGER_MAIN_BUDGET, BUTTON_CLASS_MAX_CHARS, DEFAULT_TARGET_LANG,
	isInlineDisplay, isTransparentDisplay, hasText, worthTranslating, isFilenameOnly,
	classifyZhVariant, isAlreadyTargetLang, hasButtonRole, isButtonClassElement,
	isTraditionalChineseTarget, isSimplifiedChinese, ownLangOf, effectiveLangOf, sampledPageLang, fallbackSourceLang,
	attributeApplies, attributeOriginalMark, attributeTranslatedMark,
	GLOBAL_ATTRIBUTE_TARGET,
	makeContext, classifyNode, isShallowBlock, classifyRegion, heuristicRegion,
	isContainerNode, resolveInsertRef, resolveObserveTarget, pureLinkRunLinks, soleNavigationLink,
	isInNavigationLandmark, replaceWriteTarget, isMetadataLine, isTimeMarker, isCountPhrase,
	METADATA_COUNT_UNITS,
	walkAndLabel, collectSegments, extractText, normalizeSource, normalizeSourceWithMap, makeId,
	insertTranslations, observeSegments, translateSegment, buildBridgeMessage,
	createRenderLedger, restoreTranslations, createTranslationSwitch, followEnabledState,
};

if (typeof module !== "undefined" && module.exports) {
	module.exports = __koineExports;
}
if (typeof globalThis !== "undefined") {
	globalThis.__koine__ = __koineExports;
}
