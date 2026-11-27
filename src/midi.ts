/**
 * MIDI の送信口。**プラグイン全体で 1 本**（キーごとに開くと CoreMIDI から
 * 同じメッセージが重複して届く）。
 *
 * ## やらないこと
 *
 * **エコー照合はしない。** 「送ったものが戻ってくるか」で経路の生死を見るのは
 * 読む側の仕事で、こちらは実行するだけ。
 *
 * ## 黙って死なせない
 *
 * MIDI のキーは、ポートが消えても押すまで気づけない。だから `# out-missing` を受けたら**送信を試みずに失敗として返す**。
 * 送ったつもりで何も出ていない、が一番たちが悪い。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Outcome } from "./run";

function binPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "midi-io");
}

export type MidiState = {
	/** 送り先が在るか。**無ければ押しても何も出ない** */
	canSend: boolean;
	/** 見に行っているポート名 */
	port: string;
	/** まだポートを開こうとしていない */
	idle: boolean;
};

type Events = {
	onChange?: (state: MidiState) => void;
	onLog?: (line: string) => void;
};

class MidiOut {
	private proc: ChildProcess | null = null;
	private port = "";
	private canSend = false;
	private buf = "";
	private ev: Events = {};
	private readonly subscribers = new Map<object, () => void>();

	/**
	 * ログと通知の宛先を差す。**この層は Stream Deck を知らない**ままにしておく
	 * （`emulate` から素で触れるように）。
	 */
	setEvents(ev: Events): void {
		this.ev = ev;
	}

	get state(): MidiState {
		return { canSend: this.canSend, port: this.port, idle: this.proc === null };
	}

	/**
	 * 使うポートを決める。**変わったときだけ開き直す。**
	 *
	 * キーごとに別のポートを指せるようにはしない — 1 本に集約するのが前提なので、
	 * 最後に設定されたものを全体で使う。複数ポートが要るようになったら、
	 * そのときは `Map<port, proc>` に広げる（今そうしないのは使い道が無いから）。
	 */
	use(port: string): void {
		if (port === "" || port === this.port) return;
		this.port = port;
		this.restart();
	}

	subscribe(owner: object, onChange: () => void): void {
		this.subscribers.set(owner, onChange);
		if (this.port !== "" && this.proc === null) this.restart();
	}

	unsubscribe(owner: object): void {
		this.subscribers.delete(owner);
		// **キーが 1 つも無くなったら常駐を抱えない**
		if (this.subscribers.size === 0) this.stop();
	}

	/** 送る。**書き出せたか**であって、機材が受けたかではない。 */
	async send(bytes: number[]): Promise<Outcome> {
		if (!this.canSend || !this.proc?.stdin) {
			return {
				ok: false,
				detail: this.port === "" ? "MIDI ポートが未設定" : `${this.port} が見つからない`,
			};
		}
		this.proc.stdin.write(`${bytes.join(" ")}\n`);
		return { ok: true };
	}

	/** 今ある送り先の一覧。PI に出す。**常駐とは別に 1 回起こして終わる。** */
	list(): Promise<string[]> {
		return new Promise((settle) => {
			let out = "";
			const proc = spawn(binPath(), ["--list"], { stdio: ["ignore", "pipe", "ignore"] });
			proc.stdout?.on("data", (b: Buffer) => (out += b.toString()));
			proc.on("error", () => settle([]));
			proc.on("close", () =>
				settle(
					out
						.split("\n")
						.map((s) => s.trim())
						.filter(Boolean),
				),
			);
		});
	}

	private restart(): void {
		this.stop();
		if (this.port === "") return;

		const proc = spawn(binPath(), [this.port], { stdio: ["pipe", "pipe", "pipe"] });
		this.proc = proc;

		proc.stdout?.on("data", (b: Buffer) => this.feed(b.toString()));
		proc.stderr?.on("data", (b: Buffer) => this.ev.onLog?.(b.toString().trim()));
		proc.stdin?.on("error", (err) => this.ev.onLog?.(`midi-io stdin: ${String(err)}`));
		proc.on("error", (err) => {
			this.ev.onLog?.(`midi-io を起こせない: ${err.message} (npm run build を実行)`);
			if (this.proc !== proc) return;
			this.proc = null;
			this.setCanSend(false);
		});
		// **死んだのが「今の」プロセスかを必ず見る** — 実際に踏んだ競合。
		// `stop()` → `restart()` と続くと古い exit が新しい代入のあとに届き、
		// 素通しすると生きている参照を落として以後 1 本も送れなくなる
		proc.on("exit", (code) => {
			this.ev.onLog?.(`midi-io 終了: ${code}`);
			if (this.proc !== proc) {
				this.ev.onLog?.("(古いプロセスの exit。今の接続は保つ)");
				return;
			}
			this.proc = null;
			this.setCanSend(false);
		});
	}

	private stop(): void {
		const proc = this.proc;
		this.proc = null;
		proc?.kill();
		this.setCanSend(false);
	}

	/** `#` 行だけ見る。**受信したメッセージは読まない**（送るだけのプラグイン） */
	private feed(text: string): void {
		this.buf += text;
		let i: number;
		while ((i = this.buf.indexOf("\n")) >= 0) {
			const line = this.buf.slice(0, i).trim();
			this.buf = this.buf.slice(i + 1);
			if (!line.startsWith("#")) continue;

			const [, verb] = line.split(" ");
			if (verb === "out-connected") this.setCanSend(true);
			else if (verb === "out-missing" || verb === "disconnected") this.setCanSend(false);
			this.ev.onLog?.(line);
		}
	}

	private setCanSend(v: boolean): void {
		if (this.canSend === v) return;
		this.canSend = v;
		this.ev.onChange?.(this.state);
		for (const fn of this.subscribers.values()) {
			try {
				fn();
			} catch {
				/* 購読者の例外で全体を止めない */
			}
		}
	}
}

export const midi = new MidiOut();
