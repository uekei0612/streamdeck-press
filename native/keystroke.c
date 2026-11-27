/*
 * キーストロークを 1 打だけ投げる。
 *
 * ## なぜ MIDI のプラグインがキーを叩くのか
 *
 * 短押しは今までどおりのショートカット、長押しで MIDI、のようにしたいキーがある。
 * 純正の Hotkey アクションに長押し分岐は無い (Stream Deck 7.5.1 で確認) ので、
 * キーを占有した以上、**短押しのショートカットもこちらが出す**必要がある。
 *
 * ## 権限
 *
 * `CGEventPost` はアクセシビリティ権限が要る。プラグインのプロセスは Stream Deck が
 * 起こすので、**TCC の責任プロセスは Stream Deck 本体**になる (本体は純正 Hotkey の
 * ために既に許可されている想定)。`AXIsProcessTrusted()` で先に見て、
 * **駄目なら黙って何もしないのではなく終了コードで返す** — キーが「送った」顔を
 * するのが一番たちが悪い。
 *
 * 使い方:
 *   keystroke <keycode> [cmd|opt|ctrl|shift]...
 *   keystroke 36 cmd      # ⌘Return (Rig Manager の「リグを読み込む」)
 *   keystroke --check     # 権限だけ見る。**何も投げない**
 *
 * `--check` があるのは、**押すまで権限が分からないのを避ける**ため。キーが出た時点で
 * 見にいけば、踏んで初めて「何も起きない」に気づく、という一番まずい形を避けられる。
 *
 * 終了コード: 0=投げた / 2=引数が変 / 3=権限が無い
 *
 * ビルドは package.json の `build:keystroke`。
 */

#include <ApplicationServices/ApplicationServices.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "usage: keystroke <keycode> [cmd|opt|ctrl|shift]... | --check\n");
		return 2;
	}

	/* 権限を見るだけ。**投げない** */
	if (strcmp(argv[1], "--check") == 0) {
		int trusted = AXIsProcessTrusted();
		fprintf(stderr, trusted ? "# trusted\n" : "# untrusted\n");
		return trusted ? 0 : 3;
	}

	char *end = NULL;
	long code = strtol(argv[1], &end, 10);
	if (end == argv[1] || *end != '\0' || code < 0 || code > 0x7f) {
		fprintf(stderr, "# bad keycode: %s\n", argv[1]);
		return 2;
	}

	CGEventFlags flags = 0;
	for (int i = 2; i < argc; i++) {
		if (strcmp(argv[i], "cmd") == 0) flags |= kCGEventFlagMaskCommand;
		else if (strcmp(argv[i], "opt") == 0) flags |= kCGEventFlagMaskAlternate;
		else if (strcmp(argv[i], "ctrl") == 0) flags |= kCGEventFlagMaskControl;
		else if (strcmp(argv[i], "shift") == 0) flags |= kCGEventFlagMaskShift;
		else {
			fprintf(stderr, "# bad modifier: %s\n", argv[i]);
			return 2;
		}
	}

	/* **押す前に見る。** 権限が無いまま Post しても失敗が返らない */
	if (!AXIsProcessTrusted()) {
		fprintf(stderr, "# untrusted — システム設定 > プライバシーとセキュリティ > "
		                "アクセシビリティ で Stream Deck を許可する\n");
		return 3;
	}

	/*
	 * **修飾キーは「押す」。フラグを立てるだけでは落ちる。**
	 *
	 * 初版は HID タップに `CGEventSetFlags` した打鍵を 2 本流すだけだったが、
	 * Rig Manager では ⌘ が効かず Return だけが届いた (2026-08-05 実機)。
	 * kCGHIDEventTap は**ハードウェアの実際の修飾キー状態でフラグが上書きされうる**
	 * 層で、誰も ⌘ を押していないので消える。
	 *
	 * 直し方は 2 つとも入れる:
	 *  - タップを **kCGSessionEventTap**、ソースを **CombinedSessionState** に
	 *  - **修飾キー自体の押下/解放イベントを前後に流す** (⌘ = keycode 55)。
	 *    実際の打鍵と同じ並びになるので、Carbon 系の key equivalent にも効く
	 */
	CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateCombinedSessionState);

	/* 修飾キーの仮想キーコード。並び順は押す順 */
	const struct { CGEventFlags mask; CGKeyCode key; } MODS[] = {
		{ kCGEventFlagMaskCommand, 55 },
		{ kCGEventFlagMaskShift, 56 },
		{ kCGEventFlagMaskAlternate, 58 },
		{ kCGEventFlagMaskControl, 59 },
	};
	const int MOD_COUNT = (int)(sizeof(MODS) / sizeof(MODS[0]));
	const useconds_t GAP_US = 6000; /* 詰めすぎると取りこぼす。6ms は実打鍵より速い */

	CGEventFlags held = 0;
	for (int i = 0; i < MOD_COUNT; i++) {
		if ((flags & MODS[i].mask) == 0) continue;
		held |= MODS[i].mask;
		CGEventRef ev = CGEventCreateKeyboardEvent(source, MODS[i].key, true);
		if (ev == NULL) continue;
		CGEventSetFlags(ev, held);
		CGEventPost(kCGSessionEventTap, ev);
		CFRelease(ev);
		usleep(GAP_US);
	}

	CGEventRef down = CGEventCreateKeyboardEvent(source, (CGKeyCode)code, true);
	CGEventRef up = CGEventCreateKeyboardEvent(source, (CGKeyCode)code, false);
	if (down == NULL || up == NULL) {
		fprintf(stderr, "# could not create event\n");
		return 3;
	}
	CGEventSetFlags(down, flags);
	CGEventSetFlags(up, flags);
	CGEventPost(kCGSessionEventTap, down);
	usleep(GAP_US);
	CGEventPost(kCGSessionEventTap, up);
	usleep(GAP_US);
	CFRelease(down);
	CFRelease(up);

	/* **押した修飾キーは必ず離す。** 離し損ねると以降の操作が全部 ⌘ 付きになる */
	for (int i = MOD_COUNT - 1; i >= 0; i--) {
		if ((flags & MODS[i].mask) == 0) continue;
		held &= ~MODS[i].mask;
		CGEventRef ev = CGEventCreateKeyboardEvent(source, MODS[i].key, false);
		if (ev == NULL) continue;
		CGEventSetFlags(ev, held);
		CGEventPost(kCGSessionEventTap, ev);
		CFRelease(ev);
		usleep(GAP_US);
	}

	if (source != NULL) CFRelease(source);

	fprintf(stderr, "# sent keycode=%ld flags=0x%llx\n", code, (unsigned long long)flags);
	return 0;
}
