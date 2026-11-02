import assert from "node:assert/strict";
import { test } from "node:test";
import { piSpawn, spawnPi } from "./e2e/run-pi.ts";

test("run-pi: a .cmd Pi (Windows npm shim) runs through cmd.exe, each argument quoted, a path with spaces kept whole", () => {
	const pi = "C:\\Users\\Furkan Kaya\\AppData\\Roaming\\npm\\pi.CMD";
	const ext = "C:\\Users\\Furkan Kaya\\dev\\northernaut-pi\\extensions\\permission-gate.ts";
	assert.deepEqual(piSpawn(pi, ["-e", ext, "--print"]), {
		cmd: "cmd.exe",
		args: ["/d", "/s", "/c", `""${pi}" "-e" "${ext}" "--print""`],
		verbatim: true,
	});
	assert.deepEqual(piSpawn("/opt/pi/bin/pi", ["-e", "x.ts"]), { cmd: "/opt/pi/bin/pi", args: ["-e", "x.ts"], verbatim: false });
	assert.throws(() => piSpawn(pi, ['a"b']), /unsafe argument for cmd\.exe/);
});

test("run-pi: a Pi that cannot start fails with the reason, not a TypeError on stdout", () => {
	assert.throws(() => spawnPi("/no/such/pi", ["--version"], {}), /could not run Pi \(\/no\/such\/pi\): .*ENOENT/);
});
