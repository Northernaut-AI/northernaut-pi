// Prints the CHANGELOG section for one version: node scripts/release-notes.mjs 0.3.0
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Body of `## [<version>]` up to the next `## [`. Throws if missing, blank or not dated (`- YYYY-MM-DD`). */
export function releaseNotes(changelog, version) {
	const lines = changelog.split(/\r?\n/);
	const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
	if (start === -1) throw new Error(`no CHANGELOG section for ${version}`);
	if (!/ - \d{4}-\d{2}-\d{2}\s*$/.test(lines[start])) throw new Error(`CHANGELOG section for ${version} is not dated`); // also "- unreleased"
	const end = lines.findIndex((l, i) => i > start && l.startsWith("## ["));
	const body = lines.slice(start + 1, end === -1 ? undefined : end).join("\n").trim();
	if (!body) throw new Error(`empty CHANGELOG section for ${version}`);
	return body;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const version = process.argv[2];
	if (!version) {
		console.error("usage: node scripts/release-notes.mjs <version>");
		process.exit(2);
	}
	try {
		console.log(releaseNotes(readFileSync(fileURLToPath(new URL("../CHANGELOG.md", import.meta.url)), "utf8"), version));
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}
}
