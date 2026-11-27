/**
 * ステップの型・パーサ・直列化。**ここは純関数**なので、Stream Deck も実機も無しに
 * `npm run emulate` で全部確かめられる。
 *
 * ## 保存するのは構造。テキストはその編集器
 *
 * いずれブロックを並べる UI にする予定があり、**テキストを正にすると UI が書き戻す
 * たびにコメントと整形が消える**。かといって両方持つとズレる。そこで
 * **`#` のコメントを `note` としてステップ自身に持たせ**、往復を無損失にしてある。
 *
 * ```
 * cc 15 17 0   # Kemper Module A
 * ```
 * ```jsonc
 * { "do": "cc", "ch": 15, "cc": 17, "v": 0, "note": "Kemper Module A" }
 * ```
 *
 * ## 書き損じは 1 ステップも実行しない
 *
 * 半端に流すと、どこまで効いたのかが分からない状態で機材が止まる。
 * **範囲外を黙って丸めない**のも同じ理由で、丸めると別のチャンネルや別のプリセットへ飛ぶ。
 */

/** 修飾キー。`native/keystroke.c` の受け取る語と一致させること。 */
export const MODIFIERS = ["cmd", "opt", "ctrl", "shift"] as const;
export type Modifier = (typeof MODIFIERS)[number];

export type Step =
	/** キーストローク。`code` は macOS の仮想キーコード */
	| { do: "key"; code: number; mods: Modifier[]; note?: string }
	/** Control Change。`ch` は 1 起点 (機材の表記に合わせる) */
	| { do: "cc"; ch: number; cc: number; v: number; note?: string }
	/** Program Change */
	| { do: "pc"; ch: number; n: number; note?: string }
	/** 待つ。**リグの読み込みのように「終わりが分からないもの」を挟むため** */
	| { do: "wait"; ms: number; note?: string };

/**
 * 名前で書けるキー。**数字を覚えずに済む範囲だけ**用意する。
 * ここに無いものは `key 36` のように数値で書ける。
 */
export const KEY_NAMES: Record<string, number> = {
	return: 36,
	enter: 36,
	tab: 48,
	space: 49,
	delete: 51,
	escape: 53,
	esc: 53,
	left: 123,
	right: 124,
	down: 125,
	up: 126,
};

const KEY_CODE_TO_NAME = new Map<number, string>([
	[36, "return"],
	[48, "tab"],
	[49, "space"],
	[51, "delete"],
	[53, "escape"],
	[123, "left"],
	[124, "right"],
	[125, "down"],
	[126, "up"],
]);

export type ParseResult = { steps: Step[]; errors: string[] };

function intIn(token: string, lo: number, hi: number): number | null {
	if (!/^-?\d+$/.test(token)) return null;
	const n = Number(token);
	return n >= lo && n <= hi ? n : null;
}

/**
 * 1 行 = 1 ステップ。`#` から後ろは注記で、**捨てずに `note` として持つ**。
 *
 * @returns `errors` が空でないときは `steps` を使わないこと。
 */
export function parseSteps(text: string): ParseResult {
	const steps: Step[] = [];
	const errors: string[] = [];

	text.split("\n").forEach((raw, i) => {
		const line = i + 1;
		const hash = raw.indexOf("#");
		const note = hash < 0 ? undefined : raw.slice(hash + 1).trim() || undefined;
		const body = (hash < 0 ? raw : raw.slice(0, hash)).trim();
		if (body === "") return; // 空行とコメントだけの行は読み飛ばす

		const [verb, ...args] = body.split(/\s+/);
		const bad = (why: string) => errors.push(`${line} 行目: ${why}  (${body})`);

		switch (verb) {
			case "key": {
				if (args.length !== 1) return bad("`key cmd+return` の形で書く");
				const parts = args[0].split("+");
				const keyToken = parts.pop() as string;
				const mods: Modifier[] = [];
				for (const p of parts) {
					const m = p.toLowerCase();
					if (!(MODIFIERS as readonly string[]).includes(m)) return bad(`修飾キー ${p} は cmd / opt / ctrl / shift のどれか`);
					if (!mods.includes(m as Modifier)) mods.push(m as Modifier);
				}
				const named = KEY_NAMES[keyToken.toLowerCase()];
				const code = named ?? intIn(keyToken, 0, 127);
				if (code === null) return bad(`キー ${keyToken} が分からない (名前か 0〜127 の番号)`);
				steps.push({ do: "key", code, mods, note });
				return;
			}

			case "cc": {
				if (args.length !== 3) return bad("`cc <ch> <番号> <値>` の形で書く");
				const ch = intIn(args[0], 1, 16);
				const cc = intIn(args[1], 0, 127);
				const v = intIn(args[2], 0, 127);
				// **黙って丸めない。** 丸めると別のチャンネル・別のパラメータに飛ぶ
				if (ch === null) return bad("ch は 1〜16");
				if (cc === null) return bad("CC 番号は 0〜127");
				if (v === null) return bad("値は 0〜127");
				steps.push({ do: "cc", ch, cc, v, note });
				return;
			}

			case "pc": {
				if (args.length !== 2) return bad("`pc <ch> <番号>` の形で書く");
				const ch = intIn(args[0], 1, 16);
				const n = intIn(args[1], 0, 127);
				if (ch === null) return bad("ch は 1〜16");
				if (n === null) return bad("プログラム番号は 0〜127");
				steps.push({ do: "pc", ch, n, note });
				return;
			}

			case "wait": {
				if (args.length !== 1) return bad("`wait <ミリ秒>` の形で書く");
				// **上限を置く。** 打ち間違いで 30 秒待つキーができると、押した本人にも
				// 「壊れた」としか見えない
				const ms = intIn(args[0], 0, 10_000);
				if (ms === null) return bad("待ち時間は 0〜10000 ミリ秒");
				steps.push({ do: "wait", ms, note });
				return;
			}

			default:
				bad(`${verb} は知らない語 (使えるのは key / cc / pc / wait)`);
		}
	});

	return { steps, errors };
}

/** ステップ 1 つを行に戻す。`parseSteps` と往復すること。 */
export function formatStep(s: Step): string {
	const body = (() => {
		switch (s.do) {
			case "key": {
				const name = KEY_CODE_TO_NAME.get(s.code) ?? String(s.code);
				return `key ${[...s.mods, name].join("+")}`;
			}
			case "cc":
				return `cc ${s.ch} ${s.cc} ${s.v}`;
			case "pc":
				return `pc ${s.ch} ${s.n}`;
			case "wait":
				return `wait ${s.ms}`;
		}
	})();
	return s.note ? `${body}   # ${s.note}` : body;
}

export function formatSteps(steps: readonly Step[]): string {
	return steps.map(formatStep).join("\n");
}

/** キーに出す 1 行の要約。**画面のあるデバイスで異常を出すときだけ使う。** */
export function summarize(steps: readonly Step[]): string {
	if (steps.length === 0) return "未設定";
	const counts = new Map<Step["do"], number>();
	for (const s of steps) counts.set(s.do, (counts.get(s.do) ?? 0) + 1);
	return [...counts].map(([k, n]) => (n === 1 ? k : `${k}×${n}`)).join(" ");
}

/** MIDI のバイト列にする。**ch は 1 起点で持ち、ここで 0 起点に落とす。** */
export function midiBytes(s: Step): number[] | null {
	if (s.do === "cc") return [0xb0 | (s.ch - 1), s.cc, s.v];
	if (s.do === "pc") return [0xc0 | (s.ch - 1), s.n];
	return null;
}
