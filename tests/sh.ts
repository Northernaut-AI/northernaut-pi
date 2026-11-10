/** A path as a bash command spells it: `/` for `\` (bash eats a `\`, so the gate refuses one), a name with a space as one quoted word. */
export const sh = (p: string) => {
	const s = p.replace(/\\/g, "/");
	return /\s/.test(s) ? `"${s}"` : s;
};

/**
 * #77: the first of `roots` (a folder the test made, in its native spelling) that `command` holds outside quotes while that spelling has a `\`.
 * Bash drops such a `\`, so the gate refuses the word as one it cannot resolve, whatever it names: a test that expects a refusal then passes for the wrong reason.
 * A quoted word keeps its `\` (Claude Code's `cd "C:\..."`), so quoted native paths are the tests of that spelling and stay allowed.
 */
export function bareNativePath(command: string, roots: string[], platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform !== "win32") return undefined;
	const unquoted = command.replace(/"[^"]*"|'[^']*'/g, "");
	return roots.find((r) => r.includes("\\") && unquoted.includes(r));
}
