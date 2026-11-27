/**
 * 2 段キー — **押し方ごとに別のステップ列を走らせる汎用キー**。
 *
 * ## 何が汎用で、何が汎用でないか
 *
 * **他プラグインのアクションを割り当てることはできない**。
 * Stream Deck 本体だけが全プラグインの WebSocket を握っていて、プラグイン側には
 * 自分のソケットしか無い。だからここでの「汎用」は**自分で実装した語彙のぶんだけ** —
 * ステップは `key` / `cc` / `pc` / `wait`、トリガーは 8 種類（`triggers.ts`）。
 *
 * ## 状態は持たない
 *
 * 何を送ったかは知っていても、**機材がどうなったかは知らない**。それを扱うのは
 * 読む側の仕事で、ここは実行するだけ。だから確度も出さないし、キーの絵も
 * 描かない — 描くのは異常のときだけ（`status.ts`）。
 */

import {
	action,
	SingletonAction,
	streamDeck,
	type KeyDownEvent,
	type KeyUpEvent,
	type WillAppearEvent,
	type WillDisappearEvent,
} from "@elgato/streamdeck";

import { checkTrusted, sendKeystroke } from "../keystroke";
import { midi } from "../midi";
import { Runner, type Sink } from "../run";
import { DEFAULT_TIMINGS, fromLegacy, parseSlots, slotFor, timingsOf, triggersOf, type Slot } from "../slots";
import { summarize, type Step } from "../steps";
import { forgetTrouble, showTrouble, type Trouble } from "../status";
import { down, forget, up, type Trigger } from "../triggers";

type Settings = {
	/** 見出し付きの本文。`[press]` `[long 500]` … で区切る */
	flowText?: string;
	/** 旧い形。**既に置いたキーを壊さないため読み続ける** */
	shortText?: string;
	longText?: string;
	mode?: string;
	longMs?: string;
	intervalMs?: string;
	doubleMs?: string;
	/** MIDI の送り先ポート名。PI の一覧から選ぶ */
	port?: string;
};

const runner = new Runner();

/**
 * **`sendToPropertyInspector` は Action ではなく `streamDeck.ui` にある。**
 * `ev.action` 側で呼ぶと存在しないメソッドで黙って失敗し、PI が「探しています…」の
 * まま止まる（実機で踏んだ穴）。
 */
let sendToUi: (payload: unknown) => Promise<void> = (payload) =>
	streamDeck.ui.sendToPropertyInspector(payload as never);

/** テスト用。 */
export function useUiSender(fn: (payload: unknown) => Promise<void>): void {
	sendToUi = fn;
}

/**
 * PI の `datasource="ports"` に応える。**今 Mac に見えている送り先だけ**を返すので、
 * 「設定した時点では在った」ことは保証できる。
 */
export async function answerPorts(ev: { payload: unknown }): Promise<boolean> {
	const payload = ev.payload as { event?: string } | undefined;
	if (payload?.event !== "ports") return false;
	const ports = await midi.list();
	await sendToUi({ event: "ports", items: ports.map((p) => ({ label: p, value: p })) });
	return true;
}

function num(v: string | undefined, lo: number, hi: number, fallback: number): number {
	const n = Number(v);
	return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback;
}

/**
 * 設定を読む。**見出し付きの本文があればそちら、無ければ旧い 2 欄**。
 *
 * 移行は読むときにやり、書き戻すのは新しい形だけ（PI が本文を書く）。
 * こうしておくと**古い設定のキーは何もしなくても動き続ける**。
 */
export function slotsOf(s: Settings): { slots: Slot[]; errors: string[] } {
	if (s.flowText && s.flowText.trim() !== "") return parseSlots(s.flowText);
	return fromLegacy(s);
}

/** 実際に外へ出す口。**アクションはこれを組み立てるだけ**で、送り方は知らない。 */
const sink: Sink = {
	async key(code, mods) {
		const r = await sendKeystroke({ keyCode: code, modifiers: [...mods] });
		return { ok: r.ok, detail: r.untrusted ? "アクセシビリティ権限が無い" : r.detail };
	},
	midi: (bytes) => midi.send(bytes),
	wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

@action({ UUID: "com.uenokei.press.dual" })
export class Dual extends SingletonAction<Settings> {
	private readonly visible = new Map<string, { target: WillAppearEvent<Settings>["action"]; settings: Settings }>();
	/** キーごとの直近の異常。**直ったら消して絵を戻す** */
	private readonly trouble = new Map<string, Trouble>();

	override async onWillAppear(ev: WillAppearEvent<Settings>): Promise<void> {
		const settings = ev.payload.settings ?? {};
		this.visible.set(ev.action.id, { target: ev.action, settings });
		midi.subscribe(this, () => this.repaintAll());
		if (settings.port) midi.use(settings.port);

		const { slots, errors } = slotsOf(settings);
		if (errors.length > 0) {
			for (const e of errors) streamDeck.logger.warn(`設定: ${e}`);
			this.setTrouble(ev.action.id, { kind: "bad-recipe", count: errors.length });
		} else {
			this.repaint(ev.action.id);
		}

		// **踏む前に権限を見る。** ペダルには画面が無く `showAlert()` も見えないので、
		// 踏んで初めて「何も起きない」と気づくのが一番まずい
		if (slots.some((s) => s.steps.some((x) => x.do === "key"))) {
			const r = await checkTrusted();
			streamDeck.logger.info(`キーストローク権限: ${r.ok ? "あり" : "なし"}`);
			if (r.untrusted) this.setTrouble(ev.action.id, { kind: "untrusted" });
		}
	}

	override onWillDisappear(ev: WillDisappearEvent<Settings>): void {
		const id = ev.action.id;
		this.visible.delete(id);
		// **面が切り替わっただけでも来る。** タイマーを必ず捨てる
		forget(id);
		runner.forget(id);
		this.trouble.delete(id);
		forgetTrouble(id);
		if (this.visible.size === 0) midi.unsubscribe(this);
	}

	override onDidReceiveSettings(ev: { action: { id: string }; payload: { settings: Settings } }): void {
		const entry = this.visible.get(ev.action.id);
		if (!entry) return;
		entry.settings = ev.payload.settings ?? {};
		if (entry.settings.port) midi.use(entry.settings.port);
		const { errors } = slotsOf(entry.settings);
		this.setTrouble(ev.action.id, errors.length > 0 ? { kind: "bad-recipe", count: errors.length } : null);
	}

	/** PI からの問い合わせ。**ポート名を手打ちさせない**ための一覧。 */
	override async onSendToPlugin(ev: { payload: unknown }): Promise<void> {
		await answerPorts(ev);
	}

	override onKeyDown(ev: KeyDownEvent<Settings>): void {
		const settings = this.settingsOf(ev.action.id, ev.payload.settings);
		const { slots } = slotsOf(settings);
		const has = triggersOf(slots);
		const timings = timingsOf(slots, {
			longMs: num(settings.longMs, 100, 5000, DEFAULT_TIMINGS.longMs),
			intervalMs: num(settings.intervalMs, 50, 5000, DEFAULT_TIMINGS.intervalMs),
			doubleMs: num(settings.doubleMs, 100, 2000, DEFAULT_TIMINGS.doubleMs),
		});

		down(ev.action.id, {
			has: (t) => has.has(t),
			timings,
			fire: (t) => void this.fire(ev.action, t),
		});
	}

	override onKeyUp(ev: KeyUpEvent<Settings>): void {
		// **離したあとに走るトリガーもある**（`short` / `long-release` / `release`）ので、
		// 判定は `triggers.ts` に任せて、ここでは印を渡すだけ
		up(ev.action.id);
	}

	/** 1 つのトリガーを走らせる。 */
	private async fire(target: KeyDownEvent<Settings>["action"], trigger: Trigger): Promise<void> {
		const settings = this.settingsOf(target.id);
		const { slots, errors } = slotsOf(settings);

		// **書き損じがあったら 1 ステップも走らせない**（recall と同じ作法）
		if (errors.length > 0) {
			for (const e of errors) streamDeck.logger.warn(`${trigger}: ${e}`);
			this.setTrouble(target.id, { kind: "bad-recipe", count: errors.length });
			await target.showAlert();
			return;
		}

		const slot = slotFor(slots, trigger);
		if (!slot || slot.steps.length === 0) return;

		if (!this.canSendMidi(slot.steps, settings)) {
			this.setTrouble(target.id, { kind: "no-port", port: settings.port ?? "Not set" });
			streamDeck.logger.warn(`${trigger}: MIDI を含むが送り先が無い (${settings.port ?? "未設定"})`);
			await target.showAlert();
			return;
		}

		const result = await runner.run(target.id, trigger, slot.steps, sink);
		if (result === "busy") {
			// **捨てたことを黙らない。** 「押したのに何も起きない」を原因不明にしない
			streamDeck.logger.info(`${trigger}: 前の実行が終わっていないので捨てた`);
			return;
		}

		if (result.ok) {
			streamDeck.logger.info(`${trigger}: ${summarize(slot.steps)} を実行した`);
			this.setTrouble(target.id, null);
			await target.showOk();
		} else {
			const detail = result.detail ?? "";
			streamDeck.logger.warn(`${trigger}: ${result.failedAt! + 1} 番目のステップで止まった — ${detail}`);
			this.setTrouble(
				target.id,
				detail.includes("権限") ? { kind: "untrusted" } : { kind: "send-failed", detail },
			);
			await target.showAlert();
		}
	}

	private settingsOf(id: string, fallback?: Settings): Settings {
		return this.visible.get(id)?.settings ?? fallback ?? {};
	}

	/** MIDI を含むステップがあるのに送り先が無い、を押す前に判定する。 */
	private canSendMidi(steps: readonly Step[], settings: Settings): boolean {
		const needsMidi = steps.some((s) => s.do === "cc" || s.do === "pc");
		if (!needsMidi) return true;
		if (settings.port) midi.use(settings.port);
		return midi.state.canSend;
	}

	private setTrouble(id: string, t: Trouble | null): void {
		if (t === null) this.trouble.delete(id);
		else this.trouble.set(id, t);
		this.repaint(id);
	}

	private repaintAll(): void {
		for (const id of this.visible.keys()) this.repaint(id);
	}

	private repaint(id: string): void {
		const entry = this.visible.get(id);
		if (!entry) return;
		showTrouble(id, entry.target, this.trouble.get(id) ?? null);
	}
}
