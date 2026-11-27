/**
 * Stream Deck 無しで走らせる 2 本のビルド。
 *
 * - `src/emulate.ts` … 検証 (`npm run emulate`)
 * - `src/preview.ts` … キー画像を実寸で 1 枚に並べる (`npm run preview`)
 *
 * 本体と同じ rollup を通すので、デコレータやモジュール解決の扱いが実機と揃う。
 * 出力は `.emulate/` で、そのまま node で走らせる。
 */

import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

const common = () => [
	typescript(),
	nodeResolve({
		browser: false,
		exportConditions: ["node"],
		preferBuiltins: true,
	}),
	commonjs(),
	{
		name: "emit-module-package-file",
		generateBundle() {
			this.emitFile({
				fileName: "package.json",
				source: `{ "type": "module" }`,
				type: "asset",
			});
		},
	},
];

/** @type {import('rollup').RollupOptions[]} */
export default [
	{
		input: "src/emulate.ts",
		output: { file: ".emulate/emulate.js", format: "es", sourcemap: true },
		plugins: common(),
	},
];
