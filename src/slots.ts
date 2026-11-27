/**
 * トリガーごとのステップ列。**1 枚のテキストを見出しで区切る。**
 *
 * ```
 * [press]
 * cc 1 20 127
 *
 * [release]
 * cc 1 20 0        # 押している間だけ有効にする（モーメンタリ）
 *
 * [long 500]
 * key cmd+return
 * wait 450
 * cc 15 17 0
 * ```
 *
 * ## なぜ見出しなのか
 *
 * トリガーは 8 種類ある。**欄を 8 つ並べると縦に長すぎ**、かといって「使うものだけ足す」
 * UI は、いずれ作るブロック UI と同じ仕事になる。見出しなら**今日から 8 種類すべてが
 * 書けて**、しかもブロック UI ができたときに 1 対 1 で対応する（見出し = ブロックの束）。
 *
 * ## 見出しに時間を書く
 *
 * `[long 500]` `[repeat 500 400]` `[double-long 600]` のように、**そのトリガーが要る時間だけ**
 * 見出しに付ける。キー全体で 1 つの閾値しか持てないと、「長押しは 500ms・ダブルタップ長押しは
 * 800ms」のような書き分けができない。省略したら既定値。
 *
 * ## 見出しが無いテキストも受ける
 *
 * 見出しを入れる前に書いた設定（見出し無しの素のステップ列）をそのまま動かすため。
 * 呼び出し側が「見出しが無いときのトリガー」を渡す。
 */

import { formatSteps, parseSteps, type Step } from "./steps";
import { DEFAULT_TIMINGS, isTrigger, type Timings, type Trigger } from "./triggers";

export type Slot = {
	on: Trigger;
	steps: Step[];
	/** そのトリガーだけの時間。**省略したらキーの既定値** */
	longMs?: number;
	intervalMs?: number;
	doubleMs?: number;
};

export type ParseSlotsResult = { slots: Slot[]; errors: string[] };

const HEADER = /^\[\s*([a-z-]+)((?:\s+\d+)*)\s*\]$/;

/**
 * 見出しで区切って読む。**書き損じが 1 つでもあれば呼び出し側は全体を捨てる**
 * （`steps.ts` と同じ作法）。
 *
 * @param fallback 見出しが無いまま始まったときのトリガー。
 */
export function parseSlots(text: string, fallback: Trigger = "short"): ParseSlotsResult {
	const slots: Slot[] = [];
	const errors: string[] = [];

	// 見出しの位置で切る。行番号を保ったままにして、誤りの行を言えるようにする
	const lines = text.split("\n");
	/** `bodyFrom` は**本文の 1 行目が全体の何行目か**。誤りの行を言うのに要る */
	type Chunk = { on: Trigger; nums: number[]; bodyFrom: number; body: string[] };
	const chunks: Chunk[] = [];

	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		const m = HEADER.exec(trimmed);
		if (m) {
			const name = m[1];
			if (!isTrigger(name)) {
				errors.push(`${i + 1} 行目: ${name} は知らないトリガー  (${trimmed})`);
				continue;
			}
			const nums = m[2].trim() === "" ? [] : m[2].trim().split(/\s+/).map(Number);
			if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 10_000)) {
				errors.push(`${i + 1} 行目: 見出しの時間は 0〜10000 ミリ秒  (${trimmed})`);
				continue;
			}
			chunks.push({ on: name, nums, bodyFrom: i + 2, body: [] });
			continue;
		}
		if (chunks.length === 0) {
			// 見出しの前にある行は fallback のトリガーへ
			if (trimmed === "") continue;
			chunks.push({ on: fallback, nums: [], bodyFrom: i + 1, body: [] });
		}
		chunks[chunks.length - 1].body.push(lines[i]);
	}

	for (const c of chunks) {
		const r = parseSteps(c.body.join("\n"));
		// 行番号はチャンクの先頭ぶんずらして言う。**どこを直せばいいか分からないと直せない**
		for (const e of r.errors) {
			errors.push(e.replace(/^(\d+) 行目/, (_, n: string) => `${Number(n) + c.bodyFrom - 1} 行目`));
		}
		if (r.steps.length === 0) continue; // 空の見出しは無いのと同じ

		const slot: Slot = { on: c.on, steps: r.steps };
		// 見出しの数字の意味はトリガーごとに違う。**`repeat` だけ 2 つ取る**
		if (c.on === "repeat") {
			if (c.nums[0] !== undefined) slot.longMs = c.nums[0];
			if (c.nums[1] !== undefined) slot.intervalMs = c.nums[1];
		} else if (c.on === "double" || c.on === "double-long") {
			if (c.nums[0] !== undefined) slot[c.on === "double" ? "doubleMs" : "longMs"] = c.nums[0];
		} else if (c.nums[0] !== undefined) {
			slot.longMs = c.nums[0];
		}
		slots.push(slot);
	}

	// 同じトリガーが 2 回書かれていたら**黙って後勝ちにしない**
	const seen = new Set<Trigger>();
	for (const s of slots) {
		if (seen.has(s.on)) errors.push(`[${s.on}] が 2 回ある。1 つにまとめること`);
		seen.add(s.on);
	}

	return { slots, errors };
}

/** 見出し付きのテキストに戻す。**`parseSlots` と往復すること。** */
export function formatSlots(slots: readonly Slot[]): string {
	return slots
		.map((s) => {
			const nums =
				s.on === "repeat"
					? [s.longMs, s.intervalMs]
					: s.on === "double"
						? [s.doubleMs]
						: [s.longMs];
			const head = [s.on, ...nums.filter((n): n is number => n !== undefined)].join(" ");
			return `[${head}]\n${formatSteps(s.steps)}`;
		})
		.join("\n\n");
}

/** そのキーで設定されているトリガーの集合。 */
export function triggersOf(slots: readonly Slot[]): Set<Trigger> {
	return new Set(slots.map((s) => s.on));
}

export function slotFor(slots: readonly Slot[], t: Trigger): Slot | undefined {
	return slots.find((s) => s.on === t);
}

/**
 * そのトリガーに効く時間。**見出しの指定 > キーの既定値**。
 *
 * `long` / `long-release` / `repeat` は同じ閾値を共有する（同じ押下から派生するので、
 * 別々にすると「どちらが先に来るか」が設定次第で変わって読めなくなる）。
 */
export function timingsOf(slots: readonly Slot[], base: Timings): Timings {
	const pick = (t: Trigger, k: "longMs" | "intervalMs" | "doubleMs"): number | undefined =>
		slotFor(slots, t)?.[k];

	return {
		longMs: pick("long", "longMs") ?? pick("long-release", "longMs") ?? pick("repeat", "longMs") ?? base.longMs,
		intervalMs: pick("repeat", "intervalMs") ?? base.intervalMs,
		doubleMs: pick("double", "doubleMs") ?? base.doubleMs,
	};
}

/**
 * 旧い形の設定（2 つのテキスト欄 + `mode`）を読む。**既に置いたキーを壊さないため。**
 *
 * `mode` の 3 通りはそれぞれ次のトリガーに対応する:
 * `threshold` → `long` / `release` → `long-release` / `repeat` → `repeat`。
 */
export function fromLegacy(legacy: {
	shortText?: string;
	longText?: string;
	mode?: string;
}): ParseSlotsResult {
	const slots: Slot[] = [];
	const errors: string[] = [];

	const add = (text: string | undefined, on: Trigger) => {
		if (!text || text.trim() === "") return;
		const r = parseSlots(text, on);
		errors.push(...r.errors);
		// 旧形式のテキストに見出しが書かれていることは無いが、書かれていても素直に通す
		slots.push(...r.slots.map((s) => (s.on === on ? s : s)));
	};

	add(legacy.shortText, "short");
	add(legacy.longText, legacy.mode === "release" ? "long-release" : legacy.mode === "repeat" ? "repeat" : "long");

	return { slots, errors };
}

export { DEFAULT_TIMINGS };
