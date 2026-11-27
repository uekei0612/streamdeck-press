/**
 * `bin/keystroke` の制御。**1 打ごとに起こして終わらせる**（常駐しない）。
 *
 * **権限が無いことを黙って飲み込まない**
 * （終了コード 3 → `untrusted`）のがこのファイルの肝。
 *
 * MIDI と違って状態を持たないし、押した瞬間しか使わないので、`midi-io` のように
 * 繋ぎっぱなしにする意味が無い。起動は数 ms。
 *
 * **届いたかどうかは分からない。** 分かるのは「投げた」「権限が無くて投げられなかった」の
 * 2 つだけで、前面のアプリが受けたかは見えない。MIDI で機材が受けたか分からないのと
 * 同じ形の限界。
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Modifier } from "./steps";
export type { Modifier };

export type Keystroke = {
	/** macOS の仮想キーコード。`36` = Return */
	keyCode: number;
	modifiers: readonly Modifier[];
};

/** よく使う 1 つ。Rig Manager の「リグを読み込む」がこれ。 */
export const CMD_RETURN: Keystroke = { keyCode: 36, modifiers: ["cmd"] };

/** 投げた結果。**`ok` は「投げた」であって「効いた」ではない。** */
export type KeystrokeResult = { ok: boolean; untrusted: boolean; detail: string };

function binPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "keystroke");
}

export function formatKeystroke(k: Keystroke): string {
	const glyph: Record<Modifier, string> = { cmd: "⌘", opt: "⌥", ctrl: "⌃", shift: "⇧" };
	const mods = k.modifiers.map((m) => glyph[m]).join("");
	return `${mods}${k.keyCode === 36 ? "↵" : `#${k.keyCode}`}`;
}

/**
 * **押す前に権限を見る。** 何も投げないので、キーが出た時点で呼んでよい。
 *
 * 踏んで初めて「何も起きない」に気づくのが一番まずい。ペダルには画面が無く
 * `showAlert()` も見えないので、**気づく手がかりがログしか無い**のがなおさら。
 */
export function checkTrusted(): Promise<KeystrokeResult> {
	return run(["--check"]);
}

export function sendKeystroke(k: Keystroke): Promise<KeystrokeResult> {
	return run([String(k.keyCode), ...k.modifiers]);
}

function run(args: string[]): Promise<KeystrokeResult> {
	return new Promise((settle) => {
		let stderr = "";
		let done = false;
		const finish = (r: KeystrokeResult) => {
			if (!done) {
				done = true;
				settle(r);
			}
		};

		const proc = spawn(binPath(), args, {
			stdio: ["ignore", "ignore", "pipe"],
		});
		proc.stderr?.on("data", (b: Buffer) => {
			stderr += b.toString();
		});
		// **起動そのものに失敗したとき** (ビルドしていない・消えた)
		proc.on("error", (err) => finish({ ok: false, untrusted: false, detail: String(err) }));
		proc.on("close", (code) =>
			finish({
				ok: code === 0,
				// 3 = アクセシビリティ権限が無い (`native/keystroke.c`)
				untrusted: code === 3,
				detail: stderr.trim() || `exit ${code}`,
			}),
		);
	});
}
