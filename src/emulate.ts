/**
 * Stream Deck も実機も無しで走らせる検証（`npm run emulate`）。
 *
 * パーサも実行器も純関数（実行器は出口を注入する形）なので、**ここで
 * ほぼ全部確かめられる**。実機が要るのは「本当にキーが飛ぶか」「本当に音が変わるか」だけ。
 *
 * 長い列の例として、キー 1 打のあと CC を 8 本ずつ 2 回送る列を使う
 * （`BE 11 00` … `BE 1D 00`）。**バイト列まで突き合わせる**。
 */

import { formatSteps, parseSteps, summarize, type Step } from "./steps";
import { runSteps, Runner, type Outcome, type Sink } from "./run";
import { down, forget, up, DEFAULT_LONG_MS, DEFAULT_TIMINGS, type Trigger } from "./triggers";
import { formatSlots, fromLegacy, parseSlots, timingsOf, triggersOf } from "./slots";
import { troubleKey } from "./status";

let pass = 0;
const failures: string[] = [];

function ok(name: string, cond: boolean, detail = ""): void {
	if (cond) pass++;
	else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
}

function eq<T>(name: string, actual: T, expected: T): void {
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	ok(name, a === e, `期待 ${e} / 実際 ${a}`);
}

const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 記録するだけの出口。**順番もバイト列も待ち時間もここで見る。** */
function recorder(fail?: { at: number; detail: string }) {
	const log: string[] = [];
	let n = 0;
	const step = (entry: string): Outcome => {
		log.push(entry);
		return fail && n++ === fail.at ? { ok: false, detail: fail.detail } : { ok: true };
	};
	const sink: Sink = {
		key: async (code, mods) => step(`key ${[...mods, code].join("+")}`),
		midi: async (bytes) => step(bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ")),
		wait: async (ms) => {
			log.push(`wait ${ms}`);
		},
	};
	return { sink, log };
}

// ------------------------------------------------------------------ パーサ

eq("key は修飾キーとキー名を読む", parseSteps("key cmd+return").steps, [
	{ do: "key", code: 36, mods: ["cmd"], note: undefined },
]);
eq("修飾キーは複数書ける", parseSteps("key cmd+shift+space").steps, [
	{ do: "key", code: 49, mods: ["cmd", "shift"], note: undefined },
]);
eq("キーは番号でも書ける", parseSteps("key 36").steps, [{ do: "key", code: 36, mods: [], note: undefined }]);
eq("cc は ch / 番号 / 値", parseSteps("cc 15 17 0").steps, [
	{ do: "cc", ch: 15, cc: 17, v: 0, note: undefined },
]);
eq("pc は ch / 番号", parseSteps("pc 15 12").steps, [{ do: "pc", ch: 15, n: 12, note: undefined }]);
eq("wait はミリ秒", parseSteps("wait 450").steps, [{ do: "wait", ms: 450, note: undefined }]);

// **コメントは捨てずに持つ。** ブロック UI が書き戻しても消えないように
eq("# から後ろは note になる", parseSteps("cc 15 17 0   # Kemper Module A").steps, [
	{ do: "cc", ch: 15, cc: 17, v: 0, note: "Kemper Module A" },
]);
eq("コメントだけの行は読み飛ばす", parseSteps("# 見出し\n\nwait 10").steps.length, 1);

// **書き損じは 1 ステップも通さない**（recall と同じ作法）
{
	const cases: [string, string][] = [
		["cc 17 17 0", "ch は 1〜16"],
		["cc 15 128 0", "CC 番号は 0〜127"],
		["cc 15 17 200", "値は 0〜127"],
		["cc 15 17", "引数が足りない"],
		["pc 0 12", "ch は 1〜16"],
		["wait 30000", "待ち時間の上限"],
		["wait -1", "負の待ち時間"],
		["key hyper+return", "知らない修飾キー"],
		["key ほげ", "知らないキー名"],
		["send 1 2 3", "知らない語"],
	];
	for (const [text, why] of cases) {
		const r = parseSteps(text);
		ok(`弾く: ${text} (${why})`, r.errors.length === 1, JSON.stringify(r));
	}
	// **1 行でも駄目なら、正しい行があっても呼び出し側が捨てられるように errors を返す**
	const mixed = parseSteps("cc 15 17 0\ncc 99 17 0\nwait 10");
	ok("誤りが 1 行でも errors に出る", mixed.errors.length === 1 && mixed.steps.length === 2);
	ok("何行目かを言う", mixed.errors[0].startsWith("2 行目"), mixed.errors[0]);
}

// ------------------------------------------------------------ 往復（構造 ⇄ テキスト）

{
	const text = [
		"key cmd+return   # プリセットを読み込む",
		"wait 450",
		"cc 15 17 0   # Kemper Module A",
		"pc 15 12",
	].join("\n");
	const { steps, errors } = parseSteps(text);
	eq("往復するテキストは誤りなし", errors, []);
	// **コメントも整形も保ったまま戻ること。** ここがブロック UI の前提
	eq("テキスト → 構造 → テキスト", formatSteps(steps), text);
	eq("もう一度読んでも同じ", parseSteps(formatSteps(steps)).steps, steps);
	// 名前で書いたキーは名前のまま戻る（番号に化けない）
	ok("キー名は名前のまま戻る", formatSteps(parseSteps("key cmd+up").steps) === "key cmd+up");
}

eq("要約はステップ数を数える", summarize(parseSteps("cc 15 17 0\ncc 15 18 0\nwait 5").steps), "cc×2 wait");
eq("空なら未設定", summarize([]), "未設定");

// ------------------------------------------------------------------ 実行器

/** 長い列の例。キー 1 打 → 待ち → CC 8 本 → 待ち → 同じ 8 本。 */
const RAW_AMP = [
	"key cmd+return",
	"wait 450",
	"cc 15 17 0",
	"cc 15 18 0",
	"cc 15 19 0",
	"cc 15 20 0",
	"cc 15 22 0",
	"cc 15 24 0",
	"cc 15 27 0",
	"cc 15 29 0",
	"wait 700",
	"cc 15 17 0",
	"cc 15 18 0",
	"cc 15 19 0",
	"cc 15 20 0",
	"cc 15 22 0",
	"cc 15 24 0",
	"cc 15 27 0",
	"cc 15 29 0",
].join("\n");

await (async () => {
	const { steps, errors } = parseSteps(RAW_AMP);
	eq("長い列: 書き損じなし", errors, []);

	const { sink, log } = recorder();
	const r = await runSteps(steps, sink);
	ok("長い列: 最後まで走る", r.ok && r.done === steps.length, JSON.stringify(r));

	// **バイト列まで一致すること。** ch15 = 0xBE
	const midi = log.filter((l) => l.startsWith("be "));
	eq("長い列: MIDI は 16 本 (8 本 × 2 回)", midi.length, 16);
	eq("長い列: 1 回目の 8 本", midi.slice(0, 8), [
		"be 11 00", "be 12 00", "be 13 00", "be 14 00",
		"be 16 00", "be 18 00", "be 1b 00", "be 1d 00",
	]);
	eq("長い列: 2 回目も同じ", midi.slice(8), midi.slice(0, 8));
	// **順番が肝。** 先に送ってから読み込むと、読み込んだプリセットの値で上書きされる
	eq("長い列: 先頭は ⌘↵", log[0], "key cmd+36");
	eq("長い列: 待ちを挟む", [log[1], log[10]], ["wait 450", "wait 700"]);
})();

await (async () => {
	// **失敗したら止める。** 半端に流し続けない
	const { sink, log } = recorder({ at: 2, detail: "ポートが無い" });
	const { steps } = parseSteps("cc 15 17 0\ncc 15 18 0\ncc 15 19 0\ncc 15 20 0");
	const r = await runSteps(steps, sink);
	ok("失敗したら止まる", !r.ok && r.failedAt === 2, JSON.stringify(r));
	eq("止まった先は送らない", log.length, 3);
	eq("理由を返す", r.detail, "ポートが無い");
})();

await (async () => {
	// **重ならない。** 上の長い列は 1.15 秒かかる
	const runner = new Runner();
	const { sink } = recorder();
	const { steps } = parseSteps("wait 60\ncc 15 17 0");
	const first = runner.run("k", "long", steps, sink);
	const second = await runner.run("k", "long", steps, sink);
	eq("同じトリガーの再入は捨てる", second, "busy");
	// **別のトリガーは並行して走る。** ここをキー単位で塞ぐとモーメンタリが壊れる
	const other = await runner.run("k", "release", steps, sink);
	ok("別のトリガーは捨てない", other !== "busy" && other.ok, JSON.stringify(other));
	const r = await first;
	ok("1 本目は最後まで走る", r !== "busy" && r.ok);
	const third = await runner.run("k", "long", steps, sink);
	ok("終わればまた走れる", third !== "busy" && third.ok);
})();


// ------------------------------------------------------ トリガー

await (async () => {
	/** 発火したトリガーを順に記録する検出器。 */
	function detector(list: Trigger[], timings = { longMs: 30, intervalMs: 20, doubleMs: 40 }) {
		const fired: Trigger[] = [];
		const cfg = {
			has: (t: Trigger) => list.includes(t),
			timings,
			fire: (t: Trigger) => {
				fired.push(t);
			},
		};
		return { cfg, fired };
	}

	// press / release は即時
	{
		const { cfg, fired } = detector(["press", "release"]);
		down("k1", cfg);
		eq("押した瞬間に press", fired, ["press"]);
		up("k1");
		eq("離した瞬間に release", fired, ["press", "release"]);
	}

	// **モーメンタリが書ける**
	{
		const { cfg, fired } = detector(["press", "release"]);
		down("k2", cfg);
		await nap(80); // 長く押しても press/release だけ
		up("k2");
		eq("長く押しても増えない", fired, ["press", "release"]);
	}

	// short と long は排他
	{
		const { cfg, fired } = detector(["short", "long"]);
		down("k3", cfg);
		await nap(10);
		up("k3");
		eq("閾値前に離せば short だけ", fired, ["short"]);
	}
	{
		const { cfg, fired } = detector(["short", "long"]);
		down("k4", cfg);
		await nap(60);
		eq("踏み続けたら long", fired, ["long"]);
		up("k4");
		eq("long が出たら short は出さない", fired, ["long"]);
	}

	// press と long は両方走る（フットコントローラーと同じ）
	{
		const { cfg, fired } = detector(["press", "long"]);
		down("k5", cfg);
		await nap(60);
		up("k5");
		eq("press と long は同居する", fired, ["press", "long"]);
	}

	// long-release
	{
		const { cfg, fired } = detector(["long-release"]);
		down("k6", cfg);
		await nap(60);
		eq("閾値を跨いだだけでは出ない", fired, []);
		up("k6");
		eq("長押しのまま離したら出る", fired, ["long-release"]);
	}

	// repeat
	{
		const { cfg, fired } = detector(["repeat"]);
		down("k7", cfg);
		await nap(110);
		up("k7");
		const n = fired.filter((t) => t === "repeat").length;
		ok(`repeat がくり返す (${n} 回)`, n >= 2, JSON.stringify(fired));
		const after = fired.length;
		await nap(60);
		eq("離したら止まる", fired.length, after);
	}

	// double
	{
		const { cfg, fired } = detector(["double"]);
		down("k8", cfg);
		up("k8");
		await nap(10);
		down("k8", cfg);
		eq("2 回目で double", fired, ["double"]);
		up("k8");
	}
	{
		// **2 回目でも press は出る。** 出さないと `release` だけ出て
		// モーメンタリが片方通行になる（2026-08-06 の実機で見つけた）
		const { cfg, fired } = detector(["press", "release", "double"]);
		down("k8b", cfg);
		up("k8b");
		await nap(10);
		down("k8b", cfg);
		up("k8b");
		eq("press と release が同じ数だけ出る", fired, ["press", "release", "press", "double", "release"]);
		eq(
			"127 と 0 が釣り合う",
			fired.filter((t) => t === "press").length,
			fired.filter((t) => t === "release").length,
		);
	}
	{
		const { cfg, fired } = detector(["double"]);
		down("k9", cfg);
		up("k9");
		await nap(80); // 猶予より遅い
		down("k9", cfg);
		eq("遅ければ double にしない", fired, []);
		up("k9");
	}

	// **ダブルタップを使うと short が猶予ぶん遅れる**（避けようがない性質）
	{
		const { cfg, fired } = detector(["short", "double"]);
		down("kA", cfg);
		up("kA");
		eq("離した直後はまだ出ない", fired, []);
		await nap(70);
		eq("猶予のあとに short", fired, ["short"]);
	}
	{
		const { cfg, fired } = detector(["short", "double"]);
		down("kB", cfg);
		up("kB");
		await nap(10);
		down("kB", cfg); // 2 回目が来た
		up("kB");
		await nap(70);
		eq("2 回目が来たら short は取り消す", fired, ["double"]);
	}
	{
		// **double を使わないキーは遅れない**
		const { cfg, fired } = detector(["short"]);
		down("kC", cfg);
		up("kC");
		eq("double 未使用なら即時", fired, ["short"]);
	}

	// double-long
	{
		const { cfg, fired } = detector(["double-long"]);
		down("kD", cfg);
		up("kD");
		await nap(10);
		down("kD", cfg);
		await nap(60);
		eq("2 回目を押し続けたら double-long", fired, ["double-long"]);
		up("kD");
	}

	// 盤面から消えたらタイマーごと捨てる（面の切替で毎回起きる）
	{
		const { cfg, fired } = detector(["long"]);
		down("kE", cfg);
		forget("kE");
		await nap(60);
		eq("消えたら発火しない", fired, []);
	}

	// 押下の記録が無ければ何もしない（プラグイン再起動を跨いだなど）
	{
		up("知らないキー");
		ok("記録が無い up で落ちない", true);
	}

	// **タイマーの中の例外でプラグインを落とさない**
	{
		down("kF", {
			has: () => true,
			timings: { longMs: 10, intervalMs: 20, doubleMs: 40 },
			fire: () => {
				throw new Error("boom");
			},
		});
		await nap(40);
		ok("fire が投げても生き延びる", true);
		forget("kF");
	}

	ok(`既定の閾値は足向き (${DEFAULT_LONG_MS}ms)`, DEFAULT_LONG_MS >= 400 && DEFAULT_LONG_MS <= 800);
})();

// ------------------------------------------------- 見出し付きの本文

{
	const text = [
		"[press]",
		"cc 1 20 127   # 踏んでいる間だけ",
		"",
		"[release]",
		"cc 1 20 0",
		"",
		"[long 500]",
		"key cmd+return",
	].join("\n");
	const { slots, errors } = parseSlots(text);
	eq("見出しで区切れる", errors, []);
	eq("3 つのスロットになる", slots.map((s) => s.on), ["press", "release", "long"]);
	eq("見出しの数字は時間になる", slots[2].longMs, 500);
	eq("コメントは残る", slots[0].steps[0].note, "踏んでいる間だけ");
	// **往復すること。** 段階 2 のブロック UI がこの上に乗る
	eq("往復する", parseSlots(formatSlots(slots)).slots, slots);

	eq("repeat は 2 つ取る", parseSlots("[repeat 600 250]\ncc 1 1 1").slots[0], {
		on: "repeat", steps: [{ do: "cc", ch: 1, cc: 1, v: 1, note: undefined }], longMs: 600, intervalMs: 250,
	});

	// 見出しの中身も steps.ts と同じ厳しさで見る。**行番号は本文の行で言う**
	const bad = parseSlots("[press]\ncc 1 20 127\n[long]\ncc 99 1 1");
	ok("見出しの中の書き損じを拾う", bad.errors.length === 1, JSON.stringify(bad.errors));
	ok("行番号は本文のもの", bad.errors[0].startsWith("4 行目"), bad.errors[0]);

	ok("知らないトリガーは弾く", parseSlots("[hover]\ncc 1 1 1").errors.length === 1);
	ok("同じトリガーが 2 回あれば弾く", parseSlots("[press]\ncc 1 1 1\n[press]\ncc 1 2 1").errors.length === 1);

	// 見出しが無い本文は旧い形のまま動く
	eq("見出し無しは fallback のトリガーへ", parseSlots("cc 1 20 1", "long").slots.map((s) => s.on), ["long"]);

	eq("使っているトリガーを数えられる", [...triggersOf(slots)], ["press", "release", "long"]);
	eq("見出しの時間が既定より優先される", timingsOf(slots, DEFAULT_TIMINGS).longMs, 500);
	eq("書いていない時間は既定のまま", timingsOf(slots, DEFAULT_TIMINGS).doubleMs, DEFAULT_TIMINGS.doubleMs);
}

// ------------------------------------------------- 旧設定の移行 (2 欄 → 見出し)

{
	const legacy = { shortText: "key cmd+return", longText: "cc 15 17 0", mode: "threshold" };
	const r = fromLegacy(legacy);
	eq("旧 2 欄はそのまま動く", r.slots.map((s) => s.on), ["short", "long"]);
	eq("mode=release は long-release へ", fromLegacy({ ...legacy, mode: "release" }).slots[1].on, "long-release");
	eq("mode=repeat は repeat へ", fromLegacy({ ...legacy, mode: "repeat" }).slots[1].on, "repeat");
	eq("空の欄は無視", fromLegacy({ longText: "  " }).slots, []);
	// **旧い形で置いた設定がそのまま通ること**
	const rawAmp = fromLegacy({ shortText: "key cmd+return", longText: RAW_AMP.split("\n").slice(0).join("\n"), mode: "threshold" });
	eq("旧い設定は移行しても誤りなし", rawAmp.errors, []);
	eq("旧い長押しは long トリガー", rawAmp.slots[1].on, "long");
}

// -------------------------------------------------------------------- 異常の絵

{
	const cases = [
		troubleKey({ kind: "no-port", port: "IAC Driver Bus 1" }),
		troubleKey({ kind: "send-failed", detail: "書き出せない" }),
		troubleKey({ kind: "untrusted" }),
		troubleKey({ kind: "bad-recipe", count: 2 }),
	];
	ok("4 種とも描ける", cases.every((s) => s.startsWith("<svg") && s.endsWith("</svg>")));
	ok("ポート名を載せる", cases[0].includes("IAC Driver"));
	ok("権限は権限と書く", cases[2].includes("No access"));
	// 実寸は viewBox の半分。**漢字は 18 (=9px) を下回らせない**
	const sizes = cases.flatMap((s) => [...s.matchAll(/font-size="(\d+)"/g)].map((m) => Number(m[1])));
	ok(`文字が小さすぎない (最小 ${Math.min(...sizes)})`, Math.min(...sizes) >= 14);
	// **機材が受けたとは書かない**（ここは経路すら見ていない）
	ok("受けたとは書かない", cases.every((s) => !s.includes("受信") && !s.includes("到達")));
}

// ---------------------------------------------------------------- 結果

console.log(`\n${pass} 件通過, ${failures.length} 件失敗`);
if (failures.length) {
	for (const f of failures) console.error(`  ✗ ${f}`);
	process.exit(1);
}
console.log("パーサ・往復・実行器・長押しは机上で正しい。");
console.log("実機で見るのは「本当にキーが飛ぶか」「本当に音が変わるか」だけ。");

// 型だけ使うものを黙らせない（未使用の import を残さない）
export type { Step };
