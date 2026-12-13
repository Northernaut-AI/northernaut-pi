/**
 * Pure rules for the permission gate, kept separate so they can be unit-tested
 * without Pi. See tests/gate-rules.test.ts. Lives in lib/ so Pi does not load it as an extension.
 */

import { type Dirent, readFileSync, statSync, closeSync, constants, existsSync, fstatSync, globSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/** The command word `rm` (`/bin/rm`, `\rm`, `rm.exe`; not `git rm`, `--rm` or `x.rm`) with `-r` or `-f`, or a long flag that starts `--r` or `--f`, anywhere after it (#112, #114). `git` counts only as a whole word: `X=git rm` is rm. */
const RM_PATTERN = /(?<![\w.-]|(?:^|[\s;&|(])git\s+)rm(\.exe)?\s+(.*\s)?(-[a-z]*[rf]|--[rf])/i;
/** A path character: not a space, comment, redirect, shell character, brace or glob (bash would turn `{--no-cached,a}` or `*` into new words). */
const GIT_RM_PATH = String.raw`[^ \t\n#<>;&|()$\`'"\\{}*?[\]~]`;
const GIT_RM_SAFE = String.raw`-[rfqn]+|--(?:quiet|ignore-unmatch|dry-run|sparse|force|recursive)|(?!-)${GIT_RM_PATH}+`;
/** Before `--cached` a word may not be `--cached` itself, so the search does not try every split of a repeated `--cached` (review: quadratic). */
const GIT_RM_WORD_BEFORE = `(?:${GIT_RM_SAFE})`;
/** The plain words of a `git rm` that only untracks: `--cached`, a known safe option, or a path. */
const GIT_RM_WORD = `(?:--cached|${GIT_RM_SAFE})`;
/**
 * `git rm` (or `git-rm`) with `-r`, `-f` or a long `--r`/`--f` flag, unless the whole part is a plain untracking: `--cached` before any `--`,
 * and every other word a safe option or a plain path. Anything else (`--no-cached`, `--end-of-options`, `--pathspec-from-file`, a `#` or a
 * redirect) keeps it dangerous (#112, ADR 0011).
 */
const GIT_RM_PATTERN = new RegExp(
	String.raw`\bgit(?:[ \t]+|-)rm(?![ \t]+(?:${GIT_RM_WORD_BEFORE}[ \t]+)*--cached(?:[ \t]+${GIT_RM_WORD})*(?:[ \t]+--(?:[ \t]+${GIT_RM_PATH}+)*)?[ \t]*(?:\n|$))[ \t]+(.*[ \t])?(-[a-z]*[rf]|--[rf])`,
	"i",
);

export const DANGEROUS: RegExp[] = [
	RM_PATTERN,
	GIT_RM_PATTERN,
	/\bfind\b.*\s-(delete|exec(dir)?\s)/i,
	/\b(shred|wipefs|mkfs)\b|\bdd\s+if=/i,
	/\bxargs\b.*\brm\b/i,
	/\b(rmdir|del|rd)\s+\/s\b/i,
	/\bRemove-Item\b/i,
	/\b(sudo|doas)\b/i,
	/\b(chmod|chown)\b.*777/i,
	/\bgit\s+push\b.*(--force|\s-f\b|--force-with-lease|--delete|\s:)/i,
	/\bgit\s+push\b.*\b(main|master)\b/i,
	/\bgit\s+reset\s+--hard\b/i,
	/\bgit\s+clean\s+-[a-z]*f/i,
	/\bgit\s+branch\s+-D\b/i,
	/\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i,
	/\bgit\s+(restore|stash\s+(drop|clear)|filter-branch|filter-repo)\b/i,
	/\bsupabase\s+db\s+(reset|push)\b/i,
	/\b(drop|truncate)\s+(table|database|schema)\b/i,
	/\bnpm\s+publish\b|\bbun\s+publish\b/i,
	/\b(vercel|railway|eas)\b.*\b(deploy|submit|up|--prod)\b/i,
];

/** Any shell syntax that can chain, substitute, redirect or hide a second command. */
const SHELL_SYNTAX = /[\r\n;&|<>`$(){}\\]/;
/** Options that turn a read-only command into a writing or executing one. */
const WRITING_OPTIONS = /(^|\s)(--output|--output-file|-o|--exec|-exec|-execdir|-ok|-okdir|-delete|-fprint|-fprint0|-fprintf|-fls|--ext-diff|--textconv)(=|\s|$)/i;
/** `-c` runs a program or sets config (`sh -c`, `git -c`), but these read it as a count or a format: `tail -c 20`, `od -c`, `hexdump -C`. */
const RUNS_C = /(^|\s)-c(=|\s|$)/i;
const C_IS_FORMAT = /^\s*(head|tail|wc|od|hexdump|xxd)\s/;
/** Long options that write or run a program. git takes any unambiguous start of one (`--ext` for `--ext-diff`), so a start counts. */
const RUNS_PROGRAM = ["--output", "--ext-diff", "--textconv", "--exec", "--pre", "--pre-glob", "--hostname-bin"];
const abbreviatesRunsProgram = (command: string) =>
	command.split(/\s+/).some((w) => {
		const name = w.split("=")[0].toLowerCase();
		return name.length > 2 && name.startsWith("--") && RUNS_PROGRAM.some((o) => o.startsWith(name));
	});
/** Command words match in case on every platform, as on Linux and macOS (`HEAD` is libwww-perl's, not `head`); on Windows a case variant is refused, which fails closed. */
const READ_ONLY =
	/^\s*(ls|dir|pwd|cat|type|head|tail|od|hexdump|xxd|sort|jq|echo|printf|which|where|grep|rg|wc|git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files)|node\s+--version|npm\s+(ls|--version)|bun\s+--version|pi\s+(--version|list))(\s|$)/;

/** The command as typed, and as bash reads its words (quotes and `\` removed: `s''udo`, `su""do`, `su\do`), one part per line, so a split name still matches (#101); the same for each script it runs (`bash -c "s''udo ls"`). */
const dangerForms = (command: string, redirects = true) => {
	const texts: string[] = [];
	withNested(shellSegments(command, false), 0, texts);
	return [command, ...[command, ...texts].map((t) => shellSegments(t, redirects).map((w) => w.join(" ")).join("\n;\n"))];
};

/**
 * Rows that read several words: tested only on the words bash passes to the program (one part per line, no redirect target), never on
 * the command as typed, where `.*` crosses `;`, `&&` and `|` (`rm a; ls -r`), quotes hide what bash removes (`git rm -r '--cached' a`),
 * and a redirect target looks like an option (`git rm -rf d > --cached`) (#120, ADR 0012).
 */
const WORD_ROWS = new Set([RM_PATTERN, GIT_RM_PATTERN]);

export function isDangerous(command: string): boolean {
	const forms = dangerForms(command);
	const words = dangerForms(command, false).slice(1);
	// shellSegments ends a part at every `(`, `)` and at a separator inside backticks, and does not read `${…}`, `$'…'` or `{a,b}`, so
	// `-rf` can land in a part of its own (`rm <(true) -rf d`, ``rm `true;` -rf d``): with any of `(`, `)`, backtick, `$`, `{` or `}` the rows
	// read the command as typed too, as before (#120 review).
	const wordForms = /[()`${}]/.test(command) ? [...forms, ...words] : words;
	return DANGEROUS.some((p) => (WORD_ROWS.has(p) ? wordForms : forms).some((f) => p.test(f)));
}

/** `git branch` and `git remote` are read-only only in their listing forms. */
const GIT_BRANCH_LIST = /^\s*git\s+branch(\s+(-a|-r|-v|-vv|--all|--remotes|--list|--show-current|--merged|--no-merged|--contains\s+\S+))*\s*$/;
// `git remote show NAME` asks the remote over the network; `show -n` answers from the local config (#95).
const GIT_REMOTE_LIST = /^\s*git\s+remote(\s+-v)?\s*$|^\s*git\s+remote\s+get-url\s+\S+\s*$|^\s*git\s+remote\s+show\s+-n\s+\S+\s*$/;
/** The only redirections a read-only command may have: `2>&1`, `2>/dev/null` and `>/dev/null`, each a word of its own. */
const HARMLESS_REDIRECT = /(?<=[ \t])(2>&1|2?>[ \t]*\/dev\/null)(?=[ \t\n;&|]|$)/g;
/** `command` with each harmless redirect that stands outside quotes blanked. Text inside single or double quotes is never changed: a file may be named `k 2>&1 x`, and bash opens that name. */
const dropHarmless = (command: string, pattern = HARMLESS_REDIRECT) => {
	let out = command;
	for (const m of blankQuoted(command).matchAll(pattern)) out = out.slice(0, m.index) + " ".repeat(m[0].length) + out.slice(m.index + m[0].length);
	return out;
};

/**
 * Anything but printable ASCII and tab: PowerShell reads U+2018-U+201E as quotes, and bash splits words only on space, tab and newline
 * (`cd .\v` goes into a folder named `.\v`). A command with one is never read-only, for any tool.
 */
const NOT_PLAIN = /[^\x20-\x7e\t]/;
/** PowerShell's `Env:` drive (also as the provider path `Environment::`) and the registry's `Environment` keys, with spaces in the path: `ls env:`, `dir HKCU:\Environment` and `cat env:SECRET` run as read-only commands but list or print the environment (#46). Quotes and backticks dropped first. */
const ENV_DRIVE = /(^|[\s(;|&,=])env:|\benvironment::|\b(hkcu|hklm|hkey_current_user|hkey_local_machine)[:\\/]+(.*[\\/])?environment\b/i;

/**
 * True for a plainly read-only command: one with no shell syntax or writing options. For `bash` only, also parts joined by `&&`, `||`,
 * `;` or `|` that are each such a command or `cd <path>` to the project root itself (`isProjectRoot`; without `cwd` a `cd` is not
 * read-only), with quoted text literal. Outside single quotes, `$`, backticks and `\`, and outside any quotes `(`, `)`, `{`, `}`, `<`,
 * `&`, `|&` and every redirection but `2>&1`, `2>/dev/null` and `>/dev/null` keep a command from being read-only, and so does any newline
 * or character outside printable ASCII and tab (NOT_PLAIN), quoted or not (#42, crew#221). PowerShell reads quotes and operators its own way, so it gets one plain
 * command only, as before. For every tool, a command that names a process's environment file never is (`readsEnvironmentFile`, #43).
 * `crew` (a crew role): a recursive read that reaches a credential file in the project never is (`recursiveCredentialRead`, #48), nor
 * a git diff, show or patch that may print a tracked one (#53). In any session, neither is a command that names a credential file in the
 * home folder (`homeCredentialPaths`) or a `git remote` listing whose URLs may hold a token (`printsRemoteUrl`, #53).
 */
// The resolver follows `platform`: on win32 a name the folder does not list (an 8.3 `ENV~1`) goes to realpathSync.native, which expands it.
export function isReadOnly(command: string, cwd?: string, bash = false, platform: NodeJS.Platform = process.platform, fsr = new RealPaths(Infinity, platform), crew = false): boolean {
	if (NOT_PLAIN.test(command) || readsEnvironmentFile(command) || (!bash && ENV_DRIVE.test(command.replace(/['"`]/g, ""))) || homeCredentialPaths(command, cwd).length) return false;
	// sed is read-only for bash only: PowerShell splits `x,-e,1wfile` into more words than the gate reads (crew#338 review).
	// PowerShell reads a bare `,` as an array and `@` as a splat: `rg x a,--pre=prog` gives rg a second word, `--pre=prog` (#115).
	if (!bash) return !SHELL_SYNTAX.test(command) && !/[,@]/.test(blankQuoted(command)) && !/^\s*sed(\s|$)/i.test(command) && isSingleReadOnly(command) && !globMayExpandToOption(cwd, command, fsr) && !readsLinkedEnviron(cwd, command, fsr, crew);
	const parts = readOnlyParts(dropHarmless(command));
	if (!parts) return false;
	for (const part of parts) {
		const words = shellWords(part);
		if (words[0] !== "cd") {
			if (!isSingleReadOnly(part) || globMayExpandToOption(cwd, part, fsr)) return false;
		} else if (!cwd || words.length !== 2 || !isProjectRoot(cwd, words[1], platform)) return false;
	}
	return !parts.some((part) => readsLinkedEnviron(cwd, part, fsr, crew));
}

/** The words of `part` (quotes dropped) that hold a `*`, `?` or `[` outside quotes: the shell expands those. */
function unquotedGlobWords(part: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote = "";
	let glob = false;
	for (const c of part + " ") {
		if (quote) {
			if (c === quote) quote = "";
			else cur += c;
		} else if (c === "'" || c === '"') quote = c;
		else if (/\s/.test(c)) {
			if (glob) out.push(cur);
			cur = "";
			glob = false;
		} else {
			if (GLOB_CHARS.test(c)) glob = true;
			cur += c;
		}
	}
	return out;
}

/**
 * Whether an unquoted glob in `part` may expand to a word that starts with `-`, which the program then reads as an option (`rg x *` with a file
 * named `--pre=sh`, #95): a folder the glob reads (its directory part, `.` with none; the first folder too when an earlier segment is a glob)
 * holds a name that starts with `-`. A folder that cannot be listed, or too many matches, counts (fails closed). Without `cwd` the process folder is read.
 */
export function globMayExpandToOption(cwd: string | undefined, part: string, fsr: RealPaths): boolean {
	const base = cwd ?? process.cwd();
	// A word whose place gives it a role: jq's first is its program (`jq *` with a file `0|env` prints the environment), xxd's second its
	// output file, git's a revision (`git show *` with a file `HEAD:.npmrc`). Any expansion there counts (#95 review).
	if (/^\s*(jq|xxd|git)(\s|$)/.test(part) && unquotedGlobWords(part).length) return true;
	try {
		for (const w of unquotedGlobWords(part)) {
			const first = w.slice(0, w.lastIndexOf("/", w.search(GLOB_CHARS)) + 1);
			const last = w.slice(0, w.lastIndexOf("/") + 1);
			if (/^~[^/]/.test(w)) return true; // `~user`: a folder the gate cannot know
			const dirs = new Set([first, ...(GLOB_CHARS.test(last) ? globPaths(base, last, fsr) : [last])]);
			for (const d of dirs) {
				const dir = resolve(base, d.startsWith("~") ? join(homedir(), d.slice(1)) : d || ".");
				try {
					if (readdirSync(dir).some((n) => n.startsWith("-"))) return true;
				} catch (e) {
					// Not a folder, or one this user cannot list (Windows' `System Volume Information`, a locked `pagefile.sys`): bash expands
					// nothing there either. Anything else (a link loop) counts.
					if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) return true;
				}
			}
		}
	} catch {
		return true;
	}
	return false;
}

/** Commands that read the files they name (`ls`, `echo` or `git status` do not); xxd's second file is refused (`xxdWrites`). The allow list's readers are here too (ADR 0008 decision 1), so a link among their words is checked as `cat`'s is. */
const READS_FILES = /^(cat|type|head|tail|od|hexdump|xxd|sort|jq|grep|rg|wc|sed|uniq|cut|nl|column|diff|cmp|gofmt)$/;

/**
 * Whether a read-only part's file words lead, through a symlink, to an environment file, or a recursive read starts at `/`, `/proc` or
 * below it (`recursiveEnvironReader`), or for `crew` reaches a credential file (`recursiveCredentialRead`, #48); what cannot be followed counts
 * (fails closed). Without `cwd` only absolute start paths are read.
 */
function readsLinkedEnviron(cwd: string | undefined, part: string, fsr: RealPaths, crew: boolean): boolean {
	const words = shellWords(part);
	// Every part is read-only, so none sets RIPGREP_CONFIG_PATH or defines an `rg` function: `rg --hidden` obeys .gitignore here (#56).
	if (recursiveEnvironReader(cwd, words, fsr) !== undefined || (crew && cwd && recursiveCredentialRead(cwd, words, fsr, undefined, false, true) !== undefined)) return true;
	// A remote URL may hold a token (#53); without `cwd` the config cannot be read (fails closed).
	if (words[0] === "git" && words[1] === "remote" && words.length > 2 && (!cwd || printsRemoteUrl(cwd, part))) return true;
	if (!cwd || !readsFileOperands(words)) return false;
	return (READS_FILES.test(words[0] ?? "") && environFileLink(cwd, words.slice(1), fsr) !== undefined) || readerLinkHits(cwd, words, fsr).length > 0
		|| gitConfigReads(cwd, words, fsr) !== undefined; // `cat .git/config` with a token URL (#53 review C5)
}

/** `git show` and `git diff --no-index` print the files they name, as a reader does (crew#221 review). */
const gitPrintsFiles = (words: string[], name = words[0]) => name === "git" && (words[1] === "show" || (words[1] === "diff" && words.includes("--no-index")));

/**
 * Whether `words` (a simple command) read the files they name: a `READS_FILES` reader, `git show` or `git diff --no-index`. On win32
 * and darwin, whose file systems ignore case by default, `Cat` runs `cat`, so the name is matched without case (and `.exe` dropped) for
 * these checks; it still never counts as read-only (`READ_ONLY` keeps case).
 */
export function readsFileOperands(words: string[], platform: NodeJS.Platform = process.platform): boolean {
	const name = platform === "win32" || platform === "darwin" ? commandName(words[0] ?? "") : (words[0] ?? "");
	return READS_FILES.test(name) || gitPrintsFiles(words, name);
}

/** A credential file by its last path segment: `.env`, `.env.<anything>`, `.envrc` (direnv) or `.npmrc`, in any case; not `process.env` or `foo.env`. */
const isCredentialName = (rel: string) => /^(\.env(\..*)?|\.envrc|\.npmrc)$/i.test((rel.split("/").pop() ?? "").replace(/::?\$data$/i, "").replace(/[. ]+$/, "") || "."); // `::$DATA`: NTFS's default stream

/**
 * A reader's file operands: every word after the command (after `git show` or `git diff`) but, for `grep` and `rg`, the search pattern, which is the first word that is
 * not an option unless `-e`, `--regexp`, `-f` or `--file` gives the pattern (as `recursiveStarts` reads it); `-e`/`--regexp` values are
 * patterns too. A `-f` value is a file and stays an operand.
 */
function fileOperands(words: string[]): string[] {
	const [name = "", ...rest] = words;
	// `git show REV:PATH` names PATH in the tree: the part after the first `:` is an operand too.
	if (gitPrintsFiles(words)) return rest.slice(1).flatMap((w) => (w.includes(":") && !w.startsWith("-") ? [w, w.slice(w.indexOf(":") + 1)] : [w]));
	if (/^jq$/i.test(name)) return jqOperands(rest);
	if (!/^(grep|rg)$/i.test(name)) return rest;
	let patternGiven = rest.some((o) => /^(-[^-]*[ef]|--regexp|--file)/.test(o));
	const out: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const w = rest[i];
		if (/^-[^-]*e$/.test(w) || w === "--regexp") i++;
		else if (/^-[^-]*e./.test(w) || w.startsWith("--regexp=")) continue;
		else if (!patternGiven && !w.startsWith("-")) patternGiven = true;
		else out.push(w);
	}
	return out;
}
/**
 * jq's file words (#86): the files after the filter, a `--rawfile`/`--slurpfile` file, the program file of `-f`/`--from-file` (a short cluster with `f` too) and `-L` folders. The filter (the first
 * plain word, unless `-f` gives the program) and the values of `--arg`, `--argjson` and `--indent` are text, not files.
 */
function jqOperands(args: string[]): string[] {
	const out: string[] = [];
	let program = args.some((w) => w === "--from-file" || /^-[^-]*f/.test(w)); // with -f the first plain word is a file too
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (/^--(arg|argjson)$/.test(w)) i += 2;
		else if (/^--(rawfile|slurpfile)$/.test(w)) out.push(args[i + 2] ?? ""), (i += 2);
		else if (w === "--indent") i++;
		else if (w === "--library-path" || /^-[^-]*L$/.test(w)) out.push(args[++i] ?? "");
		else if (w.startsWith("-") && w !== "-") continue;
		else if (!program) program = true;
		else out.push(w);
	}
	return out;
}

/** Env templates with no secrets, read-only when they are a regular file with one hard link, on a path with no link (`cat .env.example`). */
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults"]);
const isEnvTemplate = (cwd: string, rel: string, noLink: boolean) => {
	if (!noLink || !ENV_TEMPLATES.has(rel.split("/").pop() ?? "")) return false;
	try {
		const st = lstatSync(join(cwd, rel));
		return st.isFile() && st.nlink === 1; // a hard link may be `.env` itself
	} catch {
		return false; // missing or unreadable: still a credential name (fails closed)
	}
};

/**
 * A reader's file operands (`fileOperands` of `words`, the command word first; globs expanded, a plain word without `.` or `/`
 * included) resolved through every link: one whose basename, as given or where it leads, is a credential file, in the project or outside it
 * (`isCredentialName`; a regular-file template such as `.env.example` is not), or that leads through a link outside the project or to a Tier 2 path. A word
 * with no link keeps its rules: `cat package.json` stays read-only, and a person may still read `../x` (crew roles get the outside
 * check). A glob or a resolver over its budget counts (crew#221 review).
 */
export function readerLinkHits(cwd: string, words: string[], fsr = new RealPaths()): string[] {
	const hits = new Set<string>();
	try {
		for (const v of fileOperands(words).flatMap(wordValues)) {
			for (const p of wordPaths(cwd, v, fsr)) {
				// A shell reads the word as written and Pi's tools as `piPath` rewrites it: both are checked (#69).
				for (const rewrite of piPath(p) === p ? [true] : [true, false]) {
					const [given, ...real] = candidatePaths(cwd, p, fsr, rewrite);
					const noLink = real.every((c) => c.rel === given.rel);
					// Outside the project too: a person's `cat ../other/.env` is asked about, as Pi's read tool is (#61).
					const credential = [given, ...real].some((c) => isCredentialName(c.rel));
					if (credential && !isEnvTemplate(cwd, given.rel, noLink)) hits.add(`${v} (a credential file)`);
					else if (given.outside || noLink) continue;
					else if (real.some((c) => c.outside)) hits.add(`${v} (a link that leads outside the project)`);
					else if (isTier2Path(cwd, p, [], fsr)) hits.add(`${v} (a link to a Tier 2 path)`);
				}
			}
		}
	} catch {
		hits.add(`${words.slice(1).join(" ")} (too large to check)`);
	}
	return [...hits];
}

/** Options whose value is a pattern or a glob, never a path (`-e`, `--regexp`; rg's `-g`, `--glob`, `--iglob`; grep's `--include`, `--exclude`, `--exclude-dir`). */
const PATTERN_OPTIONS = new Set(["-e", "--regexp", "-g", "--glob", "--iglob", "--include", "--exclude", "--exclude-dir"]);

/** `egrep`, `fgrep`, `ugrep` and `ug` are read as `grep`, `rgrep` as `grep -r`, `ack-grep` as `ack` (#73 review C7). */
const SEARCH_ALIASES: Record<string, string> = { egrep: "grep", fgrep: "grep", rgrep: "grep", ugrep: "grep", ug: "grep", "ack-grep": "ack" };
const searchName = (word: string) => SEARCH_ALIASES[commandName(word)] ?? commandName(word);
/** The `git grep` options that make it read files git does not track, or ignores (#73 review C2). */
const GIT_GREP_FILES = ["--no-index", "--untracked", "--no-exclude-standard"];

/**
 * A recursive reader's start paths: always for `rg`, `ag` and `ack`; with `-r`, `-R`, `--recursive` or `-d recurse` for `grep` (always for `rgrep`); with
 * `--no-index`, `--untracked` or `--no-exclude-standard` for `git grep`; with `-exec`, `-execdir`, `-ok` or `-okdir` for `find`. The first other word is the pattern unless `-e` or
 * `-f` gives it; no start path is `.`. `follow`: it also follows the links it meets below a start (`grep -R`, `rg -L`, `find -L`...).
 */
function recursiveStarts(words: string[]): { starts: string[]; follow: boolean } | undefined {
	const name = searchName(words[0] ?? "");
	const gi = name === "git" ? subcommand(words, 1, GIT_VALUE_OPTS) : 1; // `git --no-pager grep`, `git -C dir grep` (#88)
	const git = name === "git" && words[gi] === "grep" && GIT_GREP_FILES.some((f) => hasLong("git", words.slice(gi + 1), f));
	const rest = words.slice(git ? gi + 1 : 1);
	// Every word after `--` is an operand (`rg x -- -d/../../proc`, review 3 R3-1).
	const dd = name === "find" ? -1 : rest.indexOf("--");
	const pre = dd < 0 ? rest : rest.slice(0, dd);
	const opts = pre.filter((w) => w.startsWith("-"));
	const short = (re: RegExp) => opts.some((o) => /^-[^-]/.test(o) && re.test(o.slice(1)));
	if (name === "find") {
		if (!rest.some((w) => /^-(exec|execdir|ok|okdir)$/.test(w))) return undefined;
		let k = 0;
		while (k < rest.length && /^-([HLP]|D|O\d*)$/.test(rest[k])) k += rest[k] === "-D" ? 2 : 1;
		const starts: string[] = [];
		for (; k < rest.length && !/^[-(!]/.test(rest[k]); k++) starts.push(rest[k]);
		return { starts: starts.length ? starts : ["."], follow: rest.includes("-L") || rest.includes("-follow") };
	}
	const grep = name === "grep" && (commandName(words[0] ?? "") === "rgrep" || short(/[rR]/) || opts.some((o) => /^-d ?recurse$/.test(o)) || /(^|\s)-d\s+recurse(\s|$)/.test(words.join(" ")) || grepRecurses(rest));
	if (!grep && !git && !["rg", "ag", "ack"].includes(name)) return undefined;
	// The start paths are the operands the option reader leaves (`searchArgs`): the value of `-m 5`, `-A 1`, `-E utf-8`, `-te` or `--sort path` is no
	// start, the pattern is the first operand unless `-e`/`-f` gives it, and an option it does not know adds `.` (#73 review C1). An attached
	// value (`-e.git`) and every word after `--` stay starts.
	const args = searchArgs([name, ...rest], name);
	const operands = args.unknown ? [...args.operands, "."] : args.given ? args.operands : args.operands.slice(1);
	// A pattern file (`-f`, `--file`) stays a start for the environment reader: `rg -f /proc/self/environ x` reads it (#66 item 8).
	const starts = [...operands, ...(name === "ag" || name === "ack" ? [] : args.opts.filter(([n]) => n === "-f" || n === "--file").map(([, v]) => v))];
	const follow = (name === "grep" && (short(/R/) || hasLong("grep", opts, "--dereference-recursive"))) || (name === "rg" && (short(/L/) || hasLong("rg", opts, "--follow")))
		|| (name === "ag" && (short(/f/) || hasLong("ag", opts, "--follow"))) || (name === "ack" && hasLong("ack", opts, "--follow"));
	// `git -C dir grep`: the starts are read from `dir` (each `-C` moves on from the one before).
	const from = name === "git" ? words.slice(1, gi).reduce((dir, w, k, a) => (a[k - 1] === "-C" ? (isAbsolute(w) ? w : join(dir, w)) : dir), "") : "";
	return { starts: (starts.length ? starts : ["."]).map((v) => (from && !isAbsolute(v) ? join(from, v) : v)), follow };
}

/**
 * Whether a recursive reader (`recursiveStarts`) reads below `/proc`: `environ` when a start path, as given or through its links, is `/`
 * (or another root), `/proc` or below it; `unchecked` when a start is a link that cannot be resolved, or a glob or the resolver is over its
 * budget (fails closed); `follows` when it follows the links below its starts, which cannot be checked. Without `cwd` only absolute
 * start paths are read. The gate treats `environ` and `unchecked` as an environment reader and sends `follows` to Jev; a read-only
 * command with any is not read-only (#43).
 */
export function recursiveEnvironReader(cwd: string | undefined, words: string[], fsr = new RealPaths()): "environ" | "unchecked" | "follows" | undefined {
	const found = recursiveStarts(words.slice(commandIndex(words)));
	if (!found) return undefined;
	let result: "unchecked" | "follows" | undefined = found.follow ? "follows" : undefined;
	try {
		for (const v of found.starts) {
			if (!cwd && !isAbsolute(v)) continue;
			for (const p of wordPaths(cwd ?? "/", v, fsr)) {
				const abs = resolve(cwd ?? "/", p);
				const real = physicalTarget(cwd ?? "/", p, fsr); // a `..` after a link goes to the parent of the link's target
				for (const t of [abs, real].map((x) => x.replace(/\\/g, "/"))) if (/^([a-z]:)?\/$|^\/proc(\/|$)/i.test(t)) return "environ";
				if ([...fsr.unresolved].some((l) => real === l || real.startsWith(l + sep))) result = "unchecked";
			}
		}
	} catch {
		return "unchecked"; // too many matches, or over the resolver's budget
	}
	return result;
}

/** A search tool's options (`[name, value]`, in order) and operands, read with `SEARCH_OPTS`; `unknown` after an option not in it. */
function searchArgs(words: string[], tool: string): { operands: string[]; opts: [string, string][]; given: boolean; unknown: boolean; patternValueAt: number[] } {
	const o = SEARCH_OPTS[tool];
	const r = { operands: [] as string[], opts: [] as [string, string][], given: false, unknown: false, patternValueAt: [] as number[] };
	for (let i = 1; i < words.length; i++) {
		const w = words[i];
		if (w === "--") {
			r.operands.push(...words.slice(i + 1));
			break;
		}
		if (w === "-" || !w.startsWith("-")) r.operands.push(w);
		else if (w.startsWith("--")) {
			const name = w.split("=")[0];
			// A program option (`--pre`) takes a value too: unknown, so the starts stay a superset.
			if (o.long.includes(name)) {
				// `patternValueAt`: where a pattern option's value is its own word (`--regexp X`), not attached (`--regexp=X`).
				if (!w.includes("=") && PATTERN_OPTIONS.has(name) && i + 1 < words.length) r.patternValueAt.push(i + 1);
				r.opts.push([name, w.includes("=") ? w.slice(name.length + 1) : (words[++i] ?? "")]);
			}
			else (r.unknown ||= !o.bools.includes(name)), r.opts.push([name, ""]);
			r.given ||= name === "--regexp" || name === "--file";
		} else {
			for (let k = 1; k < w.length; k++) {
				if (o.flags.includes(w[k])) r.opts.push([`-${w[k]}`, ""]);
				else if (!o.values.includes(w[k])) (r.unknown = true), (k = w.length);
				else {
					if (k + 1 >= w.length && PATTERN_OPTIONS.has(`-${w[k]}`) && i + 1 < words.length) r.patternValueAt.push(i + 1);
					r.opts.push([`-${w[k]}`, k + 1 < w.length ? w.slice(k + 1) : (words[++i] ?? "")]);
					r.given ||= w[k] === "e" || w[k] === "f" || (w[k] === "g" && (tool === "ag" || tool === "ack"));
					k = w.length;
				}
			}
		}
	}
	return r;
}

/** A shell glob as fnmatch reads it, in case, for grep's `--include`, `--exclude` and `--exclude-dir` (`\` is literal: fewer excludes, fails closed). */
const fnmatch = (glob: string, name: string) => new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".").replace(/\[!/g, "[^")}$`).test(name);
/**
 * Folders the #48 search never enters below a start: dependencies and git's own folder, large and never where a person keeps a credential.
 * Every other folder is searched, build output too (`dist/.env`, `build/.env.production`). A start that names one is still searched.
 */
const WALK_SKIP = new Set(["node_modules", ".git"]);
/** Entries the #48 fallback walk (no git) may list, all starts together: its own budget, not the gate's 500-call one. Over it, `unchecked`. */
export const WALK_ENTRIES = 50_000;

/**
 * The files git lists below folder `top`, paths from `top`: not ignored (tracked, and untracked not ignored), and with `ignored` also the
 * ignored ones, an ignored folder as `dir/` (walked by the caller). `node_modules` is left out. A submodule (a gitlink, mode 160000) is
 * listed the same way from its own work tree, to 4 levels, else given as `dir/` to walk, and its own `.git` is listed (#55). The repository is the first folder up from `top`
 * with a `.git`; git gets it as `--git-dir` and `--work-tree`, with `GIT_DIR` and `GIT_WORK_TREE` removed, so a worker's `core.worktree`
 * cannot point the listing elsewhere, and `rev-parse --show-toplevel` must give that folder back. Undefined outside a git repository, on a
 * mismatch, or when git fails or runs over 5 s. git runs with `core.fsmonitor=false` and no hooks: `.git/config` runs no program here.
 */
function gitFiles(top: string, ignored: boolean, depth = 0, tracked = false): string[] | undefined {
	const root = gitRoot(top);
	if (!root) return undefined;
	const list = (args: string[]) => gitIn(root, top, ["ls-files", "-z", ...args, "--", ".", ":(exclude,glob)**/node_modules/**"]).split("\0").filter(Boolean);
	try {
		if (canonicalPath(gitIn(root, top, ["rev-parse", "--show-toplevel"]).trim()) !== canonicalPath(root)) return undefined;
		const out: string[] = [];
		for (const entry of list(["--cached", "--stage"])) {
			const [meta, path = ""] = entry.split("\t");
			if (!meta.startsWith("160000 ")) out.push(path);
			else out.push(`${path}/.git`, ...(depth < 4 ? gitFiles(join(top, path), ignored, depth + 1, tracked)?.map((x) => `${path}/${x}`) ?? [`${path}/`] : [`${path}/`]));
		}
		if (tracked) return out;
		return [...out, ...list(["--others", "--exclude-standard"]), ...(ignored ? list(["--others", "--ignored", "--exclude-standard", "--directory"]) : [])];
	} catch {
		return undefined;
	}
}

/**
 * `p` as the OS names it (`realpathSync.native`): links resolved, on Windows the long name for an 8.3 one (`FURKAN~1`), the real case and
 * backslashes, so a path git reports (`C:/Users/Furkan Kaya/x`) and one from the session folder compare equal. A path that does not
 * exist: its parent's real path and its name.
 */
function canonicalPath(p: string): string {
	try {
		return realpathSync.native(resolve(p));
	} catch {
		return dirname(resolve(p)) === resolve(p) ? resolve(p) : join(canonicalPath(dirname(resolve(p))), basename(p));
	}
}
/**
 * The name a refusal reports for `abs`: relative to `cwd`, both through `canonicalPath` (the parent only, so a link named `.env` keeps its
 * own name), so a temp folder reached by a link or an 8.3 name gives `.env`, not `../../x/.env` (#62). The decision never reads it.
 */
function reportedName(cwd: string, abs: string, fsr: RealPaths): string {
	return relative(fsr.canonical(cwd), join(fsr.canonical(dirname(abs)), basename(abs))).replace(/\\/g, "/");
}
/** The largest gitfile, ignore file, git or risk-map file the gate reads (#66 item 4): a real one is a few KB. */
export const MAX_GATE_FILE = 1 << 20;
/**
 * `path` as text, for a file the worker can write: it opens without blocking (a FIFO opens at once instead of waiting for a writer), reads only a
 * regular file of at most `MAX_GATE_FILE` bytes, and throws for anything else, so a FIFO, a device or a huge file cannot hang or slow the gate (#66
 * item 4). Every caller counts a throw as unreadable (fails closed).
 */
function readRegularFile(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
		const buf = Buffer.alloc(MAX_GATE_FILE + 1);
		let n = 0;
		for (let r = 1; r > 0 && n <= MAX_GATE_FILE; n += r) r = readSync(fd, buf, n, MAX_GATE_FILE + 1 - n, null);
		if (n > MAX_GATE_FILE) throw new Error(`${path} is over ${MAX_GATE_FILE} bytes`);
		return buf.toString("utf8", 0, n);
	} finally {
		closeSync(fd);
	}
}
const lstatSafe = (p: string) => {
	try {
		return lstatSync(p);
	} catch {
		return undefined;
	}
};
/** The first folder up from `dir` with a `.git` that git would take: a folder with `HEAD`, or a `.git` file (a worktree, a submodule). */
function gitRoot(dir: string): string | undefined {
	for (let root = dir; ; root = dirname(root)) {
		if (existsSync(join(root, ".git", "HEAD")) || lstatSafe(join(root, ".git"))?.isFile()) return root; // git skips a `.git` that is no repository
		if (dirname(root) === root) return undefined;
	}
}

/** git on repository `root`, `.git` and work tree given explicitly (GIT_DIR and GIT_WORK_TREE removed), with no fsmonitor, no hooks and a 5 s timeout. */
function gitIn(root: string, cwd: string, args: string[], timeout = 5000, input?: string): string {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
	delete env.GIT_DIR;
	delete env.GIT_WORK_TREE;
	return execFileSync("git", [`--git-dir=${join(root, ".git")}`, `--work-tree=${root}`, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
		cwd, timeout, maxBuffer: 1 << 28, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"], env, input,
	}).toString("utf8");
}
/**
 * Whether rg (Pi's grep tool, `--hidden`) surely skips git-ignored file `abs` in repository `root` (#53 re-review 2, I1). rg's rules are
 * not git's: it also reads `.ignore` and `.rgignore`, and neither the repository's `core.excludesFile` nor an `[include]` in the global
 * config. So it counts as skipped only when no folder from `root` down to the file holds a `.ignore` or `.rgignore` or a `.gitignore` with
 * a `!` line or (below `root`) a `.git` (a submodule or nested repository: its own config decides), `.git` is a folder, no config scope
 * git reads but the global one sets `core.excludesFile`, the global one as rg reads it (`rgExcludesFile`), and none has an
 * `[include]`/`[includeIf]` (the system config too); with `core.ignorecase`, git must also ignore it with case (#60). A file that cannot
 * be read, or a git that fails, counts as read (fails closed).
 */
function rgSkipsIgnored(root: string, abs: string, fsr: RealPaths): boolean {
	for (let dir = dirname(abs); ; dir = dirname(dir)) {
		const names = fsr.names(dir);
		if (!names || names.includes(".ignore") || names.includes(".rgignore") || (dir !== root && names.includes(".git"))) return false;
		try {
			if (names.includes(".gitignore") && /^\s*!/m.test(readRegularFile(join(dir, ".gitignore")))) return false;
		} catch {
			return false;
		}
		if (dir === root || dirname(dir) === dir) break;
	}
	// rg reads `.ignore` and `.rgignore` in every folder above the repository too, up to the file-system root (review I5).
	for (let dir = dirname(root); dir !== root; dir = dirname(dir)) {
		const names = fsr.names(dir);
		if (!names || names.includes(".ignore") || names.includes(".rgignore")) return false;
		if (dirname(dir) === dir) break;
	}
	if (!lstatSafe(join(root, ".git"))?.isDirectory() || process.env.GIT_CONFIG_GLOBAL) return false; // rg reads ~/.gitconfig, not that file
	// One call over every scope git reads (system, global, local, worktree, command; GIT_CONFIG_NOSYSTEM and GIT_CONFIG_SYSTEM as git
	// takes them): rg reads only the global `core.excludesFile`, and no include.
	let lines: string[];
	try {
		lines = gitIn(root, root, ["config", "--show-scope", "--get-regexp", "^(core\\.excludesfile|core\\.ignorecase|include(if)?\\..*)$"]).split("\n").filter(Boolean);
	} catch (e) {
		if ((e as { status?: number }).status !== 1) return false;
		lines = []; // 1: none set
	}
	const ignoreCase = lines.filter((l) => /^\w+\tcore\.ignorecase( |$)/.test(l));
	const set = lines.filter((l) => !ignoreCase.includes(l));
	if (!(set.length === 0 ? rgExcludesFile() === "" : set.length === 1 && /^global\tcore\.excludesfile /.test(set[0]) && rgExcludesFile() === set[0].slice(set[0].indexOf(" ") + 1))) return false;
	// With `core.ignorecase` (Windows' and macOS's default) git ignores `.ENV` lines without case, rg with case (#60): trust the skip only
	// when git also ignores the file with case. Any value but a plain false counts as true (fails closed).
	if (!ignoreCase.some((l) => !/ (false|no|off|0)$/i.test(l))) return true;
	return ignoredWithCase(root, abs, fsr);
}

/**
 * Whether git ignores `abs` in repository `root` with case (`core.ignorecase=false`, #60). The paths the caller expects to ask about
 * (`RealPaths.caseWanted`) go to git in one `check-ignore --stdin` call with this one, so a repository with many ignored folders costs one call,
 * not one each (#66 item 3); a path asked later (found while walking an ignored folder) costs one more call. False when git fails or the budget is spent.
 */
function ignoredWithCase(root: string, abs: string, fsr: RealPaths): boolean {
	const rel = (a: string) => relative(fsr.canonical(root), fsr.canonical(a)).replace(/\\/g, "/");
	const verdicts = fsr.caseVerdicts;
	if (!verdicts.has(`${root}\0${rel(abs)}`)) {
		const asked = [...new Set([...(fsr.caseWanted.get(root) ?? []), abs].map(rel))].filter((r) => !verdicts.has(`${root}\0${r}`));
		fsr.caseWanted.delete(root);
		let ignored: Set<string> | undefined;
		try {
			fsr.count();
			ignored = new Set(gitIn(root, root, ["-c", "core.ignorecase=false", "check-ignore", "--stdin", "-z", "--no-index"], 5000, `${asked.join("\0")}\0`).split("\0"));
		} catch (e) {
			ignored = (e as { status?: number }).status === 1 ? new Set() : undefined; // 1: none of them is ignored; else git failed
		}
		for (const r of asked) verdicts.set(`${root}\0${r}`, ignored?.has(r) ?? false);
	}
	return verdicts.get(`${root}\0${rel(abs)}`) === true;
}
/**
 * The global `core.excludesFile` as rg reads it (#53 re-review 4, I2): the `ignore` crate takes the first `excludesfile` line, in any
 * section, of ~/.gitconfig, else of the XDG config, with a line regex. "" for no such line; undefined (rg may read another file than git)
 * for two lines, an empty value or one with a space, `"`, `;` or `#`, or a config that cannot be read.
 */
function rgExcludesFile(): string | undefined {
	const files = [join(homedir(), ".gitconfig"), join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "config")];
	try {
		const lines = files.flatMap((f) => (existsSync(f) ? (readRegularFile(f).match(/^\s*excludesfile\s*=.*$/gim) ?? []) : []));
		const v = lines[0]?.replace(/^\s*excludesfile\s*=/i, "").trim() ?? "";
		return lines.length > 1 || (lines.length === 1 && !/^[^\s";#]+$/.test(v)) ? undefined : v;
	} catch {
		return undefined;
	}
}

/** Ignore files whose `!` lines (`!.env`, `!*.env*`) make plain rg or ag read a dotfile it would skip: a whitelist beats the hidden-file rule. */
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".rgignore"]);

/** The `!` lines of ignore file `text` as names: the last segment (`*` when a class holds a `/`), escapes removed, and whether the line is for folders only (a trailing `/`). An unreadable file (undefined) counts as `!*`. */
function negations(text: string | undefined): { name: string; dirOnly: boolean }[] {
	return (text ?? "!*").split(/\r?\n/).filter((l) => l.startsWith("!")).map((l) => {
		const body = l.slice(1).trim();
		// A `/` inside a class (`[,-/]`) is no separator: the line may match any name (`*`), #84 A.
		return { name: /\[[^\]]*\/[^\]]*\]/.test(body) ? "*" : (body.replace(/\/+$/, "").split("/").pop() ?? "").replace(/\\(.)/g, "$1"), dirOnly: body.endsWith("/") };
	});
}
/** The only wildcard line that is no credential re-include (#84 A): `*.<ext>` with a code, document or image extension; `yml`, `yaml`, `json`, `toml`, `sh` and `txt` are not on it (`.env.yaml` is a credential file). */
const PLAIN_EXTENSION = /^\*\.(ts|tsx|js|jsx|mjs|cjs|md|css|scss|html|py|go|rs|java|c|h|cpp|lock|svg|png|jpg|gif|pdf|log|map)$/i;
/**
 * Whether glob `name` (escapes removed, braces expanded) may let a credential file in: it starts with `.env` or `.npmrc` (not a template such as
 * `.env.example`), or it has any glob character (`*`, `?`, `[`) and is no `PLAIN_EXTENSION` line. No name is tried one by one: what a wildcard may match is
 * not worked out (#84 A). Too many braces: it may (fails closed).
 */
function couldBeCredential(name: string): boolean {
	return (expandBraces(name) ?? ["*"]).some((a) => (/^\.(env|npmrc)/i.test(a) && !ENV_TEMPLATES.has(a.toLowerCase())) || (/[*?[]/.test(a) && !PLAIN_EXTENSION.test(a)));
}
/** Whether ignore file `text` has a `!` line that can let a credential file in (`couldBeCredential`); a folders-only line (`!dir/`) lets in no file; an unreadable file counts. */
const letsInCredential = (text: string | undefined) => negations(text).some((n) => !n.dirOnly && couldBeCredential(n.name));

/**
 * Whether git may hide, in repository `root`, a folder that rg does not (#83 gap 2): a `core.excludesFile` that rg does not read (a repository's,
 * or a global one `rgExcludesFile` reads differently). rg reads `.git/info/exclude` itself, so it is no trigger (#84 D). A git that fails counts (fails closed).
 */
function excludesBeyondRg(root: string): boolean {
	try {
		let lines: string[];
		try {
			lines = gitIn(root, root, ["config", "--show-scope", "--get-regexp", "^core\\.excludesfile$"]).split("\n").filter(Boolean);
		} catch (e) {
			if ((e as { status?: number }).status !== 1) return true;
			lines = [];
		}
		return !(lines.length === 0 || (lines.length === 1 && /^global\tcore\.excludesfile /.test(lines[0]) && rgExcludesFile() === lines[0].slice(lines[0].indexOf(" ") + 1)));
	} catch {
		return true;
	}
}

/**
 * For plain rg and ag (#75 item 1): the first ignore file below start folder `top` (not in `node_modules` or `.git`) with a `!` line that can let a
 * credential file in (`letsInCredential`; `sub/.ignore` with `!.env` makes rg read a gitignored `sub/.env`). In a git repository the files come from
 * git's listing, ignored ones too, and a folder git lists but does not ignore (a nested repository) is walked; else the folders are walked.
 * A folder git hides as ignored (`sub/`) is walked too when a `!` line (`globs`: these of the files above the start, and the ones read here, a
 * folders-only line too) can match its name, since rg enters it then and reads the ignore files in it; the walk repeats until no folder is added.
 * Each read and each walked entry counts against `budget` (the #48 walk's); over it, `unchecked` (fails closed).
 */
function ignoreNegationBelow(cwd: string, top: string, fsr: RealPaths, budget: { left: number }, globs: string[]): string | undefined {
	const files: string[] = [];
	const listed = gitListing(fsr, top, true);
	const open = new Set(listed ? gitListing(fsr, top, false) ?? [] : []);
	const hidden: string[] = [];
	const entered = new Set<string>();
	const root = listed ? gitRoot(top) : undefined;
	const hiddenByGitOnly = !!root && excludesBeyondRg(root); // git hides folders that rg enters (#83 gap 2): all of them are walked
	const walk = (dirs: string[]): boolean => {
		for (const dir of dirs) {
			let ents: Dirent[];
			try {
				ents = readdirSync(dir, { withFileTypes: true });
			} catch {
				ents = []; // not a folder, gone or unreadable: rg lists nothing there either
			}
			if ((budget.left -= ents.length + 1) < 0) return false;
			for (const e of ents) {
				if (e.isDirectory() && !WALK_SKIP.has(e.name)) dirs.push(join(dir, e.name));
				else if (!e.isDirectory() && IGNORE_FILES.has(e.name)) files.push(join(dir, e.name));
			}
		}
		return true;
	};
	for (const rel of listed ?? []) {
		const parts = rel.replace(/\/$/, "").split("/");
		if (parts.some((x) => WALK_SKIP.has(x))) continue;
		if (!rel.endsWith("/")) {
			if (IGNORE_FILES.has(parts.at(-1) ?? "")) files.push(join(top, ...parts));
		} else if (open.has(rel)) entered.add(join(top, ...parts));
		else hidden.push(join(top, ...parts));
	}
	if (!listed) entered.add(top);
	if (!walk([...entered])) return "unchecked";
	for (let done = 0; ; ) {
		for (; done < files.length; done++) {
			if (--budget.left < 0) return "unchecked";
			let text: string | undefined;
			try {
				text = readRegularFile(files[done]);
			} catch {
				text = undefined; // unreadable: it may let in anything (fails closed)
			}
			if (letsInCredential(text)) return `${reportedName(cwd, files[done], fsr)} (lets in a credential file)`;
			globs.push(...negations(text).map((n) => n.name));
		}
		const next = hidden.filter((d) => !entered.has(d) && (hiddenByGitOnly || globs.some((g) => (expandBraces(g) ?? ["*"]).some((a) => globMatcher(a, true).test(basename(d))))));
		if (!next.length) return undefined;
		next.forEach((d) => entered.add(d));
		if (!walk(next)) return "unchecked";
	}
}

/**
 * For plain rg and ag (#48): an ignore file (`IGNORE_FILES`) in start folder `top`, or in a folder above it up to the git root (the first
 * with a `.git`, else `/`), whose `!` line may let in a credential file (`letsInCredential`: `!.env`, `!*.env*`, `!/.npmrc`, `!.env.production`, `!*`); an
 * unreadable one counts. Every `!` name of these files is added to `globs` (`ignoreNegationBelow` reads the files below the start). `unchecked` past 64 folders up.
 */
function ignoreNegation(cwd: string, top: string, fsr: RealPaths, globs: string[] = []): string | undefined {
	for (let dir = top, n = 0, above = false; n < 64; n++) {
		const names = fsr.names(dir) ?? [];
		// Above the git root rg still reads `.ignore` and `.rgignore` (review I5), not `.gitignore`.
		for (const f of names.filter((x) => IGNORE_FILES.has(x) && !(above && x === ".gitignore"))) {
			let text: string | undefined;
			try {
				text = readRegularFile(join(dir, f));
			} catch {
				text = undefined; // unreadable: it may let in anything (fails closed)
			}
			if (letsInCredential(text)) return `${reportedName(cwd, join(dir, f), fsr)} (lets in a credential file)`;
			globs.push(...negations(text).map((x) => x.name));
		}
		const up = dirname(dir);
		if (up === dir) return undefined;
		above ||= names.includes(".git");
		dir = up;
	}
	return "unchecked";
}
/**
 * Whether one of `words` may be long option `full` of `tool` as getopt_long (and git's parse-options) reads it: `full` itself, a value
 * after `=` allowed, or a start of it that is not exactly another option of the tool (`SEARCH_OPTS`). An ambiguous start counts (fails
 * closed): `--recur` and `--re` are grep's `--recursive` here, `--hid` is `--hidden`, `--no-ind` is git grep's `--no-index`.
 */
function hasLong(tool: string, words: string[], full: string): boolean {
	const o = SEARCH_OPTS[tool];
	const known = o ? [...o.long, ...o.bools, ...o.programs] : [];
	return words.some((w) => {
		const n = w.split("=")[0];
		return n.length > 2 && full.startsWith(n) && (n === full || !known.includes(n));
	});
}
/** Whether grep's words (after its name) recurse by a long option, in any start getopt takes: `--recursive`, `--dereference-recursive`, `--directories=recurse`. */
const grepRecurses = (rest: string[]) => hasLong("grep", rest, "--recursive") || hasLong("grep", rest, "--dereference-recursive")
	|| rest.some((w, i) => hasLong("grep", [w], "--directories") && (w.endsWith("=recurse") || rest[i + 1] === "recurse"));

/**
 * For crew roles (#48): the first credential file (`isCredentialName`; not a regular-file `.env.example` and the other templates) that a
 * recursive read which does not skip dotfiles reaches below its start folders, at any depth but in `node_modules` and `.git`, as a path
 * from `cwd`. In a git repository git lists the files (`gitFiles`: not ignored, and ignored for every reader but plain `rg` and `ag`, an
 * ignored folder walked); outside one, or when git fails or for a reader that follows links, a readdir walk with its own budget
 * (`budget`, WALK_ENTRIES entries). `unchecked` when the search cannot finish (a glob or the resolver over its budget, the walk over
 * its entries). The readers: `grep -r`/`-R` (also `--recursive`,
 * `-d recurse`, each long option by any start getopt takes, `hasLong`), less the files its `--include`/`--exclude` leave out (GNU's rule: the last matching one wins) and
 * the folders `--exclude-dir` skips; `rg` with `--hidden`, `-.`, `-u` (`--no-ignore`), `-uu`/`-uuu` or `--no-ignore*`, and plain `rg` for the files a positive
 * `-g`/`--glob`/`--iglob` names (a glob overrides rg's hidden-file rule); `ag -u`/`--unrestricted`/`--hidden`; plain `rg` and `ag` for a
 * file git does not ignore, and through `ignoreNegation`; `ack`; `git grep
 * --no-index`/`--untracked`/`--no-exclude-standard`. Plain `rg foo .`, `grep -rn foo src` with no credential file in `src` and `git grep
 * foo` (tracked files) read none. A link below a start is followed only by a reader that follows links; one that does not is counted
 * by its name (fails closed). An option the reader does not know adds `.` and every operand to the starts. `moved`: a `cd` came before
 * these words in the command, so a git pathspec cannot be read (`gitHistoryCredential`). `keepsIgnores`: an `rg --hidden` that obeys
 * .gitignore (Pi's grep tool, #53 re-review N2; a shell `rg` in a read-only command, #56) takes the full listing and leaves out an ignored
 * file only when `rgSkipsIgnored`; outside git it is walked. Not with `-u`, `--no-ignore*`, `--unrestricted`, a positive glob (it
 * overrides the ignore rules) or `RIPGREP_CONFIG_PATH` set.
 */
export function recursiveCredentialRead(cwd: string, words: string[], fsr = new RealPaths(), budget = { left: WALK_ENTRIES }, moved = false, keepsIgnores = false): string | undefined {
	const ci = commandIndex(words);
	const name = searchName(words[ci] ?? "");
	const gi = name === "git" ? subcommand(words, ci + 1, GIT_VALUE_OPTS) : ci;
	// A command that copies or links a tree reads every file in it, as `grep -r` does (#46): the copy is read after, where the gate cannot see it.
	const copy = copySources(words.slice(ci));
	if (copy?.unchecked) return "unchecked";
	if (copy) return recursiveCredentialRead(cwd, ["grep", copy.follow ? "-R" : "-r", "-e", "x", "--", ...copy.paths], fsr, budget, moved);
	if (name === "git" && !GIT_HISTORY.has(words[gi])) {
		// A git alias (`-c alias.l='log -p' l`) runs its value: read it as the command it is (#53 review I3).
		const scripts = shellScripts(words.slice(ci));
		// `git submodule foreach` runs its script in each submodule (#58).
		const foreach = words[gi] === "submodule" && words.includes("foreach");
		const work = foreach ? gitWorkDir(cwd, words, ci, gi) : cwd;
		const dirs = !foreach ? [cwd] : work === undefined ? undefined : withSubmodules(work, fsr);
		if (!scripts || !dirs) return "unchecked";
		for (const sc of scripts) {
			const inner = shellSegments(sc);
			for (const [k, w] of inner.entries()) for (const dir of dirs) {
				const hit = w.join(" ") !== words.join(" ") ? credentialReadIn(dir, inner, k, fsr, budget, moved) : undefined;
				if (hit) return hit;
			}
		}
	}
	if (name === "git" && GIT_HISTORY.has(words[gi]) && words[gi] !== "grep") return gitHistoryCredential(cwd, words, ci, gi, fsr, moved);
	if (!Object.hasOwn(SEARCH_OPTS, name) || (name === "git" && words[gi] !== "grep")) return undefined;
	const raw = words.slice(gi + 1);
	const args = searchArgs(words.slice(gi), name);
	const has = (...names: string[]) => args.opts.some(([n]) => names.includes(n));
	let reads = (_rel: string, _base: string) => true;
	let plain = false; // plain rg or ag: no walk, only an ignore-file negation from the start up to the git root counts (`ignoreNegation`)
	let ignores = false; // the reader skips what git ignores: plain rg and ag
	let rgIgnores = false; // `keepsIgnores`: an rg that reads dotfiles and obeys .gitignore (Pi's grep tool); see `rgSkipsIgnored`
	let skipDir = (base: string) => WALK_SKIP.has(base);
	if (name === "grep") {
		if (!has("-r", "-R", "--recursive", "--dereference-recursive") && !args.opts.some(([n, v]) => (n === "-d" || n === "--directories") && v === "recurse")
			&& !grepRecurses(raw) && commandName(words[ci]) !== "rgrep") return undefined;
		const filters = args.opts.filter(([n]) => n === "--include" || n === "--exclude");
		reads = (_rel, base) => {
			let last: boolean | undefined;
			for (const [n, g] of filters) if (fnmatch(g, base)) last = n === "--include";
			return last ?? filters[0]?.[0] !== "--include";
		};
		const dirs = args.opts.filter(([n]) => n === "--exclude-dir").map(([, g]) => g);
		skipDir = (base) => WALK_SKIP.has(base) || dirs.some((g) => fnmatch(g, base));
	} else if (name === "rg") {
		const all = has("-.", "-u") || raw.some((w) => w.startsWith("--no-ignore")) || ["--hidden", "--unrestricted", "--no-ignore"].some((f) => hasLong("rg", raw, f)); // `-u` is `--no-ignore`, `-uu` adds `--hidden`
		// A custom type (`--type-add c:.env -tc`) selects files as a glob does, and beats the hidden-file rule outside git (review M5).
		const globs = args.opts.filter(([n, v]) => (["-g", "--glob", "--iglob"].includes(n) && !v.startsWith("!")) || n === "--type-add").map(([n, v]) => [n, n === "--type-add" ? "{" : v] as const)
			.map(([, v]) => (/[{}\\]/.test(v) ? { test: () => true } : globMatcher(v, true))); // braces and escapes are not read: such a glob may match anything
		plain = !all && !globs.length;
		ignores = plain;
		// A positive glob overrides every ignore rule, and a config file (RIPGREP_CONFIG_PATH) may add `--no-ignore` (#56).
		rgIgnores = !plain && !globs.length && keepsIgnores && (!process.env.RIPGREP_CONFIG_PATH || has("--no-config")) && !has("-u") && !raw.some((w) => w.startsWith("--no-ignore"))
			&& !["--no-ignore", "--unrestricted"].some((f) => hasLong("rg", raw, f));
		if (globs.length) reads = (rel, base) => globs.some((g) => g.test(base) || g.test(rel));
	} else if (name === "ag") {
		plain = !has("-u") && !hasLong("ag", raw, "--hidden") && !hasLong("ag", raw, "--unrestricted");
		ignores = plain;
	} else if (name === "git") {
		if (!GIT_GREP_FILES.some((f) => hasLong("git", raw, f))) return gitHistoryCredential(cwd, words, ci, gi, fsr, moved); // tracked files (#53)
		if (gi !== ci + 1) return "unchecked"; // `git -C dir grep`: the folder it searches is not the start the words give
	}
	const follow = name === "grep" ? has("-R") || hasLong("grep", raw, "--dereference-recursive") : has(name === "rg" ? "-L" : name === "ag" ? "-f" : "--follow") || hasLong(name, raw, "--follow");
	const starts = args.unknown ? [...args.operands, "."] : args.given ? args.operands : args.operands.slice(1);
	const hit = (dir: string, base: string, rel: string) => isCredentialName(base) && !isEnvTemplate(dir, base, true) && reads(rel, base);
	try {
		for (const v of starts.length ? starts : ["."]) {
			for (const p of wordPaths(cwd, v, fsr)) {
				const top = physicalTarget(cwd, p, fsr);
				if (!fsr.entries(top)) {
					// A file start: its name as given and where it leads.
					if ([p, top].some((x) => isCredentialName(x.replace(/\\/g, "/")) && !isEnvTemplate(cwd, p, top === resolve(cwd, p)))) return p;
					continue;
				}
				if (ignores) {
					const globs: string[] = [];
					const lets = ignoreNegation(cwd, top, fsr, globs) ?? ignoreNegationBelow(cwd, top, fsr, budget, globs);
					if (lets) return lets;
				}
				// In a git repository, git lists the files: plain rg and ag read no ignored file. A reader that follows links is walked.
				const listed = follow ? undefined : gitListing(fsr, top, !ignores);
				// `rgIgnores`: the full listing; a git-ignored file (not in the not-ignored listing) is left out only when rg surely skips it too.
				const open = rgIgnores && listed ? new Set(gitListing(fsr, top, false) ?? []) : undefined;
				const root = open?.size ? gitRoot(top) : undefined;
				// The ignored folders and credential files the loop below may ask `rgSkipsIgnored` about: one batched git call (#66 item 3).
				if (open && root) fsr.caseWanted.set(root, (listed ?? []).filter((rel) => !open.has(rel) && (rel.endsWith("/") || isCredentialName(rel))).map((rel) => join(top, rel)));
				const skipped = (rel: string, abs: string) => !!open && !!root && !open.has(rel) && rgSkipsIgnored(root, abs, fsr);
				const queue: string[] = [];
				const ignoredDirs: string[] = [];
				for (const rel of listed ?? []) {
					const parts = rel.replace(/\/$/, "").split("/");
					if (parts.some((x) => WALK_SKIP.has(x)) || parts.slice(0, -1).some(skipDir)) continue;
					if (rel.endsWith("/")) {
						if (skipDir(parts.at(-1) ?? "")) continue;
						if (open && !open.has(rel) && root && rgSkipsIgnored(root, join(top, rel), fsr)) continue; // rg never enters it (review I6)
						queue.push(join(top, rel));
						if (open && !open.has(rel)) ignoredDirs.push(join(top, rel));
					} else if (hit(join(top, ...parts.slice(0, -1)), parts.at(-1) ?? "", rel) && !skipped(rel, join(top, rel))) return reportedName(cwd, join(top, rel), fsr);
				}
				if (!listed) {
					if (plain) continue; // outside git: rg and ag skip dotfiles; only the negation rule above counts
					queue.push(top);
				}
				const seen = new Set<string>();
				while (queue.length) {
					const dir = queue.shift()!;
					if (seen.has(dir)) continue;
					seen.add(dir);
					let ents: Dirent[];
					try {
						ents = readdirSync(dir, { withFileTypes: true });
					} catch {
						ents = []; // not a folder, gone or unreadable: the reader lists nothing there either
					}
					if ((budget.left -= ents.length + 1) < 0) return "unchecked";
					for (const e of ents) {
						const path = join(dir, e.name);
						const rel = relative(top, path).replace(/\\/g, "/");
						const found = reportedName(cwd, path, fsr);
						if (e.isSymbolicLink()) {
							if (!follow) {
								if (isCredentialName(e.name) && reads(rel, e.name)) return found;
								continue;
							}
							const real = fsr.real(path);
							if ((isCredentialName(e.name) || isCredentialName(real.replace(/\\/g, "/"))) && reads(rel, e.name)) return found;
							if (!skipDir(e.name)) queue.push(real);
						} else if (e.isDirectory()) {
							if (!skipDir(e.name)) queue.push(path);
						} else if (hit(dir, e.name, rel) && !(ignoredDirs.some((d) => path.startsWith(d)) && skipped(rel, path))) return found;
					}
				}
			}
		}
	} catch {
		return "unchecked"; // too many matches, over the resolver's budget, or a bad grep glob
	}
	return undefined;
}

/**
 * Programs whose `-r`/`-R` never reads the files of a tree the gate must check: the other search tools (their own rules), and programs that list, delete,
 * change modes, sort, filter or run others (`sort -r`, `jq -r`, `rm -r`, `pnpm -r`, `pip install -r`).
 */
/** Compressors, which read a single-dash word as a cluster of letters (`gzip -force` is `-f -o -r -c -e`). */
const COMPRESSORS = new Set(["gzip", "pigz", "bzip2", "pbzip2", "xz", "lzma", "lz4", "zstd", "pzstd", "lzip", "brotli", "compress"]);
/** Single-dash words that are options, not letters: Java's, and PowerShell's common parameters (an `r` in them is no recursion). */
const SINGLE_DASH_WORDS = /^-(verbose|version|classpath|Force|Recurse|Verbose|ForegroundColor|BackgroundColor|ErrorAction|ErrorVariable|WarningAction|WarningVariable|InformationAction|InformationVariable|OutVariable|OutBuffer|PipelineVariable|ProgressAction)$/;
const SAFE_RECURSIVE = new Set(["pytest", "py.test", "gci", "get-childitem", "grep", "egrep", "fgrep", "rgrep", "ugrep", "ug", "rg", "ag", "ack", "ack-grep", "find", "git", "gh", "rm", "rmdir", "chmod", "chown", "chgrp", "mkdir", "touch", "ls", "dir", "du", "tree", "sort", "uniq", "jq", "sed", "gsed", "tail", "head", "tr",
	"npm", "pnpm", "yarn", "bun", "bunx", "npx", "pip", "pip3", "pipx", "uv", "poetry", "tsc", "xargs", "less", "more", "docker", "podman", "kubectl", "helm", "make", "cargo", "go", "date", "stat"]);
/** Programs that pack or copy the trees they are given, with no recursive option (#46, #73 review C7): shell, iso, squashfs and jar archives, `ditto`, Windows' `robocopy` and `xcopy`. */
const TREE_COPIERS = new Set(["shar", "mksquashfs", "mkisofs", "genisoimage", "xorriso", "ditto", "jar", "robocopy", "xcopy"]);

/**
 * The trees a copying, linking or packing command reads (#46): the sources of `cp -r`/`-R`/`-a`, `rsync -r`/`-a`, `tar -c`/`-r`/`-u` (also bsdtar and the other tars),
 * `zip -r`, `ln`, PowerShell's `Copy-Item -Recurse`, `pax -w`, `7z a`, `diff -r`/`-N` and `git diff --no-index` (they print every file), and the tools of `TREE_COPIERS`
 * (every operand but the last; all of them after `-t`, `--target-directory`, and for tar and zip, whose archive name and `-C` folder
 * are operands too: a superset, fails closed). Any other program not in `SAFE_RECURSIVE` with `-r`, `-R` or `--recursive` (`gzip -rc .`, `zstd -r`, `mytool -r .`) reads its
 * operands as a tree, `.` when it has none (#73 review C7). `follow`: it follows links (`cp -L`, `-H`). `unchecked`: the paths cannot be read (`git -C dir diff
 * --no-index`). Undefined for any other command, or one that copies no folder.
 */
function copySources(words: string[]): { paths: string[]; follow: boolean; unchecked?: boolean } | undefined {
	const name = commandName(words[0] ?? "");
	const rest = words.slice(1);
	const dd = rest.indexOf("--");
	const opts = (dd < 0 ? rest : rest.slice(0, dd)).filter((w) => w.startsWith("-") && w !== "-");
	const operands = rest.filter((w, i) => (!w.startsWith("-") || w === "-" || (dd >= 0 && i > dd)) && w !== "--");
	const short = (re: RegExp) => opts.some((o) => /^-[^-]/.test(o) && re.test(o.slice(1)));
	const long = (full: string) => hasLong(name, opts, full);
	const target = opts.some((o) => o === "-t" || /^--t(a|ar|arg|arge|arget|arget-|arget-d.*)?(=|$)/.test(o) || /^-[^-]*t./.test(o));
	const butLast = target ? operands : operands.slice(0, -1);
	const found = (paths: string[], follow = false) => (paths.length ? { paths, follow } : undefined);
	if (name === "cp") return short(/[rRa]/) || long("--recursive") || long("--archive") ? found(butLast, short(/[LH]/) || long("--dereference")) : undefined;
	if (name === "rsync") return short(/[ra]/) || long("--recursive") || long("--archive") ? found(butLast, short(/[LKH]/) || long("--copy-links")) : undefined;
	if (name === "ln") return found(butLast, true);
	if (name === "zip") return short(/r/) || long("--recurse-paths") ? found(operands) : undefined;
	if (TARS.has(name)) return short(/[cru]/) || long("--create") || long("--append") || long("--update") || /^[a-zA-Z]*[cru]/.test(rest[0] ?? "") ? found(operands, short(/h/) || long("--dereference")) : undefined;
	if (name === "compress-archive") return found(operands.flatMap((w) => w.split(","))); // packs a folder recursively; `-Path a,b`: a list (#88)
	if (name === "copy-item" || name === "cpi") return opts.some((o) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(o)) ? found(operands, true) : undefined;
	if (name === "pax") return short(/w/) ? found(short(/r/) ? paxOperands(rest).slice(0, -1) : paxOperands(rest)) : undefined;
	if (/^(7z|7za|7zr|7zz|rar)$/.test(name)) return /^(a|u|add|update)$/.test(operands[0] ?? "") ? found(operands) : undefined;
	if (TREE_COPIERS.has(name)) return found(operands);
	// Backup and sync tools (#87): `rclone copy|sync|move|copyto|moveto|bisync SRC DEST`, `restic backup PATH...`, `duplicity [full|incr] SRC URL`. A list file (`--files-from`) cannot be read.
	if (/^(rclone|restic|duplicity)$/.test(name)) {
		if (rest.some((w) => /^--files-from/.test(w))) return { paths: [], follow: false, unchecked: true };
		const verb = operands[0] ?? "";
		if (name === "rclone") return verb === "serve" ? found(operands.slice(1)) : /^(copy|sync|move|copyto|moveto|bisync|mount)$/.test(verb) ? found(operands.slice(1, -1)) : undefined; // serve and mount publish the folder: read later
		if (name === "restic") return operands.includes("backup") ? found(operands.slice(operands.indexOf("backup") + 1)) : undefined;
		if (/^(restore|verify|cleanup|collection-status|list-current-files|remove-older-than|remove-all-but-n-full|remove-all-inc-of-but-n-full)$/.test(verb)) return undefined;
		return found((/^(full|incr|incremental)$/.test(verb) ? operands.slice(1) : operands).slice(0, -1));
	}
	if (name === "diff") return (short(/[rNP]/) || long("--recursive") || long("--new-file") || long("--unidirectional-new-file")) && !short(/q/) && !long("--brief") ? found(operands) : undefined;
	if (name === "git") {
		// `git diff --no-index` compares two folders recursively and prints every file; `git -C dir` makes the operands relative to another folder.
		const gi = subcommand(words, 1, GIT_VALUE_OPTS);
		const args = words.slice(gi + 1);
		if (words[gi] !== "diff" || !hasLong("git", args, "--no-index") || !gitPrintsContent("diff", args)) return undefined;
		return gi === 1 ? found(args.filter((w) => !w.startsWith("-"))) : { paths: [], follow: false, unchecked: true };
	}
	// Any short cluster, whatever its length or case (`-r`, `-rcv9`, `-Rlnpq`, `-rcfkqv`), up to its first value (`-rcfS.x`). Only an explicit single-dash word is no cluster
	// (`-verbose`, `-Force`), and never for a compressor, which reads `-verbose` as letters (#88 review C1).
	const cluster = (re: RegExp) => opts.some((o) => /^-[A-Za-z0-9]/.test(o) && !(!COMPRESSORS.has(name) && SINGLE_DASH_WORDS.test(o)) && re.test(o.slice(1).replace(/[^A-Za-z0-9].*$/s, "")));
	if (SAFE_RECURSIVE.has(name) || !(cluster(/[rR]/) || long("--recursive"))) return undefined;
	return { paths: operands.length ? operands : ["."], follow: cluster(/R/) };
}
/** tar and the programs that read the same options (bsdtar, GNU tar under its other names, star). */
const TARS = new Set(["tar", "bsdtar", "gtar", "gnutar", "star"]);

/** The folders git lists below `top` as `dir/` (untracked, or with `ignored` ignored ones), `node_modules` ones included: `gitFiles` leaves `**\/node_modules/**` out (#73 review C3). */
function gitFolders(fsr: RealPaths, top: string, ignored: boolean): string[] {
	const key = `${top}\0folders${ignored}`;
	if (!fsr.gitLists.has(key)) {
		const root = gitRoot(top);
		let out: string[] = [];
		try {
			out = root ? gitIn(root, top, ["ls-files", "-z", "--others", ...(ignored ? ["--ignored"] : []), "--exclude-standard", "--directory", "--", "."]).split("\0").filter((e) => e.endsWith("/")) : [];
		} catch {
			throw new Error("git cannot list the folders"); // the caller counts it as unchecked
		}
		fsr.gitLists.set(key, out);
	}
	return fsr.gitLists.get(key) ?? [];
}

/**
 * #73: the `node_modules` folders a recursive reader may enter below start folder `top` (the walk never lists them, `WALK_SKIP`): one in `top`, and one in
 * any folder below it: in a git repository every folder that holds a listed file (each ancestor of it too) or that git lists as a folder (`dir/`, ignored
 * or not: `tools/node_modules/` alone, `dist/`, a nested repository), walked for the folders below it; outside git, every folder. Over `budget`, it throws
 * (the caller counts that as unchecked).
 */
function nodeModulesBelow(top: string, fsr: RealPaths, budget: { left: number }, obeysIgnore = false): string[] {
	const parents = new Set([top]);
	const queue: string[] = [];
	const listed = gitListing(fsr, top, true);
	const at = (rel: string) => join(top, ...rel.replace(/\/$/, "").split("/"));
	// A reader that obeys .gitignore leaves out a folder git ignores when it surely does (`nodeModulesIgnored`): `rg --hidden` never enters `.venv/`.
	const left = (dir: string) => obeysIgnore && nodeModulesIgnored(dir, fsr);
	for (const rel of listed ?? []) {
		if (!rel.endsWith("/")) for (let dir = dirname(at(rel)); dir !== top && dir.startsWith(top); dir = dirname(dir)) parents.add(dir);
		else if (rel.replace(/\/$/, "").split("/").at(-1) === "node_modules") parents.add(dirname(at(rel))); // a listed `node_modules` is checked as one, not walked (a big one would exhaust the budget, #88)
		else left(at(rel)) || queue.push(at(rel)); // a nested repository, or an ignored folder (`dist/`, `.venv/`, `.next/`): walked within the budget
	}
	if (listed) {
		for (const rel of [...gitFolders(fsr, top, false), ...gitFolders(fsr, top, true)]) {
			if (rel.replace(/\/$/, "").split("/").at(-1) === "node_modules") parents.add(dirname(at(rel)));
			else left(at(rel)) || queue.push(at(rel));
		}
	} else queue.push(top);
	const seen = new Set<string>();
	for (const dir of queue) {
		if (seen.has(dir)) continue;
		seen.add(dir);
		parents.add(dir);
		let ents: Dirent[] = [];
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			// not a folder, gone or unreadable: the reader lists nothing there either
		}
		if ((budget.left -= ents.length + 1) < 0) throw new Error("over the walk budget");
		for (const e of ents) if (e.isDirectory() && !WALK_SKIP.has(e.name)) queue.push(join(dir, e.name));
	}
	if ((budget.left -= parents.size) < 0) throw new Error("over the walk budget");
	return [...parents].map((p) => join(p, "node_modules")).filter((p) => lstatSafe(p)?.isDirectory() || lstatSafe(p)?.isSymbolicLink());
}

/** The entries of `dir`, charged to `budget`; a file or a dangling link lists nothing. Throws over the budget. */
function listFolder(dir: string, budget: { left: number }): Dirent[] {
	let ents: Dirent[] = [];
	try {
		ents = readdirSync(dir, { withFileTypes: true });
	} catch {
		// a file or a dangling link: nothing to list
	}
	if ((budget.left -= ents.length + 1) < 0) throw new Error("over the walk budget");
	return ents;
}
/** The package folders of `nm` (a `node_modules`): `nm/*` and `nm/@scope/*`. */
const packagesIn = (nm: string, budget: { left: number }): string[] =>
	listFolder(nm, budget).flatMap((e) => (e.name.startsWith("@") ? listFolder(join(nm, e.name), budget).map((s) => join(nm, e.name, s.name)) : [join(nm, e.name)]));
/**
 * #73 review I1: the package folders whose top level a reader reads when it starts at `top` inside a `node_modules`: `top` for a package (`node_modules/pkg`,
 * `node_modules/@scope/pkg`), the packages of a scope folder (`node_modules/@scope`); a folder deeper in a package is read as a package of its own (#88).
 */
function packagesAt(top: string, budget: { left: number }): string[] {
	const segs = top.replace(/\\/g, "/").split("/");
	const rel = segs.slice(segs.lastIndexOf("node_modules") + 1);
	if (!segs.includes("node_modules") || !rel.length) return [];
	if (rel[0].startsWith("@") && rel.length === 1) return listFolder(top, budget).map((s) => join(top, s.name));
	return [top]; // a package, or a folder deeper in one: its top level and what is below it (review I6)
}

/** Entries the walk deeper than a package's top level may list, all packages together (#87): best effort, over it that part is not checked (ADR 0007 "Not covered"). */
export const DEEP_WALK_ENTRIES = 20_000;

/**
 * #73, #87: the first credential file (not a template) in one of `pkgs`: at a package's top level (`node_modules/pkg/.env`; the `.pnpm` store is a folder of packages,
 * `.pnpm/x@1/node_modules/x/.env`), within `budget`, over which it throws (fails closed); then below the top level (`node_modules/pkg/sub/.env`), within the
 * smaller `deep` budget, over which the deep part is left unchecked. A path from `cwd`. A package that is a link has its top level read only: the real folder is walked where it stands.
 */
function packageCredential(cwd: string, pkgs: string[], fsr: RealPaths, budget: { left: number }, deep: { left: number }): string | undefined {
	const below: string[] = [];
	for (const pkg of pkgs) {
		const walks = !lstatSafe(pkg)?.isSymbolicLink();
		for (const f of listFolder(pkg, budget)) {
			if (f.isDirectory()) walks && below.push(join(pkg, f.name));
			else if (isCredentialName(f.name) && !isEnvTemplate(pkg, f.name, true)) return reportedName(cwd, join(pkg, f.name), fsr);
		}
	}
	if (deep.left < 0) return undefined;
	try {
		for (let dir = below.pop(); dir !== undefined; dir = below.pop()) {
			for (const f of listFolder(dir, deep)) {
				if (f.isDirectory()) below.push(join(dir, f.name));
				else if (isCredentialName(f.name) && !isEnvTemplate(dir, f.name, true)) return reportedName(cwd, join(dir, f.name), fsr);
			}
		}
	} catch {
		// over the deep budget: the part below the top level is not checked
	}
	return undefined;
}

/**
 * #73 (ruling: option 3): for a recursive reader (`recursiveStarts`) that can enter `node_modules` below a start, the first package there that ships a
 * credential file at its top level (`packageCredential`); in any session, as a person is asked about `cat .env`. The reader enters it when it reads
 * ignored files (`grep -r`, `ack`, `git grep --no-index`, `find -exec`, `rg -u`/`--no-ignore*`, `ag -u`), or reads hidden ones and the folder is not
 * git-ignored or git's ignore is not rg's (`rg --hidden`, `-.`, a positive glob, `ag --hidden`, `git grep --untracked`); plain `rg` and `ag` read no dotfile.
 * A start inside `node_modules` checks the package it names, or the packages of the scope it names (`packagesAt`, review I1). Not when
 * `--exclude-dir` or an rg glob names the folder at every depth. Over the walk budget, a hit (`unchecked`, fails closed); the check below a package's top level has a smaller budget (`DEEP_WALK_ENTRIES`) and, over it, is left out.
 */
function packageCredentialRead(cwd: string, words: string[], fsr: RealPaths): string | undefined {
	const reader = words.slice(commandIndex(words));
	const copy = copySources(reader); // a copy of a tree carries the packages' files along (#46)
	if (copy?.unchecked) return `${reader.join(" ")} (a folder git resolves from another place)`;
	const walk = recursiveStarts(reader);
	const found = walk ?? (copy && { starts: copy.paths, follow: copy.follow });
	if (!found) return undefined;
	const name = searchName(reader[0] ?? "");
	const raw = reader.slice(1);
	const args = Object.hasOwn(SEARCH_OPTS, name) ? searchArgs(reader, name) : undefined;
	const has = (...n: string[]) => !!args?.opts.some(([o]) => n.includes(o));
	const rgGlob = name === "rg" ? rgGlobs(reader) : [];
	let hidden = false; // reads dotfiles but obeys .gitignore: the folder counts unless git ignores it too
	if (walk && (name === "rg" || name === "ag")) {
		const noIgnore = has("-u") || hasLong(name, raw, "--unrestricted") || (name === "rg" && raw.some((w) => w.startsWith("--no-ignore")));
		const dotfiles = hasLong(name, raw, "--hidden") || (name === "rg" && (has("-.") || rgGlob.some((g) => !g.glob.startsWith("!"))));
		if (!noIgnore && !dotfiles) return undefined;
		hidden = !noIgnore;
	}
	// `git grep --untracked` reads untracked files that git does not ignore; `--no-index`, or `--untracked --no-exclude-standard`, ignored ones too (review C2).
	if (walk && name === "git") hidden = !hasLong("git", raw, "--no-index") && !hasLong("git", raw, "--no-exclude-standard");
	if (args?.opts.some(([n, v]) => n === "--exclude-dir" && fnmatch(v, "node_modules")) || rgGlob.some((g) => /^!(\*\*\/node_modules(\/\*\*)?|node_modules\/?)$/.test(g.glob))) return undefined;
	const budget = { left: WALK_ENTRIES };
	const deep = { left: DEEP_WALK_ENTRIES };
	try {
		for (const v of found.starts) {
			for (const p of wordPaths(cwd, v, fsr)) {
				const top = physicalTarget(cwd, p, fsr);
				if (!fsr.entries(top)) continue;
				const inside = packageCredential(cwd, packagesAt(top, budget), fsr, budget, deep);
				if (inside) return `${inside} (a credential file a package ships)`;
				for (const nm of basename(top) === "node_modules" ? [top] : nodeModulesBelow(top, fsr, budget, hidden && name !== "git")) {
					if (hidden && nodeModulesIgnored(nm, fsr, name !== "git")) continue;
					const key = `${nm}\0packages`;
					if (!fsr.gitLists.has(key)) fsr.gitLists.set(key, [packageCredential(cwd, packagesIn(nm, budget), fsr, budget, deep) ?? ""]);
					const hit = fsr.gitLists.get(key)?.[0];
					if (hit) return `${hit} (a credential file a package ships)`;
				}
			}
		}
	} catch {
		return `${found.starts.join(" ")} (node_modules too large to check)`;
	}
	return undefined;
}

/** Whether git ignores folder `nm` and (`viaRg`) rg surely skips what git ignores there (`rgSkipsIgnored`); a git that fails, or a folder it does not ignore, is false. */
function nodeModulesIgnored(nm: string, fsr: RealPaths, viaRg = true): boolean {
	const root = gitRoot(dirname(nm));
	if (!root) return false;
	try {
		gitIn(root, root, ["check-ignore", "-q", "--no-index", "--", relative(fsr.canonical(root), fsr.canonical(nm)).replace(/\\/g, "/")]);
	} catch {
		return false; // exit 1: not ignored; any other failure counts the same
	}
	return !viaRg || rgSkipsIgnored(root, nm, fsr);
}

/**
 * The credential files (not templates) that `git log --name-status -z` output names as added, and the names each was renamed to (a
 * rename chain is followed), so `git log -p -- npmrc.bak` after `git mv .npmrc npmrc.bak` counts (review M4).
 */
/** A credential file by name, not a template: for names git prints from history or the index, whose file may not exist. */
const credential = (f: string) => isCredentialName(f) && !ENV_TEMPLATES.has(basename(f).toLowerCase());
function historyCredentials(out: string): string[] {
	const t = out.split("\0").filter(Boolean);
	const found = new Set<string>();
	const renames: [string, string][] = [];
	for (let i = 0; i < t.length; i++) {
		if (/^[RC]\d*$/.test(t[i])) renames.push([t[++i] ?? "", t[++i] ?? ""]);
		else if (t[i] === "A" && credential(t[i + 1] ?? "")) found.add(t[++i]);
		else if (/^[A-Z]$/.test(t[i])) i++;
	}
	// A rename or copy into a credential name (`git mv .env.example .env`, review 2 N1), and out of one.
	for (const [, to] of renames) if (credential(to)) found.add(to);
	for (let grew = true; grew; ) {
		grew = false;
		for (const [from, to] of renames) if ((found.has(from) || credential(from)) && !found.has(to)) (found.add(to), (grew = true));
	}
	return [...found];
}

/** git subcommands that print file contents from the index or history, and `grep`, which reads tracked files (#53). */
const GIT_HISTORY = new Set(["diff", "diff-tree", "diff-index", "diff-files", "show", "log", "whatchanged", "format-patch", "stash", "cat-file", "grep", "reflog", "archive", "bundle", "fast-export"]);
/** Options that print no file content (#53 review C1): names, counts, graph, format, revision limits. Any other option counts as content. */
const GIT_NO_CONTENT = /^(--oneline|--stat(=.*)?|--numstat|--shortstat|--dirstat(=.*)?|--name-only|--name-status|--raw|--summary|--compact-summary|-s|--no-patch|--quiet|--exit-code|--graph|--decorate(=.*)?|--no-decorate|--abbrev(-commit|=\d+)?|--no-abbrev(-commit)?|--all|--branches(=.*)?|--tags(=.*)?|--remotes(=.*)?|--reverse|--first-parent|--no-merges|--merges|--topo-order|--date-order|--author-date-order|--date=.*|--relative-date|--colou?r(=.*)?|--no-colou?r|--(pretty|format)(=.*)?|-n\d+|-\d+|--max-count=\d+|--skip=\d+|--(since|after|until|before|author|committer|grep)=.*|--cached|--staged|--no-renames|--no-ext-diff|--no-textconv|--parents|--children|--left-right|--boundary|--mailmap|--use-mailmap|--follow|-z|-r|-t|--root)$/;
/** Of those, the ones whose value is the next word. */
const GIT_NO_CONTENT_VALUE = new Set(["-n", "--max-count", "--skip", "--since", "--after", "--until", "--before", "--author", "--committer", "--grep"]);
/** A no-content output format for `git diff` and `git show`, which print a patch by default. */
const GIT_QUIET_FORMAT = /^(--stat(=.*)?|--numstat|--shortstat|--dirstat(=.*)?|--name-only|--name-status|--raw|--summary|--compact-summary|-s|--no-patch|--quiet)$/;
/** Options that take no value, so a word after them is no option value (#53 review I5): patch, format and whitespace flags, `-<n>`, any `x=y`, `-S`/`-G`/`-L` with the value attached. */
const GIT_FLAG = /^(-[puszrRtwbc]+|-[SGL].+|-\d+|-n\d+|-U\d*|--(patch(-with-(stat|raw))?|cc|dd|binary|full-diff|word-diff|color-words|remerge-diff|no-patch|stat|numstat|shortstat|dirstat|name-only|name-status|raw|summary|compact-summary|quiet|exit-code|oneline|graph|decorate|no-decorate|abbrev-commit|no-abbrev-commit|all|reverse|first-parent|no-merges|merges|topo-order|date-order|relative-date|cached|staged|no-renames|no-ext-diff|no-textconv|parents|children|left-right|boundary|follow|root|check|text|ignore-all-space|ignore-space-change|minimal|histogram|patience|no-color|color)|--?[\w-]+=.*)$/;

/**
 * Whether git `sub` with `args` may print file content (#53 review C1, I4), pathspecs aside. `log`, `whatchanged`, `diff-tree`,
 * `diff-index`, `diff-files` and `stash list` print none unless an option is not on the no-content list (`GIT_NO_CONTENT`); `diff` and
 * `show` and `stash show` print a patch unless every option is on it and one sets a no-content format (`GIT_QUIET_FORMAT`); `format-patch`
 * with `--stdout`, `cat-file` with anything but `-t`/`-s`/`-e`, `grep` without `-l`/`-L`/`-c`/`-q` (or with `-O`), `fast-export`, `bundle create` and
 * `archive` (but `--list`) always do.
 */
function gitPrintsContent(sub: string, args: string[]): boolean {
	const opts: string[] = [];
	for (let i = 0; i < args.length && args[i] !== "--"; i++) {
		if (!args[i].startsWith("-") || args[i] === "-") continue;
		opts.push(args[i]);
		if (GIT_NO_CONTENT_VALUE.has(args[i])) i++;
	}
	const quiet = opts.every((o) => GIT_NO_CONTENT.test(o) || GIT_NO_CONTENT_VALUE.has(o));
	if (sub === "format-patch") return args.includes("--stdout");
	// `archive` packs a tree, `bundle create` a history, `fast-export` prints every blob (#65): content, unless archive only lists its formats.
	if (sub === "archive") return !args.some((a) => a === "-l" || a === "--list");
	if (sub === "bundle") return args[0] === "create";
	if (sub === "fast-export") return true;
	if (sub === "cat-file") return !args.some((a) => /^-[tse]$/.test(a));
	if (sub === "grep") {
		// File names, counts or the exit code only (#53 review): `-l`, `-L`, `-c`, `-q` (also in a cluster); `-O` or another unknown option counts.
		const ga = searchArgs(["grep", ...args], "git");
		return ga.unknown || !ga.opts.some(([n]) => ["-l", "-L", "-c", "-q", "--files-with-matches", "--files-without-match", "--count", "--quiet"].includes(n));
	}
	if (sub === "stash" && args[0] !== "show") return args[0] === "list" && !quiet;
	// `stash show` with a diff option on the command line ignores `stash.showPatch` (#53 review), so it is read as `diff`.
	if (sub === "diff" || sub === "show" || sub === "stash") return !quiet || !opts.some((o) => GIT_QUIET_FORMAT.test(o));
	return !quiet;
}

/** `git -C` values resolved from `cwd`, or undefined when the words point git at a repository or config the gate does not read. */
function gitWorkDir(cwd: string, words: string[], k: number, si: number): string | undefined {
	if (words.slice(0, k).some((w) => /^GIT_\w*=/.test(w))) return undefined;
	let dir = cwd;
	for (let i = k + 1; i < si; i++) {
		const w = words[i];
		if (/^(--git-dir|--work-tree|--config-env)|^GIT_\w*=/.test(w)) return undefined;
		const c = w === "-C" ? words[++i] ?? "" : w.startsWith("-C") ? w.slice(2) : undefined;
		if (c !== undefined && /^[~$]/.test(c)) return undefined;
		if (c !== undefined) dir = resolve(dir, c);
		else if (GIT_VALUE_OPTS.has(w)) i++;
	}
	return dir;
}

/**
 * The revision words of a history reader as `fromLog` reads them (#66 item 1). A word that names a blob or a tree through a prefix
 * (`<rev>:<path>`, `<rev>^{tree}`) is read as that prefix's commit, when the prefix peels to one (`<prefix>^{commit}`); else, like a word that
 * names a blob or tree by itself (a hash, `<blob>^{blob}`, `<tag>^{}` of a blob), it must be held as a path by a commit of a ref or the reflog or by
 * the index (`atPath`: a blob a ref names itself is not, #75), else `stray` names it; a tree read for its listing (`listsTrees`: `show`, `cat-file`) only
 * has to be listed (`git rev-list --objects --all --reflog --indexed-objects`). A tag word must be listed too (its message prints; a listed
 * tag lists its target); one that peels to a commit is read as that history. Types come from one `git cat-file
 * --batch-check` (the word, its full peel, its prefix as a commit), the list from one `rev-list`, once per repository and tool call; undefined
 * when git fails or is over budget (fails closed).
 */
function namedObjects(root: string, words: string[], fsr: RealPaths, listsTrees = false): { revs: string[]; stray?: string } | undefined {
	try {
		fsr.count();
		const prefix = (w: string) => /^((?:[^:{}]|\{[^{}]*\})+):(?!\/)/.exec(w)?.[1] ?? /^(.+?)\^\{[^{}]*\}$/.exec(w)?.[1];
		const input = words.flatMap((w) => [w, `${w}^{}`, `${prefix(w) ?? w}^{commit}`]);
		const lines = gitIn(root, root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], 5000, `${input.join("\n")}\n`).split("\n").slice(0, input.length);
		if (lines.length !== input.length) return undefined;
		const revs: string[] = [];
		let stray: string | undefined;
		let listed: Set<string> | undefined;
		const isListed = (oid: string) => {
			if (!fsr.gitLists.has(`${root}\0objects`)) {
				fsr.count();
				fsr.gitLists.set(`${root}\0objects`, gitIn(root, root, ["rev-list", "--objects", "--no-object-names", "--all", "--reflog", "--indexed-objects"], 30_000).split("\n"));
			}
			listed ??= new Set(fsr.gitLists.get(`${root}\0objects`));
			return listed.has(oid);
		};
		// The blobs and trees a commit's tree or the index holds as a path: a ref that names a blob or tree itself (`git tag t <blob>`) lists it too, but
		// its path is unknown (#75 comment item 2). The commits come from one `rev-list`, their objects from a second one on stdin.
		let pathListed: Set<string> | undefined;
		const atPath = (oid: string) => {
			if (!fsr.gitLists.has(`${root}\0pathobjects`)) {
				fsr.count();
				// A notes commit's tree holds any blob under a name of its own (`git notes add -C <blob>`), so notes are no path (#79 review I5).
				const notes = gitIn(root, root, ["for-each-ref", "--format=%(refname)", "refs/notes/"]).split("\n").filter(Boolean);
				const skip = new Set(notes.flatMap((n) => [...gitIn(root, root, ["rev-list", n], 30_000).split("\n"), ...gitIn(root, root, ["reflog", "show", "--format=%H", n], 30_000).split("\n")]));
				const commits = gitIn(root, root, ["rev-list", "--all", "--reflog"], 30_000).split("\n").filter((c) => !skip.has(c)).join("\n");
				fsr.gitLists.set(`${root}\0pathobjects`, gitIn(root, root, ["rev-list", "--objects", "--no-object-names", "--indexed-objects", "--stdin"], 30_000, commits).split("\n"));
			}
			pathListed ??= new Set(fsr.gitLists.get(`${root}\0pathobjects`));
			return pathListed.has(oid);
		};
		words.forEach((w, i) => {
			const [oid, type] = lines[3 * i].split(" ");
			const peeledType = lines[3 * i + 1].split(" ")[1];
			const pfx = prefix(w);
			if (type === "blob" || type === "tree") {
				if (pfx && lines[3 * i + 2].split(" ")[1] === "commit") return void revs.push(pfx);
				// A tree's listing holds names only (`git show`, `cat-file`); any other reader prints the files in it.
				if (type === "tree" && listsTrees ? !isListed(oid) : !atPath(oid)) stray ??= `${w} (a ${type} that no commit or the index lists as a path)`;
			} else if (type === "tag") {
				if (!isListed(oid)) stray ??= `${w} (a tag that no ref or reflog lists)`;
				else if (peeledType === "commit") revs.push(w);
				// A tag of a blob or tree names it by itself too (#75).
				else if (peeledType === "tree" && listsTrees ? false : !atPath(lines[3 * i + 1].split(" ")[0])) stray ??= `${w} (a tag of a ${peeledType} that no commit or the index lists as a path)`;
			} else revs.push(w);
		});
		return { revs, stray };
	} catch {
		return undefined;
	}
}

/**
 * Whether `command` moves or turns off git's replace refs (`GIT_REPLACE_REF_BASE` as an assignment, `export`, `env`..., `-c core.useReplaceRefs`) and one of
 * `segments` is a git history reader: the refs are then somewhere `replaceRefs` does not look (#84 B). Quotes and backslashes are removed first.
 */
export function replaceRefsMoved(command: string, segments: string[][]): boolean {
	if (!/GIT_REPLACE_REF_BASE|core\.usereplacerefs/i.test(command.replace(/['"\\]/g, ""))) return false;
	return segments.some((w) => {
		const ci = commandIndex(w);
		return commandName(w[ci] ?? "") === "git" && GIT_HISTORY.has(w[subcommand(w, ci + 1, GIT_VALUE_OPTS)] ?? "");
	});
}

/** Whether repository `root` has a `refs/replace/*` ref (loose or packed). A failure to tell counts as yes (fails closed). */
function replaceRefs(root: string): boolean {
	try {
		const git = join(root, ".git");
		if (!lstatSafe(git)?.isDirectory()) return gitIn(root, root, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"]).trim() !== "";
		// A reftable repository keeps no loose or packed refs to read: the state is unknown (#84 C).
		if (existsSync(join(git, "reftable")) || /^\s*refstorage\s*=\s*reftable/im.test(readRegularFile(join(git, "config")))) return true;
		const loose = join(git, "refs", "replace");
		if (existsSync(loose) && readdirSync(loose).length) return true;
		const packed = join(git, "packed-refs");
		return existsSync(packed) && readRegularFile(packed).includes(" refs/replace/");
	} catch {
		return true;
	}
}

/**
 * Where `git grep` ends its revisions and starts its pathspecs, as git reads its arguments (builtin/grep.c): options run to the first word
 * that is no option, or to a `--`; option values (`-e X`, `-f F`, `--max-depth N`, `-A N`, `-OX`, and the `=` forms) go with their option, so `-e --` is a pattern;
 * a `--` before any pattern is skipped, and the next word is the pattern; after it the words are revisions up to the next `--`. The index in `args`
 * of that `--`, -1 for none; undefined when the reading is not sure (an option that may take a value and is not known, an abbreviated long option).
 */
function grepSeparator(args: string[]): number | undefined {
	const valued = ["--regexp", "--file", "--max-depth", "--after-context", "--before-context", "--context", "--max-count", "--threads"];
	// `(`, `)` and the expression words are options too (git keeps parsing after them), and `-f F` may add no pattern (an empty file): not sure.
	if (args.some((a) => ["(", ")", "--and", "--or", "--not"].includes(a))) return undefined;
	let [i, patterns] = [0, false];
	for (; i < args.length && args[i] !== "--" && args[i].startsWith("-") && args[i] !== "-"; i++) {
		const w = args[i];
		if (w.startsWith("--")) {
			const name = w.split("=")[0];
			if (name === "--file") return undefined;
			if (valued.includes(name)) {
				if (!w.includes("=")) i++;
				patterns ||= name === "--regexp" || name === "--file";
			} else if (name.length > 2 && valued.some((v) => v.startsWith(name))) return undefined;
			continue;
		}
		for (let k = 1; k < w.length; k++) {
			if ("efABCm".includes(w[k])) {
				if (w[k] === "f") return undefined;
				patterns ||= w[k] === "e";
				if (k + 1 >= w.length) i++;
				break;
			}
			if (w[k] === "O") break; // its pager is the rest of the word
			if (!`${SEARCH_OPTS.git.flags}()rU`.includes(w[k])) return undefined;
		}
	}
	if (i < args.length && args[i] === "--" && !patterns) i += 2; // skipped, then the pattern
	else if (i < args.length && args[i] !== "--" && !patterns) i++; // the pattern
	return args.indexOf("--", i);
}

/**
 * For crew roles (#53): the first credential file (`isCredentialName`, not a template) that git tracks in the repository (`gitFiles`,
 * submodules included, listed once per call on `fsr`), or that any commit added on any ref or reflog (#55) or in a named revision none
 * reaches (`FETCH_HEAD`, #58), and that `git diff`, `show`, `log`, `whatchanged`, `diff-tree`, `diff-index`,
 * `diff-files`, `format-patch --stdout`, `stash`, `cat-file`, plain `grep`, `archive`, `bundle create` or `fast-export` (#65) may print (`gitPrintsContent`). A pathspec that names none of
 * them leaves it out: the words after `--`; else, when every option takes no value (`GIT_FLAG`), the first word that exists on disk and
 * every word after it (git refuses a word that is both a path and a revision). One with `:` magic, a glob or `\` leaves nothing out, and
 * none does after a `cd` (`moved`). A `<rev>:<path>` word (plain revision) of `show` or `cat-file` prints only that blob; any other word
 * with `:` (`:/text`, `:0:path`, `@{...}`) is read as a revision whose content counts, whatever the pathspec; for every subcommand a credential
 * name after `<rev>:`, `:` or `:<n>:` counts (#58). A plain `git diff [--cached]` whose credential files did not change prints none of them:
 * one more git call checks that, within the resolver's budget; `--cached` also counts a staged deletion (#58). `unchecked` when git cannot
 * list the files or is pointed at another repository (`gitWorkDir`).
 */
function gitHistoryCredential(cwd: string, words: string[], ci: number, gi: number, fsr: RealPaths, moved = false): string | undefined {
	const [sub, args] = [words[gi], words.slice(gi + 1)];
	// `git grep` has its own separator (`grepSeparator`); `undefined` is a parse that is not sure: no pathspec leaves anything out.
	const dsep = sub === "grep" ? grepSeparator(args) : args.indexOf("--");
	const dd = dsep ?? -1;
	const before = dd < 0 ? args : args.slice(0, dd);
	// Only `<rev>:<path>` is one blob; `:/text`, `:0:path`, `rev@{date 10:00}` (no `:` outside braces) are not, or name the path elsewhere (#53 review R3).
	// Split at the first `:` outside `{...}`, as git does (`stash@{0}:src/a.ts`); nested braces fail closed (#53 re-review N4).
	const blobPath = (o: string) => {
		const m = /^(?:[^:{}]|\{[^{}]*\})+:(?!\/)/.exec(o);
		return m ? o.slice(m[0].length) : undefined;
	};
	const colon = sub === "show" || sub === "cat-file" ? before.filter((o) => !o.startsWith("-") && o.includes(":")) : [];
	const blob = colon.map(blobPath).find((p) => p !== undefined && (isCredentialName(p) || GLOB_CHARS.test(p)));
	if (blob !== undefined) return blob; // `git show HEAD:.env` prints that blob in any format
	// For every subcommand, a credential name after `<rev>:` or an index's `:` / `:<n>:` (`git diff HEAD:.env x`, `git show :.env`, #58).
	const named = before.filter((o) => !o.startsWith("-")).map((o) => blobPath(o) ?? /^:(?:[0-3]:)?(?!\/)(.+)$/.exec(o)?.[1]).find((p) => p !== undefined && isCredentialName(p));
	if (named !== undefined) return named;
	const unclear = colon.some((o) => blobPath(o) === undefined); // a pathspec does not limit such an object (`git show :0:.env -- src`)
	if ((sub === "diff" && args.includes("--no-index")) || !gitPrintsContent(sub, args)) return undefined;
	const dir = gitWorkDir(cwd, words, ci, gi);
	if (dir === undefined) return "unchecked";
	if (sub === "archive" && args.some((a) => a.startsWith("--rem"))) return "unchecked"; // another repository's tree, which is not read here
	const root = gitRoot(dir);
	if (!root) return undefined; // no repository: git prints nothing
	// A replace ref (`git replace <tracked blob> <dangling .env blob>`) makes every reader print another object in place of one: nothing here can be trusted (#83 gap 3).
	// Read from the files, with no git call, when `.git` is a folder; a `.git` file (a linked work tree) asks git, and a failure counts.
	if (replaceRefs(root)) return "unchecked";
	// `git archive --add-file <path>` (any unambiguous start of the option) packs a work-tree file: a credential file, or a link to one, is refused (#75 item 2).
	if (sub === "archive") {
		const added = args.flatMap((a, i) => (/^--a(d(d(-(f(i(le?)?)?)?)?)?)?(=|$)/.test(a) && "--add-file".startsWith(a.split("=")[0]) ? [a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[i + 1] ?? ""] : []));
		for (const p of added) {
			const real = fsr.real(resolve(dir, p));
			if ([p, real].some((x) => isCredentialName(x.replace(/\\/g, "/")) && !isEnvTemplate(dir, relative(dir, resolve(dir, p)).replace(/\\/g, "/"), real === resolve(dir, p)))) return p;
		}
	}
	const files = trackedFiles(fsr, root);
	if (!files) return "unchecked";
	let ops = before.filter((a) => !a.startsWith("-") || a === "-");
	let flagsOnly = before.every((a) => !a.startsWith("-") || a === "-" || GIT_FLAG.test(a));
	if (sub === "grep") {
		const sa = searchArgs(["grep", ...before], "git"); // its options read with their values; the pattern is no path
		[ops, flagsOnly] = [sa.given ? sa.operands : sa.operands.slice(1), !sa.unknown];
	}
	if (sub === "cat-file" && /^(blob|tree|commit|tag)$/.test(ops[0] ?? "")) ops = ops.slice(1); // `git cat-file blob HEAD:src/a.ts`
	if (sub === "bundle") ops = ops.slice(2); // `bundle create <file> <revs>`
	if (sub === "show" || sub === "cat-file") {
		const blobs = ops.filter((o) => blobPath(o) !== undefined);
		// Only blobs that are no credential file; but a `<tree>:<path>` whose tree no commit holds can relabel a dangling `.env` blob (#79 review C5).
		if (!unclear && blobs.length && blobs.length === ops.length) {
			const named = namedObjects(root, blobs, fsr, true);
			return named ? named.stray : "unchecked";
		}
		ops = ops.filter((o) => blobPath(o) === undefined);
	}
	// After a `cd` the words are read from another folder (#53 review R10), and an unclear object ignores them: no pathspec leaves anything out.
	if (moved || unclear || dsep === undefined || sub === "bundle") flagsOnly = false; // `bundle create <file> <revs>`: no pathspec
	// An empty pathspec after `--` limits nothing (`git grep x --` searches the whole tree): no specs, and no word before `--` is one.
	let specs: string[] | undefined = dd >= 0 && !moved && !unclear && dd < args.length - 1 ? args.slice(dd + 1) : undefined;
	let revs = ops;
	const first = !specs && flagsOnly && dd < 0 ? ops.findIndex((o) => existsSync(resolve(dir, o))) : -1;
	if (first >= 0) [specs, revs] = [ops.slice(first), ops.slice(0, first)];
	// An absolute pathspec or one with `..` also by real path (a link to the repository, `link/src/..`); the root or a folder above it, or a link that cannot be resolved, is the whole tree.
	const norm = specs?.flatMap((p) => {
		if (/^:|[*?[\\]/.test(p)) return [""];
		const real = isAbsolute(p) || p.split(SEP).includes("..") ? physicalTarget(dir, p, fsr) : undefined;
		if (real !== undefined && ([...fsr.unresolved].some((l) => real === l || real.startsWith(l + sep)) || (isAbsolute(p) && !existsSync(real)))) return [""]; // a path that is not there may be one git reads another way
		return [[root, resolve(dir, p)], ...(real === undefined ? [] : [[fsr.real(root), real]])].flatMap(([r, t]) => {
			const [down, up] = [relative(r, t), relative(t, r)];
			if (!up.startsWith("..") && !isAbsolute(up)) return [""]; // `t` is `r`, or holds it
			return down.startsWith("..") || isAbsolute(down) ? [] : [down.replace(/\\/g, "/").toLowerCase()];
		});
	});
	// History may hold a credential file deleted since (#55): unless the command reads only the work tree and index (a plain `git diff`
	// or `git grep`), one `git log --all --diff-filter=D` per repository and tool call, within the budget; on error it counts.
	const history = !((sub === "diff" || sub === "grep") && !revs.length);
	// Each list once per tool call, within the budget; on an error it counts (`unchecked`).
	const fromLog = (key: string, range: string[]) => {
		if (!fsr.gitLists.has(key)) {
			let names: string[] | undefined;
			try {
				fsr.count();
				// Pinned against the config (review 2 N4): root commits shown, renames (not copies) found, each merge against each parent.
				names = historyCredentials(gitIn(root, root, ["-c", "log.showSignature=false", "-c", "log.showRoot=true", "-c", "diff.renames=true", "log", "--ignore-missing", ...range, "--diff-merges=separate",
					"--diff-filter=ACR", "--name-status", "--no-relative", "--format=", "-z", "--no-show-signature", "--no-textconv", "--no-ext-diff", "--"], 30_000));
			} catch {
				names = undefined;
			}
			fsr.gitLists.set(key, names);
		}
		return fsr.gitLists.get(key);
	};
	// History may hold a credential file deleted since or on another ref (#55): one `git log --all --reflog` per repository; and a named
	// revision no ref or reflog reaches (`FETCH_HEAD`, a dangling commit) adds its own history (#58; a word that is no revision is skipped).
	// Revisions from stdin or alternates cannot be read (fails closed).
	const all = history ? fromLog(`${root}\0deleted`, ["--all", "--reflog"]) : [];
	// A blob or tree word is part of a commit's tree (`FETCH_HEAD:dir`, `FETCH_HEAD^{tree}`: that commit's history counts), or a bare object no ref,
	// reflog, commit or the index lists (a `.env` from `git hash-object -w`, a dangling commit's tree): refused (#66 item 1).
	const objects = history && revs.length ? namedObjects(root, revs, fsr, sub === "show" || sub === "cat-file") : { revs: [] as string[], stray: undefined };
	const beyond = history && revs.length && objects ? fromLog(`${root}\0named\0${objects.revs.join("\0")}`, [...objects.revs, "--not", "--all", "--reflog"]) : [];
	if (objects?.stray) return objects.stray;
	if (!all || !beyond || !objects || (history && args.some((a) => a === "--stdin" || a === "--alternate-refs"))) return "unchecked";
	const deleted = [...all, ...beyond];
	const inSpec = (f: string) => !norm || norm.some((s) => s === "" || f.toLowerCase() === s || f.toLowerCase().startsWith(`${s}/`) || (f.endsWith("/") && s.startsWith(f.toLowerCase())));
	// History names are credential files already.
	let hits = [...files, ...deleted].filter((f) => (f.endsWith("/") || (isCredentialName(f) && !isEnvTemplate(root, f, true)) || deleted.includes(f)) && inSpec(f));
	// A plain `git diff` or `git diff --cached` prints only what changed: one more git call, if the budget allows it. `--cached` also prints
	// a staged deletion (`git rm --cached .env`), which no listing holds: every changed name is read, and a credential name counts (#58).
	// A file in a submodule (a folder with its own `.git` below the root) is kept: the superproject's diff-files does not see it.
	const inSubmodule = (f: string) => f.split("/").slice(0, -1).some((_, n, a) => existsSync(join(root, ...a.slice(0, n + 1), ".git")));
	const cached = args.includes("--cached") || args.includes("--staged");
	if (sub === "diff" && !revs.length && (hits.length || cached) && !hits.some((f) => f.endsWith("/") || inSubmodule(f))) {
		try {
			fsr.count();
			const index = (base: string) => gitIn(root, root, ["diff-index", "--cached", "--name-only", "-z", base, "--"]);
			let out: string;
			if (!cached) out = gitIn(root, root, ["diff-files", "--name-only", "-z", "--", ...hits.map((f) => `:(literal)${f}`)]);
			else {
				try {
					out = index("HEAD");
				} catch (e) {
					// No commit yet (HEAD unborn: `rev-parse --verify -q` exits 1): the index against the empty tree (#64 review M2); any other error counts.
					fsr.count();
					let unborn = false;
					try {
						gitIn(root, root, ["rev-parse", "--verify", "-q", "HEAD"]);
					} catch (r) {
						unborn = (r as { status?: number }).status === 1;
					}
					if (!unborn) throw e;
					out = index(gitIn(root, root, ["hash-object", "-t", "tree", "--stdin"]).trim());
				}
			}
			hits = out.split("\0").filter((f) => hits.includes(f) || (cached && credential(f) && inSpec(f)));
		} catch {
			if (cached) return "unchecked"; // a staged deletion cannot be ruled out (over the budget, or git failed); else every hit stays
		}
	}
	const f = hits[0];
	// `cat-file --batch` and `--batch-command` print any object, a blob no ref lists too, for names from stdin (#66 item 1): not bounded (fails closed).
	// `--ba` is any start of them (git takes one); `--batch-check` and `--batch-all-objects` print no content.
	if (f === undefined && sub === "cat-file" && args.some((a) => a.startsWith("--ba") && !/^--batch-(check|all-objects)(=|$)/.test(a))) return "unchecked";
	return f === undefined ? undefined : f.endsWith("/") ? "unchecked" : reportedName(cwd, join(root, f), fsr);
}

/**
 * Where `words` (globs expanded), resolved from `cwd` through every symlink (`fsr`), lead: `environ` when one is a process's environment
 * file (a link in the project, `x -> /proc/self/environ`, is not in the text); `unresolved` for a link that cannot be resolved (dangling,
 * a loop); `unchecked` for a glob too large to expand or a resolver over its budget. The gate treats any of them as an environment reader (#43).
 */
export function environFileLink(cwd: string, words: string[], fsr = new RealPaths()): "environ" | "unresolved" | "unchecked" | undefined {
	let found: "unresolved" | undefined;
	try {
		for (const v of words.flatMap(wordValues)) {
			for (const p of GLOB_CHARS.test(v) ? globPaths(cwd, v, fsr) : [v]) {
				const real = physicalTarget(cwd, p, fsr); // a `..` after a link goes to the parent of the link's target
				if (mayBeEnvironFile(real.replace(/\\/g, "/"))) return "environ";
				if ([...fsr.unresolved].some((l) => real === l || real.startsWith(l + sep))) found = "unresolved";
			}
		}
	} catch {
		return "unchecked"; // too many matches, or over the resolver's budget
	}
	return found;
}

/**
 * Whether a `cd` target (a shell word, quotes removed) is the project root itself: Claude Code's `cd "<project>" &&`. Not a subfolder,
 * which may hold a planted git repository whose config runs a program at `git status` (`core.fsmonitor`). The word is `.`, `./`, or `cwd`
 * as given; on win32 also with `\` and `/` swapped, the drive letter in either case, or as git-bash's `/c/...`; or, on the OS the gate runs
 * on, an absolute path to a folder that exists whose real path (`realpathSync.native`: links, an 8.3 name) is `cwd`'s (#64). A word with `@`,
 * a leading `~` (bash expands it only there; `FURKAN~1` is literal) or `-`, `file:`, a glob or brace, `$`, a character outside printable ASCII, a `..` segment, or a segment that ends in a
 * dot or space never is (bash, Pi and Windows each read those their own way).
 */
function isProjectRoot(cwd: string, target: string, platform: NodeJS.Platform): boolean {
	if (target === "." || target === "./") return true;
	if (/[@$*?[\]{}]|file:|^[-~]|[^\x20-\x7e]|(^|[\\/])\.\.([\\/]|$)|[. ]([\\/]|$)/i.test(target)) return false;
	// Only the drive letter in any case: NTFS can make a folder case-sensitive, so the rest must match as given.
	const win = (p: string) => p.replace(/\\/g, "/").replace(/^\/([a-z])(?=\/|$)/i, "$1:").replace(/^[a-z]:/i, (d) => d.toLowerCase());
	if (platform === "win32" ? win(target) === win(cwd) : target === cwd) return true;
	// Another absolute spelling of the same folder, as the OS names both (#64): Windows' 8.3 `FURKAN~1` for the long name, a link above it.
	// Only an absolute word (bash looks a relative one up in CDPATH), and only on the OS the gate runs on (`canonicalPath` reads its disk).
	if (platform !== process.platform || !(platform === "win32" ? win32 : posix).isAbsolute(target)) return false;
	try {
		const real = canonicalPath(cwd);
		if (realpathSync.native(target) !== real) return false; // a folder that exists
		// Only a link above the project (its parent folder's: `/home/link/proj`) or an 8.3 name, not a link the worker can write that leads to the
		// project itself (`<project>/self`, `/tmp/l/root`): a background process could repoint it between this check and bash's `cd` (#66 item 5).
		const { root } = parse(target);
		let cur = root;
		for (const seg of target.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
			cur = join(cur, seg);
			if (!lstatSafe(cur)?.isSymbolicLink()) continue;
			const to = realpathSync.native(cur);
			if (to === real || !isUnder(real, to)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * `command` with quoted text as `_`: single quotes keep everything literal; inside double quotes only `$`, backticks and `\` are not,
 * and the callers refuse those first (`readOnlyParts` for bash, SHELL_SYNTAX on the whole command otherwise).
 */
function blankQuoted(command: string): string {
	let out = "";
	let quote = "";
	for (const c of command) {
		if (quote && c !== quote) {
			out += "_".repeat(c.length); // one `_` for each UTF-16 unit, so a position in the result is the same position in `command`
			continue;
		}
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === "'" || c === '"') quote = c;
		out += c;
	}
	return out;
}

/** A command's parts at `&&`, `||`, `;` and `|` outside quotes; undefined for an empty part, `&`, `|&`, an open quote or other syntax. */
export function readOnlyParts(command: string): string[] | undefined {
	const parts: string[] = [];
	let cur = "";
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		// `$`, backticks and `\` are rejected inside double quotes too, where they still work; single quotes keep everything literal. A `cd`
		// target in double quotes may hold a `\` that bash keeps (not before `$`, a backtick, `"`, `\` or a newline): `cd "C:\Users\x"` (#64).
		// In any part, bash keeps a `\` in double quotes before a regex operator too: `grep "a\|b"` (crew#338). Not before a letter, a `.` or a
		// path separator: on Windows a kept `\` there is a path separator (`cat "sub\.env"`).
		const literalBackslash = c === "\\" && quote === '"' && (/^\s*cd\s+"[^"]*$/.test(cur) ? !/["\\$`\r\n]/.test(command[i + 1] ?? "\n") : /^[|(){}+?]$/.test(command[i + 1] ?? ""));
		if (quote !== "'" && /[\r\n`$\\]/.test(c) && !literalBackslash) return undefined;
		if (!quote && /[<>(){}]/.test(c)) return undefined;
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === "'" || c === '"') quote = c;
		else if (";|&".includes(c)) {
			const op = c !== ";" && command[i + 1] === c ? c + c : c;
			if (op === "&" || command[i + op.length] === "&") return undefined; // a background job, `|&`, `;&`
			parts.push(cur);
			cur = "";
			i += op.length - 1;
			continue;
		}
		cur += c;
	}
	parts.push(cur);
	return quote || parts.some((p) => !p.trim()) ? undefined : parts;
}

const JQ_RUNS = /^(--from-file|--library-path)$|(?<![.\w"$])env\b(?!")|\b(import|include|modulemeta)\b|\$(ENV|__prog)/i; // `env` the builtin, not a field `.env` or a string "env" (#88)

/** True only for a single, plainly read-only command with no shell syntax or writing options. */
function isSingleReadOnly(command: string): boolean {
	if (SHELL_SYNTAX.test(blankQuoted(command))) return false;
	// `printf -v NAME` sets a shell variable that later parts use (`printf -v PATH bin; ls` runs ./bin/ls). The other READ_ONLY
	// commands change no shell state, and a part that starts with `NAME=value` or a builtin such as `export` never matches READ_ONLY.
	if (/^\s*printf\s/.test(command) && shellWords(command).some((w) => /^-[^-]*v/.test(w))) return false;
	// `rg -z` (`--search-zip`, or `z` among short flags) runs a decompressor program on each file.
	if (/^\s*rg\s/.test(command) && shellWords(command).some((w) => w === "--search-zip" || /^-[^-]*z/.test(w))) return false;
	// Also with quotes dropped, as the program gets it: `git diff '--output=package.json'` writes the file.
	const writes = (c: string) => WRITING_OPTIONS.test(c) || (RUNS_C.test(c) && !C_IS_FORMAT.test(command)) || abbreviatesRunsProgram(c);
	if ([command, shellWords(command).join(" ")].some(writes)) return false;
	if (/^\s*xxd\s/.test(command) && xxdWrites(shellWords(command).slice(1))) return false;
	// sort writes (`-o`, `--output`), runs a program (`--compress-program`) and takes long options by any start: only plain flags and a
	// key or separator, attached or as the next word, are read-only (#49).
	if (/^\s*sort(\s|$)/.test(command) && sortRuns(shellWords(command).slice(1))) return false;
	// jq (#86) reads the files it is given; its program may read more: a program file, a module, `env`/`$ENV`.
	if (/^\s*jq(\s|$)/.test(command) && shellWords(command).some((w) => JQ_RUNS.test(w) || /^-[^-]*[fL]/.test(w))) return false;
	if (/^\s*git\s+branch\b/.test(command)) return GIT_BRANCH_LIST.test(command);
	if (/^\s*git\s+remote\b/.test(command)) return GIT_REMOTE_LIST.test(command);
	// The only sed that is read-only: `sed -n <N[,M]>p [files]`, which prints lines and can write or run nothing (crew#338). Its file words get `cat`'s checks (READS_FILES).
	if (/^\s*sed(\s|$)/.test(command)) return sedPrintsLines(shellWords(command).slice(1));
	return READ_ONLY.test(command);
}

/** Whether sort's words hold an option that is not a plain flag or a `-k`/`-t` value (attached, or the next word when it starts with no `-`). */
const sortRuns = (args: string[]) =>
	args.some((w, k) => w.startsWith("-") && !/^-([bdfghiMmnRrsuVz]+|k[\w.,]+|t.)$/.test(w) && !(/^-[kt]$/.test(w) && /^[^-]/.test(args[k + 1] ?? "")));

/**
 * Whether xxd's words revert (`-r`) or name a second file, which xxd writes. xxd reads `--x` as `-x` and an option by its start
 * (`-revert`), and stops reading options at the first file: every word after it is a file too. A value option's value is skipped.
 */
function xxdWrites(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") return args.length - i - 1 > 1;
		if (a === "-" || !a.startsWith("-")) return args.length - i > 1;
		if (/^--?r/i.test(a)) return true; // also `-R` (colour, takes a value): refused rather than parsed
		if (/^--?(c|cols|g|groupsize|l|len|n|name|s|seek)$/.test(a)) i++; // `-o` never gets here: WRITING_OPTIONS refuses it
	}
	return false;
}

/**
 * CI allowlist: crew sets CREW_ALLOWED_COMMANDS to a JSON array of the product's own commands
 * (product-pack.yml `commands.*`), and CREW_GRANTED_COMMANDS to the commands a person granted.
 * Anything else (absent, bad JSON, a non-string item) = an empty list.
 */
export function parseAllowedCommands(raw: string | undefined): string[] {
	try {
		const list: unknown = JSON.parse(raw ?? "");
		if (!Array.isArray(list) || !list.every((c) => typeof c === "string")) return [];
		return list.map((c) => c.trim()).filter(Boolean);
	} catch {
		return [];
	}
}

/** An extra argument after an allowed command: letters, digits and _ . , : = / + - only (no quotes, $, %, @, globs, operators). */
const PLAIN_ARG = /^[\w.,:=/+-]+$/;

/**
 * True when `command` (trimmed) is exactly an allowed command, or an allowed command followed by
 * whitespace-separated plain arguments (`npm test -- tests/a.test.ts`). The allowed string itself
 * may hold shell syntax (it came from the pack); the extra arguments may not.
 */
export function isAllowedCommand(command: string, allowed: string[]): boolean {
	const cmd = command.trim();
	return allowed.some((a) => {
		if (cmd === a) return true;
		if (!cmd.startsWith(a) || !/^[ \t]/.test(cmd.slice(a.length))) return false;
		return cmd.slice(a.length).trim().split(/[ \t]+/).every((w) => PLAIN_ARG.test(w));
	});
}

/** Used when a project has no risk-map.yml: sensible Tier 2 defaults instead of no protection. */
export const DEFAULT_TIER2 = [
	"risk-map.yml",
	".env*",
	"**/.env*",
	".pi/**",
	".github/**",
	"package.json",
	"**/package.json",
	// A planted `registry=` with `_authToken=${VAR}` sends that variable to the worker's server at the next npm call.
	".npmrc",
	"**/.npmrc",
	// A `.gitattributes` picks the `filter`, `diff` and `textconv` drivers git runs as programs at checkout, add or diff (and `ident`, `eol` rewrite files).
	"**/.gitattributes",
	"migrations/**",
	"supabase/migrations/**",
	"**/auth/**",
	"**/payments/**",
	"**/billing/**",
	"**/product-pack.yml",
];
/**
 * Always Tier 2, even if a risk-map.yml leaves them out: the gate's own rules, and product-pack.yml,
 * whose `commands` become the CI allowlist (an agent must not widen it for a later run).
 */
const ALWAYS_TIER2 = ["risk-map.yml", ".pi/**", "**/product-pack.yml"];

/** A glob token: `**` any text, `*` any text but `/`, `?` one character but `/`, a `[...]` class, or one literal character. */
type GlobToken = { skip: true } | { any: true } | { star: true } | { one: true } | { cls: RegExp } | { ch: string };

/**
 * Matches a glob, case-insensitive, in time linear in glob x path: a set of positions moves along the path, so nothing
 * backtracks and no glob can stall the gate. Tier 2 syntax: `**`, `*`, `?`, and `[` as a literal. `**\/` at the start or after a `/`
 * is zero or more whole folders, so `**\/.env*` matches `.env` and `a/.env.local`, not `process.env` (#49). `classes`: `[...]` is a
 * character class, as bash reads it.
 */
export function globMatcher(glob: string, classes = false): { test(path: string): boolean } {
	const toks: GlobToken[] = [];
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		const close = classes && c === "[" ? glob.indexOf("]", i + 2) : -1;
		if (c === "*" && glob[i + 1] === "*") {
			const start = i === 0 || glob[i - 1] === "/";
			while (glob[i + 1] === "*") i++;
			// `**\/` as a whole segment: any text and its `/`, or nothing; `skip` matches no character and leads past both (skipStars).
			if (start && glob[i + 1] === "/") toks.push({ skip: true });
			toks.push({ any: true });
		} else if (c === "*") toks.push({ star: true });
		else if (c === "?") toks.push({ one: true });
		else if (close > 0) {
			toks.push({ cls: new RegExp(`[${glob.slice(i + 1, close).replace(/^[!^]/, "^").replace(/\\/g, "\\\\")}]`, "i") });
			i = close;
		} else toks.push({ ch: c.toLowerCase() });
	}
	const n = toks.length;
	// A position before `*` or `**` is also a position after it (either may match nothing).
	// Generic, so the caller's array type comes back unchanged (TypeScript 5.7+ types `new Uint8Array(n)` as Uint8Array<ArrayBuffer>).
	const skipStars = <T extends Uint8Array>(at: T): T => {
		for (let i = 0; i < n; i++) {
			const t = toks[i];
			if (at[i] && ("any" in t || "star" in t)) at[i + 1] = 1;
			if (at[i] && "skip" in t) at[i + 1] = at[i + 3] = 1;
		}
		return at;
	};
	return {
		test(path: string): boolean {
			let at = new Uint8Array(n + 1);
			at[0] = 1;
			skipStars(at);
			for (const raw of path) {
				const c = raw.toLowerCase();
				const next = new Uint8Array(n + 1);
				for (let i = 0; i < n; i++) {
					if (!at[i]) continue;
					const t = toks[i];
					if ("any" in t) next[i] = 1;
					// Never clear a position another token set: `**\/*.sql` reaches `*` through the `/` that `db/` just matched.
					else if ("star" in t) next[i] ||= c === "/" ? 0 : 1;
					else if ("one" in t) next[i + 1] ||= c === "/" ? 0 : 1;
					else if ("cls" in t) next[i + 1] ||= t.cls.test(raw) ? 1 : 0;
					else if ("ch" in t && t.ch === c) next[i + 1] = 1;
				}
				at = skipStars(next);
				if (!at.includes(1)) return false;
			}
			return at[n] === 1;
		},
	};
}

/**
 * CREW_TIER2_GLOBS: crew's own Tier 2 globs (settings `tier2Paths`), a JSON array of strings. They only add to the list,
 * so a bad entry (not a string, empty, over MAX_GLOB_LENGTH characters) is dropped and the rest still apply, up to
 * MAX_TIER2_GLOBS (crew's own limits); bad JSON or not an array = none. CREW_TIER2_EXCLUDE is parsed the same way.
 */
export const MAX_GLOB_LENGTH = 200;
export const MAX_TIER2_GLOBS = 100;
export function parseTier2Globs(raw: string | undefined): string[] {
	try {
		const list: unknown = JSON.parse(raw ?? "");
		if (!Array.isArray(list)) return [];
		const globs = list.filter((g): g is string => typeof g === "string").map((g) => g.trim());
		return globs.filter((g) => g && g.length <= MAX_GLOB_LENGTH).slice(0, MAX_TIER2_GLOBS);
	} catch {
		return [];
	}
}

/**
 * Crew's changes to the Tier 2 list: `add` (CREW_TIER2_GLOBS) and `exclude` (CREW_TIER2_EXCLUDE, exact DEFAULT_TIER2
 * entries to drop). A plain array is `add` only. `off` (CREW_TIER2_OFF=1, ADR 0009): crew's headless mode, only `add` is Tier 2.
 */
export type Tier2Extra = string[] | { add: string[]; exclude: string[]; off?: boolean };

/**
 * Tier 2 globs from risk-map.yml (items under `tier2:`), or the defaults when there is no map; crew's `add` is added to either.
 * Crew's `exclude` removes exact entries of the defaults only, never ALWAYS_TIER2, and is ignored when there is a map (ADR 0004). Crew's `off`: only `add` (ADR 0009).
 */
export function tier2Globs(cwd: string, extra: Tier2Extra = []): string[] {
	const { add, exclude, off } = Array.isArray(extra) ? { add: extra, exclude: [], off: false } : extra;
	if (off) return [...add];
	const file = join(cwd, "risk-map.yml");
	if (!existsSync(file)) {
		const removed = new Set(exclude.map((g) => g.trim()));
		// `add` comes after the removal, so a glob crew adds back wins: the lists add up.
		return [...DEFAULT_TIER2.filter((g) => ALWAYS_TIER2.includes(g) || !removed.has(g)), ...add];
	}
	const globs: string[] = [...ALWAYS_TIER2, ...add];
	let inTier2 = false;
	for (const line of readRegularFile(file).split(/\r?\n/)) {
		if (/^\S/.test(line)) inTier2 = /^tier2\s*:/.test(line);
		const item = inTier2 ? line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/) : null;
		if (item) globs.push(item[1].trim());
	}
	return globs;
}

/** More file-system calls than this for one crew tool call, and the gate stops and blocks: on Windows each costs 1-3 ms. */
export const FS_BUDGET = 500;

/**
 * Real paths for one gate check. Each folder is listed once and each link resolved once, so a command with thousands of
 * paths in a few folders costs a few calls, not a few per path. `budget`: the most file-system calls; one more throws
 * ("too large to check"), and the caller blocks.
 */
export class RealPaths {
	calls = 0;
	/** Links that could not be resolved (dangling, a loop): `real()` stops at them. */
	readonly unresolved = new Set<string>();
	private lists = new Map<string, { byName: Map<string, Dirent>; folded: Set<string> } | undefined>();
	/** git's file listings, once per repository and kind for each tool call (#53 review M4). */
	readonly gitLists = new Map<string, string[] | undefined>();
	/** Set while a Pi tool's path is checked: that path is one path, never a glob or a brace word (#67). */
	literal = false;
	/**
	 * Set for a bash command that does not change how bash globs (`bashSkipsDotfiles`): `*`, `?` and `[...]` then match no name that starts with a
	 * dot, as bash does without `dotglob` (#66 item 2). Off by default and for PowerShell, which lists a dotfile for `*`: the gate matches it.
	 */
	skipDotfiles = false;
	/** `git check-ignore` verdicts with case (`ignoredWithCase`) by repository and path, and the paths each repository's next call will ask about too. */
	readonly caseVerdicts = new Map<string, boolean>();
	readonly caseWanted = new Map<string, string[]>();
	private canon = new Map<string, string>();

	/** `canonicalPath(p)`, once per path for this tool call. */
	canonical(p: string): string {
		if (!this.canon.has(p)) this.canon.set(p, canonicalPath(p));
		return this.canon.get(p)!;
	}
	private steps = new Map<string, string | undefined>();
	readonly budget: number;
	/** The OS whose name rules apply (a test can ask for darwin or win32 rules on Linux). */
	readonly platform: NodeJS.Platform;
	constructor(budget = Infinity, platform: NodeJS.Platform = process.platform) {
		this.budget = budget;
		this.platform = platform;
	}

	/** Real target of absolute `abs`: follows symlinks/junctions, also for a path that does not exist yet (deepest existing folder, then the rest). */
	real(abs: string): string {
		const { root } = parse(abs);
		const parts = abs.slice(root.length).split(sep).filter(Boolean);
		let cur = root;
		for (let i = 0; i < parts.length; i++) {
			const key = join(cur, parts[i]);
			if (!this.steps.has(key)) this.steps.set(key, this.step(cur, parts[i], key));
			const next = this.steps.get(key);
			if (next === undefined) return join(cur, ...parts.slice(i));
			cur = next;
		}
		return cur;
	}

	/** The names in folder `dir`, or undefined when it cannot be listed (not a folder, gone, no permission). */
	names(dir: string): string[] | undefined {
		return this.entries(dir)?.map((d) => d.name);
	}

	/** The entries of folder `dir`, or undefined when it cannot be listed; one counted listing per folder, shared with `names`. */
	entries(dir: string): Dirent[] | undefined {
		const list = this.list(dir);
		return list && [...list.byName.values()];
	}

	/** One more file-system or git call; over the budget it throws. */
	count(): void {
		if (++this.calls > this.budget) throw new Error(`too large to check: more than ${this.budget} file-system calls`);
	}

	private list(dir: string) {
		if (!this.lists.has(dir)) {
			this.count();
			let entries: Dirent[] | undefined;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				entries = undefined; // cannot be listed: step() then asks realpath for each name instead
			}
			this.lists.set(dir, entries && { byName: new Map(entries.map((d) => [d.name, d])), folded: new Set(entries.map((d) => d.name.toLowerCase())) });
		}
		return this.lists.get(dir);
	}

	private realpath(p: string): string | undefined {
		this.count();
		try {
			return realpathSync.native(p);
		} catch {
			return undefined; // does not exist, or a dangling link: the path ends here
		}
	}

	/** Real path of `name` in real folder `dir` (`key` = both joined), or undefined when it does not exist. */
	private step(dir: string, name: string, key: string): string | undefined {
		const list = this.list(dir);
		if (!list) return this.realpath(key);
		const entry = list.byName.get(name);
		// A link, a junction (listed as a link on Windows) or anything unusual: ask where it really points.
		if (entry?.isSymbolicLink()) {
			const real = this.realpath(key);
			if (real === undefined) this.unresolved.add(key);
			return real;
		}
		if (entry) return entry.isDirectory() || entry.isFile() ? key : this.realpath(key);
		if (this.platform === "linux") return undefined;
		// Elsewhere the OS may open a name the folder lists differently: another case, another Unicode normalization (APFS),
		// another case folding (NTFS), or a Windows alias (8.3 `FURKAN~1`, trailing dots and spaces, `:streams`). Only for printable
		// ASCII does toLowerCase fold exactly as NTFS and APFS do, so only then may an unlisted name count as not existing.
		const plainAscii = /^[\x20-\x7e]*$/.test(name) && !/~|[. ]$|:/.test(name);
		return plainAscii && !list.folded.has(name.toLowerCase()) ? undefined : this.realpath(key);
	}
}

/** Windows shell drive paths (`/c/x`, `/mnt/c/x`, `/cygdrive/c/x`) as `C:\x` when `win`; any other path as it is. */
export function shellDrivePath(p: string, win: boolean): string {
	if (win && p.startsWith("/") && !p.startsWith("//") && !p.includes("\\")) {
		const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (m) return `${m[1].toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}`;
	}
	return p;
}

/**
 * The path Pi's edit/write tools really use. Mirrors Pi 1.4.0 and 1.5.0 `normalizePath` (dist/utils/paths.js, same in both) as
 * `resolveToCwd` calls it (normalizeUnicodeSpaces + stripAtPrefix, expandTilde default on), same order:
 * unicode spaces to " ", one leading "@" dropped, Windows shell drive paths (/c/x), "~" and "file://" URLs.
 * Without this `@.git/hooks/x` or `file:///proj/.git/x` would slip past every Tier 2 rule.
 */
function piPath(raw: string): string {
	let p = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	if (p.startsWith("@")) p = p.slice(1);
	p = shellDrivePath(p, process.platform === "win32");
	if (p === "~") return homedir();
	if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return join(homedir(), p.slice(2));
	if (/^file:\/\//.test(p)) {
		try {
			return fileURLToPath(p);
		} catch {
			return p;
		}
	}
	return p;
}

/**
 * A path without the spellings NTFS opens as the same file (#97): the trailing dots and spaces of each component (`.gitattributes.`, `.github /x`) and a stream suffix
 * (`::$DATA`, `:$DATA`, `::$INDEX_ALLOCATION`, `:$I30:$INDEX_ALLOCATION`), with dots and spaces before or after it. `.` and `..` stay, and so does a component of dots and spaces only.
 */
export const withoutWindowsAliases = (p: string) => p.split(/([\\/])/).map((c) => c.replace(/[. ]+$/, "").replace(/(:[^:]*)?:\$\w+$/, "").replace(/[. ]+$/, "") || c).join("");

/**
 * Paths to check for a tool's target: as given, and where it really points. Outside cwd counts as Tier 2. `rewrite` false: `raw` as a
 * shell reads it, with no `piPath` rewrite (a shell word, or a tool that reads the path as written, #69).
 */
export function candidatePaths(cwd: string, raw: string, fsr = new RealPaths(), rewrite = true): { rel: string; outside: boolean; abs: string }[] {
	const target = rewrite ? piPath(raw) : raw;
	const abs = resolve(isAbsolute(target) ? target : join(cwd, target));
	// On Windows also the path without the aliases NTFS opens as the same file (#97); `fsr.real` expands an 8.3 short name of anything that exists.
	const forms = fsr.platform === "win32" ? [...new Set([abs, withoutWindowsAliases(abs)])] : [abs];
	const root = fsr.real(resolve(cwd));
	// Also as the kernel walks a `..` after a link: to the parent of the link's target (physicalTarget).
	const walked = /(^|[\\/])\.\.([\\/]|$)/.test(target) ? [physicalTarget(cwd, target, fsr)] : [];
	return [...forms.flatMap((a) => [a, fsr.real(a)]), ...walked].map((p) => {
		const base = forms.includes(p) ? resolve(cwd) : root;
		const rel = relative(base, p).replace(/\\/g, "/");
		return { rel, outside: rel.startsWith("../") || rel === ".." || isAbsolute(rel), abs: p };
	});
}

/**
 * `.git` as a whole path segment (folder, or a worktree's `.git` file), at any depth, regardless of risk-map.yml:
 * a planted hook or config there runs at the next host git command. A segment test, not a glob, so `**\/.git/**`
 * style over-matching (`foo.git/x`) and the glob's loose `**\/` cannot creep in; `.gitignore` and `.github` stay out.
 * Also the Windows (NTFS) aliases of the same folder: trailing dots/spaces (`.git./x`), the 8.3 name (`GIT~1`) and stream syntax (`.git::$INDEX_ALLOCATION`).
 */
const GIT_DIR = /(^|\/)(\.git[. ]*|git~\d+)(\/|:|$)/i;

export function isTier2Path(cwd: string, raw: string, extraGlobs: Tier2Extra = [], fsr = new RealPaths()): string | undefined {
	return tier2Matcher(cwd, extraGlobs, fsr)(raw);
}

/** isTier2Path with the map read and the globs compiled once, for checking many paths. */
function tier2Matcher(cwd: string, extraGlobs: Tier2Extra, fsr: RealPaths): (raw: string) => string | undefined {
	const globs = tier2Globs(cwd, extraGlobs).map((g) => globMatcher(g));
	return (raw) => {
		for (const { rel, outside } of candidatePaths(cwd, raw, fsr)) {
			if (outside) return `${rel} (outside the project)`;
			// A folder target counts as its contents: `cp x .github` matches `.github/**`.
			if (GIT_DIR.test(rel) || globs.some((g) => g.test(rel) || (rel !== "" && g.test(`${rel}/`)))) return rel;
		}
		return undefined;
	};
}

/** Splits a shell command into words, honouring quotes. Bash's blanks (space, tab, newline) and operators (; | & < > ( )) end a word. */
export function shellWords(command: string): string[] {
	const words: string[] = [];
	let cur = "";
	let quote: string | undefined;
	let inWord = false;
	for (const c of command) {
		if (quote) {
			if (c === quote) quote = undefined;
			else cur += c;
		} else if (c === "'" || c === '"') {
			quote = c;
			inWord = true;
		} else if (/[ \t\n;|&<>()`]/.test(c)) {
			if (inWord) words.push(cur);
			cur = "";
			inWord = false;
		} else {
			cur += c;
			inWord = true;
		}
	}
	if (inWord) words.push(cur);
	return words;
}

/** Options whose value is free text, not a path (`git commit -m "update package.json"`). */
const TEXT_OPTIONS = new Set(["-m", "--message", "--title", "--body", "-t", "--subject", "--description"]);
/** For the Tier 2 scan `-t` is text only after git and gh (`notPathsOf`): it is the target folder of cp, mv, install and ln. */
const TIER2_TEXT_OPTIONS = new Set([...TEXT_OPTIONS].filter((o) => o !== "-t"));
/** For the outside-path scan only long options are text: `cat -t ../x` and `sort -m /etc/x` read the file (#53 re-review N3). */
const LONG_TEXT_OPTIONS = new Set([...TEXT_OPTIONS].filter((o) => o.startsWith("--")));

/**
 * Tier 2 paths a shell command mentions. Catches `sed -i package.json`, `> .env`, `mv x migrations/`,
 * `--output=package.json` and wildcards (`extensions/*.ts`, expanded against the project).
 * Paths outside the project count, and a path built from a variable (`$PWD/x`) cannot be checked,
 * so it is reported too: the gate asks rather than guesses. `extraGlobs`: crew's Tier 2 changes (Tier2Extra). `bash`: for the bash tool
 * only, `2>&1`, `2>/dev/null` and `>/dev/null` (HARMLESS_REDIRECT) name no path; PowerShell writes `<drive>:\dev\null` (crew#221 review).
 */
export function tier2PathsInCommand(cwd: string, command: string, extraGlobs: Tier2Extra = [], crew = false, fsr = new RealPaths(), bash = false): string[] {
	const matcher = tier2Matcher(cwd, extraGlobs, fsr);
	// A glob matches whole folders (#49), so the words in a word are read too: `sh -c "cp x .env"`, `dd of=.env`.
	const check = (raw: string) => {
		let parts: string[];
		try {
			parts = innerWords(raw);
		} catch {
			return `${raw} (nested too deep to check)`;
		}
		for (const p of [raw, ...parts]) {
			const hit = matcher(p);
			if (hit) return hit;
		}
		return undefined;
	};
	return [...new Set(scannedForms(command).flatMap((c) => {
		const form = harmlessDropped(c, bash);
		return [...pathsInCommand(cwd, form, check, true, crew, fsr, notPathWords(form), TIER2_TEXT_OPTIONS), ...folderWriterHits(cwd, form, extraGlobs, fsr), ...(bash ? [] : powershellBuiltOperands(form)), ...gitIndirectHits(cwd, form, matcher, fsr), ...outputTargetHits(cwd, form, matcher, fsr)];
	}))];
}

/** Programs that delete a folder whatever their options say (`rm` without `-r` fails on one): every operand is a folder to check (#101). */
/**
 * Every name of PowerShell's and cmd's remove, move, copy and rename commands, one table (#101 round 3), case-insensitive through `commandName`. The POSIX twins that share a name
 * (`rm`, `mv`, `cp`, `rmdir`) are read with their own options below; the rest by `powershellParts`.
 */
const WRITER_ALIASES = {
	remove: ["remove-item", "ri", "del", "erase", "rd", "rmdir", "rm"],
	move: ["move-item", "mi", "move", "mv"],
	copy: ["copy-item", "cpi", "copy", "cp"],
	rename: ["rename-item", "rni", "ren"],
};
const FOLDER_DELETERS = new Set(WRITER_ALIASES.remove);
const POWERSHELL_MOVERS = new Set([...WRITER_ALIASES.move, ...WRITER_ALIASES.rename].filter((n) => n !== "mv"));
const POWERSHELL_COPIERS = new Set(WRITER_ALIASES.copy.filter((n) => n !== "cp"));
/** Every program `folderWriterOperands` reads: one of them under `xargs` or `parallel`, or after a `|` with no path, takes its operands from input (#101 round 2). */
const WRITER_NAMES = new Set([...Object.values(WRITER_ALIASES).flat(), "rsync"]);
/** rsync options whose value is the next word, so a pattern is not taken for the destination. Common ones: an unlisted one may shift the destination (shortcut: upgrade when rsync is allowed unasked). */
const RSYNC_VALUE_OPTS = new Set(["-e", "-f", "-T", "-B", "--rsh", "--exclude", "--include", "--exclude-from", "--include-from", "--filter", "--files-from", "--rsync-path", "--backup-dir", "--partial-dir", "--log-file", "--port", "--bwlimit", "--max-size", "--min-size", "--timeout", "--compare-dest", "--copy-dest", "--link-dest", "--suffix", "--temp-dir", "--chmod", "--chown", "--info", "--debug", "--out-format", "--max-delete"]);
const POWERSHELL_VALUE_OPTS = /^-(filter|include|exclude|stream|credential)$/i;

/** The long options of cp and mv whose full name `folderWriterOperands` knows to leave the roles of the operands alone, or reads (`--recursive`, `--archive`, `--no-target-directory`, `--target-directory`, `--suffix`). */
const COPY_LONG_OPTS = new Set(["--recursive", "--archive", "--no-target-directory", "--target-directory", "--suffix", "--force", "--interactive", "--verbose", "--update", "--preserve", "--no-preserve", "--no-clobber", "--dereference", "--no-dereference", "--backup", "--strip-trailing-slashes", "--one-file-system", "--reflink", "--sparse", "--attributes-only", "--debug"]);

/** `-t` and `--target-directory` as GNU cp and mv read them: in a short cluster (`-ft x`, `-vtx`), as a long option or any abbreviation of 3 or more characters, with `=` or the next word (#101 round 2). `-S`/`--suffix` take a value too. */
function targetOption(w: string, next: string | undefined): { value?: string; skip: boolean } {
	if (w.startsWith("--")) {
		const [n, ...v] = w.split("=");
		if (n.length >= 3 && "--target-directory".startsWith(n)) return v.length ? { value: v.join("="), skip: false } : { value: next, skip: true };
		return { skip: n === "--suffix" && !v.length };
	}
	for (let k = 1; k < w.length; k++) {
		if (w[k] === "t") return w.length > k + 1 ? { value: w.slice(k + 1), skip: false } : { value: next, skip: true };
		if (w[k] === "S") return { skip: w.length === k + 1 };
	}
	return { skip: false };
}

/** The path a copy puts `src` at inside folder `dest`: `dest/<last name of src>`, or `dest` itself for `merge` (`-T`, a source `x/` for rsync) and for a source that names no entry (`x/.`). */
function childOf(dest: string, src: string, merge = false): string {
	const base = src.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
	return merge || base === "" || base === "." || base === ".." ? dest : `${dest.replace(/[\\/]+$/, "")}/${base}`;
}

/** The parts of a PowerShell Move-Item, Rename-Item or Copy-Item call: `-Path`/`-LiteralPath` and `-Destination` (any abbreviation, `-Name:value`, in any position) and the words in order. */
function powershellParts(args: string[]): { sources: string[]; dest?: string; recurse: boolean } {
	const positional: string[] = [];
	const named: Record<string, string[]> = {};
	let recurse = false;
	for (let i = 0; i < args.length; i++) {
		const m = /^-([A-Za-z]+)(?::(.*))?$/.exec(args[i]);
		if (!m) {
			positional.push(args[i]);
			continue;
		}
		const low = m[1].toLowerCase();
		const known = ["destination", "literalpath", "newname", "path"].filter((n) => n.startsWith(low));
		if (known.length === 1) (named[known[0]] ??= []).push(m[2] ?? args[++i] ?? "");
		else if ("recurse".startsWith(low)) recurse = true;
		else if (POWERSHELL_VALUE_OPTS.test(args[i]) && m[2] === undefined) i++;
	}
	const list = (v: string[] | undefined) => (v ?? []).flatMap((x) => x.split(","));
	const given = [...list(named.path), ...list(named.literalpath)];
	const dest = named.destination?.[0] ?? (given.length ? positional[0] : positional[1]);
	const rest = given.length ? [] : named.destination || named.newname ? positional : positional.length > 1 ? positional.slice(0, -1) : positional;
	return { sources: [...given, ...rest.flatMap((x) => x.split(","))], dest, recurse };
}

/** Whether a segment of `command` (`n` of `segments`) runs a folder writer on operands it reads from input, which the gate cannot see: under `xargs`, as `parallel`'s or `ForEach-Object`'s program, in `find -exec`, or a PowerShell deleter, mover or copier with no path after a `|` (#101 round 2). */
function writerFedFromInput(words: string[], n: number): boolean {
	const { index, wrappers } = walkWrappers(words);
	const name = commandName(words[index] ?? "");
	const cleans = (w: string[], k: number) => commandName(w[k] ?? "") === "git" && w[subcommand(w, k + 1, GIT_VALUE_OPTS)] === "clean";
	const writes = (w: string[], k: number) => WRITER_NAMES.has(commandName(w[k] ?? "")) || cleans(w, k);
	if (wrappers.includes("xargs")) return writes(words, index);
	if (["parallel", "rush", "foreach-object", "foreach", "%"].includes(name)) return words.some((_, k) => k > index && writes(words, k));
	if (name === "find") return words.some((w, k) => k > index && /^-(exec|execdir|ok|okdir)$/.test(w) && writes(words, k + 1));
	return n > 0 && WRITER_NAMES.has(name) && name !== "rsync" && powershellParts(words.slice(index + 1)).sources.length === 0;
}

/**
 * The folders one simple command deletes, moves, empties or overwrites (#101), as the words it names them with; undefined for any other command.
 * `rm`, `rmdir`, `rd`, `del`, `Remove-Item`: every operand. `mv`, `Move-Item`, `Rename-Item`: what is moved (`mv`: all but the last operand, or all with `-t`). `cp -r`, `Copy-Item -Recurse` and
 * `rsync --delete`: where each source lands in the destination (`dest/name`; `dest` itself for `cp -T`, `rsync src/` and a source `x/.`). `find <dir> -delete`: the start folders
 * (`.` when none). `git clean` with `-d` or `-x`/`-X` (a dry run too): its pathspecs, the whole tree for none or for pathspec magic (`:/`, `:!x`), a global option that moves git (`-C`, `-c`, `--work-tree`, `--git-dir`) the whole tree.
 * An operand list the command leaves empty names nothing.
 */
export function folderWriterOperands(words: string[]): string[] | undefined {
	const ci = commandIndex(words);
	const name = commandName(words[ci] ?? "");
	const args = words.slice(ci + 1);
	if (name === "find") {
		if (!args.includes("-delete")) return undefined;
		const starts: string[] = [];
		for (let i = 0; i < args.length && !/^[-!,]/.test(args[i]); i++) starts.push(args[i]);
		return starts.length ? starts : ["."];
	}
	if (POWERSHELL_MOVERS.has(name)) return powershellParts(args).sources;
	if (POWERSHELL_COPIERS.has(name)) {
		const { sources, dest, recurse } = powershellParts(args);
		return recurse && dest !== undefined ? sources.map((x) => childOf(dest, x)) : [];
	}
	if (name === "git") return gitCleanOperands(words, ci);
	const operands: string[] = [];
	const options: string[] = [];
	let target: string | undefined;
	let past = false;
	let unknownLong = false;
	const winRemoval = ["rmdir", "rd", "del", "erase"].includes(name);
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (!past && w === "--") past = true;
		else if (past || !w.startsWith("-") || w === "-") {
			if (!past && winRemoval && /^\/[A-Za-z?]$/.test(w)) options.push(w);
			else operands.push(w);
		} else {
			options.push(w);
			if (name === "cp" || name === "mv") {
				if (w.startsWith("--") && !COPY_LONG_OPTS.has(w.split("=")[0])) unknownLong = true;
				const t = targetOption(w, args[i + 1]);
				if (t.value !== undefined) target = t.value;
				if (t.skip) i++;
			} else if ((name === "rsync" && RSYNC_VALUE_OPTS.has(w)) || ((name === "remove-item" || name === "ri") && POWERSHELL_VALUE_OPTS.test(w))) i++;
		}
	}
	if (FOLDER_DELETERS.has(name)) return operands;
	// An option of cp or mv whose full name this code does not know (an abbreviation too: `--no-t`, `--su`, `--rec`) may change which operand is the destination: every operand is a possible one, and each is checked as a folder (#101 round 3).
	if ((name === "cp" || name === "mv") && unknownLong) return target !== undefined ? [...operands, target] : operands;
	if (name === "mv") return target !== undefined ? operands : operands.length > 1 ? operands.slice(0, -1) : operands;
	if (name === "cp") {
		// Without `-r` no folder is copied, but a source the gate cannot read (`` cp `cat list` . ``) may be any file name: the destination folder is checked for what it holds.
		if (!options.some((o) => /^-[A-Za-z]*[rRa]/.test(o) || o === "--recursive" || o === "--archive")) return operands.slice(0, target !== undefined ? undefined : -1).some((x) => /[$`]/.test(x)) ? [target ?? operands.slice(-1)[0]] : [];
		const merge = options.some((o) => /^-[A-Za-z]*T/.test(o) || o === "--no-target-directory");
		const dest = target ?? operands.slice(-1)[0];
		const sources = target !== undefined ? operands : operands.slice(0, -1);
		return dest === undefined ? [] : sources.map((x) => childOf(dest, x, merge));
	}
	// A host:path is another machine's folder (outbound is another rule); a drive letter is not a host. `-n` and `--dry-run` change nothing; an `n` after a letter that takes a value (`-Tnew`: `--temp-dir=new`) is that value.
	if (name === "rsync") {
		if (!options.some((o) => /^--del(ete(-(before|during|after|delay|excluded))?)?$/.test(o)) || options.some((o) => /^-[^-efTBM]*n/.test(o) || (o.length >= 5 && "--dry-run".startsWith(o)))) return [];
		const dest = operands.slice(-1)[0];
		if (dest === undefined || (!/^[A-Za-z]:[\\/]/.test(dest) && /^[^/\\]*:/.test(dest))) return [];
		return operands.slice(0, -1).map((x) => childOf(dest, x, /(^|[\\/])\.?$/.test(x)));
	}
	return undefined;
}

/**
 * The pathspecs of a `git clean` that can delete folders: `-d`, `-x` or `-X` in a short cluster, a dry run (`-n`, `--no-dry-run` after it) or not: the last `-n` decides, so the gate does not read it. `-f` is not needed (without it git
 * only refuses, and `-c clean.requireForce=false` makes it delete). `-e`/`--exclude` (and `-e<v>`, `--exclude=<v>`) take their value, which is no pathspec. No pathspec, or magic (`:/`, `:(top)`, `:!x`),
 * means the whole tree: `.`.
 */
function gitCleanOperands(words: string[], ci: number): string[] | undefined {
	const si = subcommand(words, ci + 1, GIT_VALUE_OPTS);
	if (words[si] !== "clean") return undefined;
	const given = words.slice(si + 1);
	const letters = new Set<string>();
	const paths: string[] = [];
	let ended = false;
	for (let i = 0; i < given.length; i++) {
		const w = given[i];
		if (ended || !w.startsWith("-") || w === "-") paths.push(w);
		else if (w === "--") ended = true;
		else if (w.startsWith("--")) {
			const n = w.split("=")[0];
			if (n.length >= 3 && "--exclude".startsWith(n) && !w.includes("=")) i++;
		} else {
			for (let k = 1; k < w.length; k++) {
				if (w[k] === "e") {
					if (k === w.length - 1) i++;
					break;
				}
				letters.add(w[k]);
			}
		}
	}
	if (!(letters.has("d") || letters.has("x") || letters.has("X"))) return [];
	// A global option that moves where git works (`-C`, `-c`, `--work-tree`, `--git-dir`) makes the pathspecs relative to a folder the gate does not follow: the whole tree (fails closed).
	const moved = words.slice(ci + 1, si).some((w) => w === "-C" || w === "-c" || /^--(work-tree|git-dir)\b/.test(w));
	const whole = moved || !paths.length || paths.some((p) => p.startsWith(":"));
	return [...new Set([...(moved ? [] : paths.filter((p) => !p.startsWith(":"))), ...(whole ? ["."] : [])])];
}

/**
 * Tier 2 hits of the folder writers in `command` (#101): an operand that is the project root, a Tier 2 path, `.git`, or a folder that holds one
 * (`lib` with `lib/auth/**`: `walkForTier2`). An operand the gate cannot resolve (a variable, a substitution, `~user`, a glob over the budget)
 * is a hit too: for these commands only, it fails closed.
 */
function folderWriterHits(cwd: string, command: string, extraGlobs: Tier2Extra, fsr: RealPaths): string[] {
	const globs = tier2Globs(cwd, extraGlobs).map((g) => globMatcher(g));
	const hits: string[] = [];
	const left = { n: FOLDER_WALK_LIMIT }; // one walk bound for the whole command: 20 big operands cost no more than one
	const segments = shellSegments(command, false);
	segments.forEach((words, n) => {
		const operands = folderWriterOperands(words) ?? [];
		if (writerFedFromInput(words, n)) hits.push(`${commandName(words[commandIndex(words)] ?? "")} (a folder writer whose operands come from input, cannot be checked)`);
		// After a `cd`, `tier2PathsAfterCds` reads the operands from the folder it leads to; here only a `cd` that cannot be followed (fails closed) or can end in the project folder itself.
		const dirs = operands.length ? foldersAfterCds(cwd, segments, n, fsr) : undefined;
		if (dirs === null) hits.push(`${operands.join(" ")} (a folder writer after a cd that cannot be followed)`);
		if (dirs === null || (dirs?.length && dirs.every((dir) => relative(fsr.real(cwd), dir) !== ""))) return;
		for (const raw of operands) {
			if (/[$`]/.test(raw) || /^~[^/\\]/.test(raw)) {
				hits.push(`${raw} (a folder writer's operand built from a variable or substitution, cannot be checked)`);
				continue;
			}
			const expanded = expandBraces(raw);
			if (!expanded) {
				hits.push(`${raw} (brace expansion too large to check)`);
				continue;
			}
			for (const w of expanded) {
				let named = [w];
				if (/[*?[]/.test(w)) {
					try {
						named = globPaths(cwd, w, fsr);
					} catch {
						hits.push(`${w} (a folder writer's glob cannot be checked)`);
						continue;
					}
				}
				for (const p of named) {
					for (const c of candidatePaths(cwd, p, fsr)) {
						const held = c.outside ? `${c.rel} (outside the project)` : c.rel === "" ? `. (the project root)` : walkForTier2(c.abs, c.rel, globs, left);
						if (held) hits.push(c.outside || c.rel === "" ? held : `${p} (a folder that holds ${held})`);
					}
				}
			}
		}
	});
	return hits;
}

/**
 * Tier 2 paths a git command writes without naming them (#97). `git lfs track|untrack <pattern>` (also `git-lfs`) writes `.gitattributes`. `git apply` writes every path its patch names: the patch
 * file is read (one outside the project is an outside path already), and each name is checked as written, cut at its first space, and without its first component (`a/`, `b/`). A patch from stdin,
 * unreadable, over 1 MiB, binary or encoded, with no name or a quoted one, `-p<n>` other than 1, `--directory`, `--unsafe-paths`, a global option that moves git, or a `cd` before it: reported as
 * not checkable (fails closed). `git am` is always reported: a mail's names cannot be read safely. `git apply --stat|--numstat|--summary|--check` without `--apply`, and
 * `git am --abort|--quit|--show-current-patch`, write no file.
 */
function gitIndirectHits(cwd: string, command: string, matcher: (raw: string) => string | undefined, fsr: RealPaths): string[] {
	const segments = shellSegments(command, false);
	return segments.flatMap((words, n) => {
		const ci = commandIndex(words);
		const direct = commandName(words[ci] ?? "") === "git-lfs"; // the binary `git lfs` runs
		if (commandName(words[ci] ?? "") !== "git" && !direct) return [];
		const si = direct ? ci : subcommand(words, ci + 1, GIT_VALUE_OPTS);
		const [sub, args] = [direct ? "lfs" : words[si], words.slice(si + 1)];
		const via = (hit: string | undefined) => (hit === undefined ? [] : [`${hit} (written by git ${sub})`]);
		if (sub === "lfs") return /^(track|untrack)$/.test(args[0] ?? "") && args.slice(1).some((a) => !a.startsWith("-")) ? via(matcher(".gitattributes")) : [];
		if (sub !== "apply" && sub !== "am") return [];
		const opts = args.includes("--") ? args.slice(0, args.indexOf("--")) : args; // after `--` a word is a file name, even `--abort`
		if (sub === "apply" ? opts.some((a) => /^--(stat|numstat|summary|check)$/.test(a)) && !opts.some((a) => a.startsWith("--a")) : opts.some((a) => /^--(abort|quit|show-current-patch(=.*)?)$/.test(a))) return [];
		const unread = (why: string) => [`git ${sub} (${why}, cannot be checked)`];
		// A mail has too many encodings (quoted-printable, base64 parts) to read its names safely: `git am` always counts.
		if (sub === "am") return unread("a mailbox of patches");
		if (words.slice(ci + 1, si).some((w) => w === "-C" || /^--(work-tree|git-dir)\b/.test(w)) || foldersAfterCds(cwd, segments, n, fsr) !== undefined) return unread("a patch applied in another folder");
		if (args.some((a) => /^(-p(?!1$)|--directory|--unsafe-paths)/.test(a))) return unread("an option that moves the paths of the patch");
		const dashes = args.indexOf("--");
		const files = args.filter((a, k) => (dashes >= 0 && k > dashes) || !a.startsWith("-") || a === "-");
		if (!files.length || files.includes("-")) return unread("a patch from stdin");
		return files.flatMap((file) => {
			const names = new Set<string>();
			try {
				for (const line of readRegularFile(resolve(cwd, file)).split(/\r?\n/)) {
					if (/^(GIT binary patch|Binary files .* differ|Content-Transfer-Encoding:)/i.test(line)) return unread(`${file}: a binary or encoded patch`);
					const m = /^(?:---|\+\+\+) (.+?)(?:\t.*)?$/.exec(line) ?? /^(?:rename|copy) (?:from|to) (.+)$/.exec(line) ?? /^diff --git (.+)$/.exec(line);
					if (!m) continue;
					if (m[1].includes('"')) return unread(`${file}: a quoted name`);
					// `diff --git a/x b/x`: the two halves when they are the same name; else every word (a rename also has its `rename from|to` lines).
					const half = line.startsWith("diff --git") && m[1].length % 2 === 1 ? [m[1].slice(0, (m[1].length - 1) / 2), m[1].slice((m[1].length + 1) / 2)] : [];
					for (const name of half.length && half[0].replace(/^[^/]*\//, "") === half[1].replace(/^[^/]*\//, "") ? half : line.startsWith("diff --git") ? [m[1], ...m[1].split(" ")] : [m[1]]) {
						// Also the name cut at its first space: a traditional header may end with ` 2020-01-01 ...` after a space, not a tab.
						for (const n of [name, name.split(" ")[0]]) if (n !== "/dev/null") names.add(n).add(n.replace(/^[^/]*\//, ""));
					}
				}
			} catch {
				return unread(`${file}: a patch that cannot be read`);
			}
			if (!names.size) return unread(`${file}: a patch that names no path`);
			return [...names].filter(Boolean).flatMap((name) => via(matcher(name)));
		});
	});
}

const POWERSHELL_FILE_WRITERS = new Set(["out-file", "set-content", "add-content", "sc", "ac"]);
/**
 * Tier 2 hits of the files a command writes by redirection (`>`, `>>`, `>|`, `&>`, `2>`, `1>`) or with PowerShell's `Out-File`, `Set-Content` and `Add-Content` (#97). Such a word is always
 * a path, whatever its spelling (`Makefile`, `GITATT~1`: no `.` or `/` needed), and it is read in the project folder and in each folder the earlier `cd`s lead to. `>&2` and `2>&1` name no file.
 * For the PowerShell commands every word that is no option, and every `-Name:value`, is checked: the gate does not sort the path from the text.
 */
function outputTargetHits(cwd: string, command: string, matcher: (raw: string) => string | undefined, fsr: RealPaths): string[] {
	const outputs: { word: string; op: string; n: number }[] = [];
	const segments = shellSegments(command, false, outputs);
	const targets = outputs.filter((o) => !(o.op.endsWith("&") && /^(\d+|-)$/.test(o.word))).map((o) => ({ word: o.word, n: o.n }));
	segments.forEach((words, n) => {
		const ci = commandIndex(words);
		if (!POWERSHELL_FILE_WRITERS.has(commandName(words[ci] ?? ""))) return;
		for (const w of words.slice(ci + 1)) {
			const value = /^-[A-Za-z]+:(.+)$/.exec(w)?.[1] ?? (w.startsWith("-") ? undefined : w);
			if (value) targets.push({ word: value, n });
		}
	});
	return targets.flatMap(({ word, n }) => {
		// A word with `$` is reported by the word scan already; a glob is left to it too.
		if (!word || /[$`*?[]/.test(word)) return [];
		const dirs = foldersAfterCds(cwd, segments, n, fsr) ?? [];
		// `dir` is a real path, and the session folder may be a short (8.3) or linked spelling of the same folder: the target is named from the real session folder, as `tier2PathsAfterCds` names its words.
		const from = (dir: string, rel = relative(fsr.real(resolve(cwd)), dir)) => (rel.startsWith("..") || isAbsolute(rel) ? dir : rel);
		const moved = isAbsolute(word) || /^~|^[A-Za-z]:/.test(word) ? [] : dirs.map((dir) => join(from(dir), word));
		return [word, ...moved].flatMap((p) => matcher(p) ?? []);
	});
}

const POWERSHELL_BUILT_OPERAND = new RegExp(`(^|[\\s;|&{(])(${Object.values(WRITER_ALIASES).flat().join("|")})(\\.exe)?(?=[\\s(])[^;|&\\n]*?(\\(|(?<=[\\s,:])@[A-Za-z_])`, "i");
/** PowerShell only: a remove, move, copy or rename whose operand is a splat (`Remove-Item @p`) or an expression (`Remove-Item (Get-Item lib)`, `ri -Path:(x)`, `ri a,(x)`, `ri(x)`) names a path the gate cannot read: a hit (#101, fails closed). */
const powershellBuiltOperands = (command: string): string[] => {
	const m = POWERSHELL_BUILT_OPERAND.exec(command);
	return m ? [`${m[2]} (a folder writer's operand built by a splat or an expression, cannot be checked)`] : [];
};

/** More folders than this under one writer's target, and it cannot be checked. The walk reads folders itself, so a crew call's `FS_BUDGET` does not bound it. */
const FOLDER_WALK_LIMIT = 5000;

/**
 * The first Tier 2 path under folder `abs` (`rel` from the project, `/`-separated), or undefined. Links are not followed; `node_modules` is not entered, nor is a folder inside it
 * (`**\/package.json` would match every package in it, and `rm -rf node_modules` is a normal command). Over the limit: reported as a hit (fails closed).
 */
function walkForTier2(abs: string, rel: string, globs: { test(path: string): boolean }[], left = { n: FOLDER_WALK_LIMIT }): string | undefined {
	if (/(^|\/)node_modules(\/|$)/.test(rel)) return undefined;
	if (--left.n < 0) return `${rel} (too large to check)`;
	let entries: Dirent[];
	try {
		entries = readdirSync(abs, { withFileTypes: true });
	} catch {
		return undefined; // not a folder, gone or not listable: nothing to hold
	}
	for (const e of entries) {
		const at = `${rel}/${e.name}`;
		if (GIT_DIR.test(at) || globs.some((g) => g.test(at) || g.test(`${at}/`))) return at;
		if (e.isDirectory()) {
			const hit = walkForTier2(join(abs, e.name), at, globs, left);
			if (hit) return hit;
		}
	}
	return undefined;
}

/**
 * The path-like words inside a word, to 4 levels (deeper throws): its `x=` value, a `-x` attached value, and its shell words when it holds
 * blanks, quotes or operators. URLs and mail addresses are skipped, as `pathsInCommand` skips them.
 */
function innerWords(word: string, depth = 0): string[] {
	const values = [word.includes("=") ? word.slice(word.indexOf("=") + 1) : "", /^-[A-Za-z]./.test(word) ? word.slice(2) : ""];
	const parts = [...values, ...(/[ \t\n;|&<>()`'"]/.test(word) ? shellWords(word) : [])]
		.filter((p) => p !== word && /[./\\]/.test(p) && !/^[a-z][\w+.-]*:\/\//i.test(p) && !/^[\w.+-]+@[\w.-]+$/.test(p));
	if (!parts.length) return [];
	if (depth >= 4) throw new Error("nested too deep");
	return parts.flatMap((p) => [p, ...innerWords(p, depth + 1)]);
}

/** Search-pattern options of `git log` and its kin (`GIT_SEARCHES`), and test runners' filters: their values are text, not paths (#49). */
const GIT_PATTERN_OPTS = new Set(["--grep", "-S", "-G", "--author", "--committer"]);
const GIT_TEXT_T = new Set(["-t", "-m"]); // git's and gh's `-t` and `-m` values are text; the path scans read them for every other program (#53 re-review N3)
const GIT_SEARCHES = new Set(["log", "shortlog", "rev-list", "whatchanged", "show", "diff"]);
const TEST_FILTER_OPTS = new Set(["--grep", "--fgrep", "-t", "--testNamePattern", "--test-name-pattern"]);
const TEST_RUNNERS = new Set(["jest", "vitest", "mocha", "playwright"]);
const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "bunx"]);

/**
 * The words of a command that are no path for the Tier 2 scan (#49): in each simple command (`lexShell`), a known command's search
 * pattern (the grep/rg pattern and `-e`/`--regexp` values, as `fileOperands` reads them; the first word of `ag`/`ack`; `git grep`'s
 * pattern; `git log --grep`, `-S`, `-G`, `--author`, `--committer` values) and a test runner's filter values (`--grep`, `-t`,
 * `--testNamePattern`...). Nothing else is dropped: an unknown command keeps every word, and so do the writers (`cp`, `mv`, `rm`, `tee`...)
 * and redirection targets. A word with `$` or a backtick runs or expands something, so it stays (`grep "$(rm x)" src`); so does a word that
 * is also read anywhere else in the command, also as an operand of the same command (`grep -e x -e '' x`), or that the shell reads in
 * another way (fails closed).
 */
function notPathWords(command: string): Set<string> {
	const dropped = new Set<string>();
	const kept = new Set<string>();
	let seg: { word: string; raw: string }[] = [];
	const flush = () => {
		// By position (#53 review R2): `grep -e ~/.netrc -e '' ~/.netrc` reads the file it also gives as a pattern.
		const words = seg.map((t) => t.word);
		const patterns = notPathsOf(words);
		const counts = (list: string[]) => list.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>()); // one pass: long commands
		const [inPatterns, inWords] = [counts(patterns), counts(words)];
		for (const t of seg) for (const w of [t.word, t.raw]) ((inPatterns.get(t.word) ?? 0) >= (inWords.get(t.word) ?? 0) ? dropped : kept).add(w);
		seg = [];
	};
	const toks = lexShell(command);
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		const next = toks[i + 1];
		if ("word" in t) seg.push(t);
		else if (ENV_REDIRECT.test(t.op) && next && "word" in next) {
			kept.add(next.word).add(next.raw);
			i++;
		} else flush();
	}
	flush();
	return new Set([...dropped].filter((w) => !kept.has(w) && !/[$`]/.test(w)));
}

/**
 * Search tools' options (#49 review): short letters that take no value (`flags`) or one value (`values`; `e` and, for ag/ack, `g` give the
 * pattern, `f` a pattern file), long options that take a value (`long`) or none (`bools`), and options that run a program or shell text
 * (`programs`). git grep's `-O` takes its pager only attached. Lists of the common options only: an option not in them stops the reading.
 */
const SEARCH_OPTS: Record<string, { flags: string; values: string; long: string[]; bools: string[]; programs: string[] }> = {
	grep: { flags: "abcEFGHhIiLlnoPqRrsTUuVvwxyZz0123456789", values: "efmABCdD", programs: [],
		long: ["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--directories", "--devices", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label", "--binary-files", "--group-separator"],
		bools: ["--recursive", "--dereference-recursive", "--line-number", "--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--count", "--files-with-matches", "--files-without-match", "--only-matching", "--quiet", "--silent", "--no-messages", "--with-filename", "--no-filename", "--extended-regexp", "--fixed-strings", "--perl-regexp", "--text", "--null", "--color", "--colour"] },
	rg: { flags: "abcFHIiLlNnoPpqSsUuvwxz0.", values: "efgtTmABCMjErd", programs: ["--pre", "--pre-glob", "--hostname-bin"],
		long: ["--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--type-add", "--max-count", "--after-context", "--before-context", "--context", "--max-columns", "--threads", "--encoding", "--replace", "--max-depth", "--max-filesize", "--ignore-file", "--sort", "--sortr", "--color", "--colors", "--engine"],
		bools: ["--hidden", "--no-ignore", "--follow", "--files-with-matches", "--count", "--count-matches", "--fixed-strings", "--ignore-case", "--smart-case", "--case-sensitive", "--line-number", "--no-line-number", "--only-matching", "--json", "--vimgrep", "--heading", "--no-heading", "--word-regexp", "--line-regexp", "--invert-match", "--multiline", "--pcre2", "--text", "--null", "--unrestricted", "--no-messages", "--quiet", "--column", "--with-filename", "--no-filename", "--trim", "--stats", "--no-config"] },
	ag: { flags: "acfHiLlQsSUuvwtz0", values: "ABCGgmp", programs: ["--pager"],
		long: ["--after", "--before", "--context", "--file-search-regex", "--ignore", "--ignore-dir", "--max-count", "--depth", "--path-to-ignore"],
		bools: ["--hidden", "--literal", "--case-sensitive", "--ignore-case", "--smart-case", "--count", "--files-with-matches", "--follow", "--unrestricted", "--word-regexp", "--nocolor", "--noheading", "--nogroup", "--column", "--vimgrep", "--silent", "--stats", "--all-text", "--invert-match"] },
	ack: { flags: "chHiIlLnosvwx1", values: "ABCgm", programs: ["--pager", "--filter", "--output"],
		long: ["--after-context", "--before-context", "--context", "--max-count", "--type", "--ignore-dir", "--noignore-dir", "--ignore-file", "--match"],
		bools: ["--ignore-case", "--smart-case", "--invert-match", "--word-regexp", "--literal", "--count", "--files-with-matches", "--files-without-matches", "--nocolor", "--noheading", "--nogroup", "--column", "--nopager", "--nofilter"] },
	git: { flags: "aciIvwlLnhHzqEGFPWpo0123456789", values: "efABCm", programs: ["-O", "--open-files-in-pager"],
		long: ["--regexp", "--file", "--max-depth", "--after-context", "--before-context", "--context", "--max-count", "--threads"],
		bools: ["--ignore-case", "--invert-match", "--word-regexp", "--files-with-matches", "--files-without-match", "--count", "--quiet", "--line-number", "--extended-regexp", "--fixed-strings", "--perl-regexp", "--cached", "--untracked", "--no-index", "--recurse-submodules", "--null", "--only-matching"] },
};

/**
 * A search tool's pattern words (`words` from its name; `tool` keys `SEARCH_OPTS`): the `-e`/`--regexp` (ag/ack: `-g`) values, else the
 * first operand. Options are read with their values first, so `grep -m 1 x f` drops `x`, not `1`. After an option that runs a program
 * (`--pager`, `--pre`) or one not in the lists, no operand counts as the pattern (fails closed): a program value is scanned as a command.
 */
function searchPatterns(words: string[], tool: string): string[] {
	const o = SEARCH_OPTS[tool];
	const out: string[] = [];
	let given = false;
	for (let i = 1; i < words.length; i++) {
		const w = words[i];
		if (w === "--" || w === "-" || !w.startsWith("-")) return given ? out : [...out, w === "--" ? (words[i + 1] ?? "") : w];
		const name = w.split("=")[0];
		if (o.programs.includes(name) || o.programs.includes(w.slice(0, 2))) return [];
		if (w.startsWith("--")) {
			if (name === "--regexp") (given = true), out.push(w.includes("=") ? w : (words[++i] ?? ""));
			else if (name === "--file") (given = true), (i += w.includes("=") ? 0 : 1);
			else if (o.long.includes(name)) i += w.includes("=") ? 0 : 1;
			else if (!o.bools.includes(name)) return out;
			continue;
		}
		for (let k = 1; k < w.length; k++) {
			if (o.flags.includes(w[k])) continue;
			if (!o.values.includes(w[k])) return out;
			const value = k + 1 < w.length ? w : (words[++i] ?? "");
			if (w[k] === "e" || (w[k] === "g" && (tool === "ag" || tool === "ack"))) (given = true), out.push(value);
			else if (w[k] === "f") given = true;
			break;
		}
	}
	return out;
}

/**
 * The values of a search tool's program options (`SEARCH_OPTS` `programs`): `rg --pre x`, `ag --pager=x`, git grep's `-Ox`. A long option
 * is matched by any start of 4 or more characters too, since ag and ack take one (`--pag x`).
 */
function searchPrograms(words: string[]): string[] {
	const ci = commandIndex(words);
	const name = commandName(words[ci] ?? "");
	const progs = Object.hasOwn(SEARCH_OPTS, name) ? SEARCH_OPTS[name].programs : [];
	const isProg = (o: string) => o.length > 3 && progs.some((p) => p.startsWith(o));
	return words.slice(ci + 1).flatMap((w, k) => {
		if (isProg(w)) return [words[ci + k + 2] ?? ""];
		if (w.startsWith("--") && w.includes("=") && isProg(w.split("=")[0])) return [w.slice(w.indexOf("=") + 1)];
		return progs.includes(w.slice(0, 2)) && w.length > 2 ? [w.slice(2)] : [];
	});
}

/** The words of one simple command that are no path (`notPathWords`). */
function notPathsOf(words: string[]): string[] {
	const ci = commandIndex(words);
	const name = commandName(words[ci] ?? "");
	const optionValues = (from: number, to: number, opts: Set<string>) =>
		words.slice(from, to).flatMap((w, k) => {
			const value = words[from + k + 1] ?? "";
			// A value that starts with `-` is the next option: this one took none (`git commit -S -m x`).
			if (opts.has(w)) return value.startsWith("-") ? [] : [value];
			return opts.has(w.split("=")[0]) && w.includes("=") ? [w] : [];
		});
	if (name === "git") {
		const si = subcommand(words, ci + 1, GIT_VALUE_OPTS);
		const end = words.indexOf("--", si) < 0 ? words.length : words.indexOf("--", si);
		if (words[si] === "grep") return searchPatterns(words.slice(si, end), "git");
		return [...optionValues(si + 1, end, GIT_TEXT_T), ...(GIT_SEARCHES.has(words[si] ?? "") ? optionValues(si + 1, end, GIT_PATTERN_OPTS) : [])];
	}
	if (name === "gh") return optionValues(ci + 1, words.length, GIT_TEXT_T);
	if (Object.hasOwn(SEARCH_OPTS, name) && name !== "git") return searchPatterns(words.slice(ci), name);
	const sub = words.slice(ci + 1).filter((w) => !w.startsWith("-"));
	const tests = TEST_RUNNERS.has(name) || (name === "node" && words.includes("--test"))
		|| (PACKAGE_RUNNERS.has(name) && (/^(test|t)$/.test(sub[0] ?? "") || TEST_RUNNERS.has(sub[0] ?? "")
			|| (/^(run|exec)$/.test(sub[0] ?? "") && (TEST_RUNNERS.has(sub[1] ?? "") || /^test([:.-]|$)/.test(sub[1] ?? "")))));
	return tests ? optionValues(ci + 1, words.length, TEST_FILTER_OPTS) : [];
}

/**
 * A command as the path scanners read it: as given (bash's blanks); with every blank PowerShell reads as whitespace (JS `\s`, `\r`
 * included, and U+0085) as a space; and with every `\r` dropped (Git Bash's igncr). The scanners check each and merge the hits: fails
 * closed.
 */
function scannedForms(command: string): string[] {
	return [...new Set([command, command.replace(/[\s\u0085]/g, " "), command.replace(/\r/g, "")])];
}

/**
 * Paths a command names outside the project (`..`, `/etc/x`, `~`, a symlink that points out, also as an attached option
 * value: `-f/etc/x`), and what cannot be checked (`~user`, `~+`). A `cd` with no target goes to `~`. For crew roles even a
 * read-only command that names one is not allowed outright: it asks. `bash`: for the bash tool only, `2>/dev/null` and `>/dev/null`
 * (HARMLESS_REDIRECT) name no path (#42).
 */
export function outsidePathsInCommand(cwd: string, raw: string, fsr = new RealPaths(), bash = false, details?: Map<string, string[]>): string[] {
	return [...new Set(scannedForms(raw).flatMap((c) => outsidePathsInForm(cwd, harmlessDropped(c, bash), fsr, details)))];
}

/** PowerShell's `2>$null` and `>$null` (`$null` in any case): output thrown away, no file. */
const POWERSHELL_HARMLESS = /(?<=[ \t])2?>[ \t]*\$null(?=[ \t\n;&|]|$)/gi;
const harmlessDropped = (command: string, bash: boolean) => dropHarmless(command, bash ? HARMLESS_REDIRECT : POWERSHELL_HARMLESS);

function outsidePathsInForm(cwd: string, command: string, fsr: RealPaths, details?: Map<string, string[]>): string[] {
	const outside = (p: string) => {
		const found = candidatePaths(cwd, p, fsr).filter((c) => c.outside);
		if (!found.length) return undefined;
		const text = `${found[0].rel} (outside the project)`;
		// `details`: every outside spelling of the word (as typed, and where its links lead), for the owner's outside rows (ADR 0008 4.3).
		details?.set(text, [...new Set([...(details.get(text) ?? []), ...found.map((c) => c.abs)])]);
		return text;
	};
	const hits: string[] = [];
	for (const words of shellSegments(command)) {
		const ci = commandIndex(words);
		if (CD_COMMANDS.has(commandName(words[ci] ?? "")) && cdTarget(words, ci) === undefined) hits.push("~ (outside the project)");
		for (const v of words.flatMap(wordValues)) {
			if (UNCHECKABLE_TILDE.test(v)) hits.push(`${v} (a ~ form that cannot be checked)`);
			else if (v === "~") hits.push(outside(v) ?? "");
		}
	}
	// A search pattern names no path (#49), also here: `grep -rn '~/.npmrc' docs` reads docs only (#53 review I6). Nor does a `cd` to the
	// project root in another spelling (`isProjectRoot`: an 8.3 name, a link, #64), which the text alone puts outside.
	const words = shellWords(command);
	const roots = words.filter((w, i) => i > 0 && CD_COMMANDS.has(commandName(words[i - 1])) && isProjectRoot(cwd, w, process.platform));
	return [...new Set([...hits.filter(Boolean), ...pathsInCommand(cwd, command, outside, true, true, fsr, new Set([...notPathWords(command), ...roots]), LONG_TEXT_OPTIONS)])];
}

/**
 * The path-like words of a command (braces and globs expanded against `cwd`), each passed to `check`; what it returns,
 * deduplicated. `attached`: also the value of a short option written together with it (`-f/x`). `crew`: a crew role, so a brace
 * word with more than 64 expansions is reported instead of left as it is, and globs are matched through `fsr` (folders listed
 * once, within its budget) as bash matches them; for a person they go to node's globSync, as before.
 */
/** With Windows name rules a word with no `.` or `/` may still name a file: its 8.3 short name (`GITATT~1` is `.gitattributes`), which `RealPaths.real` expands (#97). */
const mayBeShortName = (w: string, fsr: RealPaths) => fsr.platform === "win32" && /~\d/.test(w);

function pathsInCommand(cwd: string, command: string, checkPath: (path: string) => string | undefined, attached = false, crew = false, fsr = new RealPaths(), notPaths = new Set<string>(), text = TEXT_OPTIONS): string[] {
	// Over the brace limit a crew role is refused; a person's word stays as it is, as before brace expansion was added.
	// A word that is no path (`notPaths`) becomes empty rather than dropped, so an option before it does not take the next word as its value.
	const words = shellWords(command).map((w) => (notPaths.has(w) ? "" : w)).flatMap((w) => expandBraces(w) ?? [crew ? `${w} (brace expansion too large to check)` : w]);
	// Each distinct path checked once: a long command often repeats them.
	const seen = new Map<string, string | undefined>();
	const check = (p: string) => (seen.has(p) ? seen.get(p) : seen.set(p, checkPath(p)).get(p));
	const hits = new Set<string>();
	const scan = (w: string) => {
		if (!w || /^[a-z][\w+.-]*:\/\//i.test(w) || /^[\w.+-]+@[\w.-]+$/.test(w)) return;
		if (w.includes("$")) {
			hits.add(`${w} (built from a variable, cannot be checked)`);
			return;
		}
		const glob = /[*?[]/.test(w);
		// A bare `*` names no path, unless the shell matches dotfiles (`bash -O dotglob -c 'cat *'`): then it reaches a `.env` (#75 review C3).
		const bare = !/[./\\]/.test(w) && !mayBeShortName(w, fsr);
		if (bare && !(glob && !fsr.skipDotfiles)) return;
		if (glob) {
			let matches: string[] = [];
			try {
				matches = crew || !fsr.skipDotfiles ? globPaths(cwd, w, fsr) : globSync(w, { cwd });
			} catch (e) {
				// A glob with too many matches, or over the budget, cannot be checked: the gate turns this into an ask.
				if (crew) throw e;
				if (bare) hits.add(`${w} (matches too many paths to check)`);
				matches = [];
			}
			for (const m of matches.length ? matches : [w.replace(/[*?]/g, "x")]) {
				const hit = check(m);
				if (hit) hits.add(hit);
			}
			return;
		}
		const hit = check(w);
		if (hit) hits.add(hit);
	};
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (text.has(w)) {
			i++;
			continue;
		}
		if (w.endsWith(" (brace expansion too large to check)")) {
			hits.add(w);
			continue;
		}
		const eq = w.match(/^(--?[\w-]+)=(.*)$/);
		const short = attached ? w.match(/^(-[A-Za-z])(.+)$/) : null;
		if ((eq && text.has(eq[1])) || (short && text.has(short[1]))) continue;
		if (eq) scan(eq[2]);
		// Flags may come first in a cluster: `-cf.env` and `-Dt.github/x` give every value after a leading letter (`f.env`, `.env`).
		else if (short) for (let k = 2; k < w.length && (k === 2 || /[A-Za-z]/.test(w[k - 1])); k++) scan(w.slice(k));
		else if (!w.startsWith("-")) scan(w);
	}
	return [...hits];
}

/**
 * Commands that send work outside the machine. Crew roles (CREW_ROLE set) may never run them:
 * the crew itself pushes, after a human approves.
 */
/**
 * Splits a command line into simple commands at ; && || | & and newlines, honouring quotes. A redirection's target stays a word, unless
 * `redirects` is false: then an output target (`>`, `>>`, `>|`, `&>`, `>&`, an fd number or `{var}` before it) is dropped, so it is never
 * read as a search start (`grep -r KEY > out` searches `.`), and an input file (`<`, `<>`) becomes its own `cat <file>` command, which the
 * readers' checks still see; a here-document's word is dropped (#55 follow-up).
 */
export function shellSegments(command: string, redirects = true, outputs?: { word: string; op: string; n: number }[]): string[][] {
	const segments: string[][] = [];
	let words: string[] = [];
	let cur = "";
	let quote: string | undefined;
	let inWord = false;
	let quoted = false; // the current word holds a quote: not an fd number
	let target: "out" | "in" | "doc" | undefined; // the next word is a redirection's target
	let targetOp = "";
	const endWord = () => {
		// `outputs`: each output target with its operator and the count of commands before its own (for the `cd`s that come first).
		if (inWord && target === "out") outputs?.push({ word: cur, op: targetOp, n: segments.length });
		if (inWord && target === "in") segments.push(["cat", cur]);
		else if (inWord && !target) words.push(cur);
		if (inWord) target = undefined;
		cur = "";
		inWord = false;
		quoted = false;
	};
	const endSegment = () => {
		endWord();
		if (words.length) segments.push(words);
		words = [];
		target = undefined;
	};
	let escaped = false;
	const chars = [...command];
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		// A redirection operator (`<(...)` and `>(...)` are process substitutions, read as before).
		if (!redirects && !escaped && !quote && (/[<>]/.test(ch) || (ch === "&" && chars[i + 1] === ">")) && chars[i + 1] !== "(") {
			if (inWord && !quoted && /^(\d+|\{\w+\})$/.test(cur)) [cur, inWord] = ["", false]; // `2>`, `{fd}>`: no word
			endWord();
			let op = ch;
			while (/[<>&]/.test(chars[i + 1] ?? "") || (op === ">" && chars[i + 1] === "|") || (op === "<<" && chars[i + 1] === "-")) op += chars[++i];
			target = op.startsWith("<<") ? "doc" : op === "<" || op === "<>" ? "in" : "out";
			targetOp = op;
			continue;
		}
		if (escaped) {
			escaped = false;
			if (ch !== "\n") {
				cur += ch;
				inWord = true;
			}
		} else if (ch === "\\" && quote !== "'") {
			escaped = true;
		} else if (quote) {
			if (ch === quote) quote = undefined;
			else cur += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			inWord = true;
			quoted = true;
		} else if (/[;|&\n()]/.test(ch)) endSegment();
		// Only bash's blanks: \r, \v, U+00A0 and the like are part of the word, as bash reads them.
		else if (/[ \t<>]/.test(ch)) endWord();
		else {
			cur += ch;
			inWord = true;
		}
	}
	endSegment();
	return segments;
}

const GIT_OUTBOUND = new Set(["push", "spush", "send-email", "request-pull"]);
/** git global options that take a separate value. */
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--list-cmds", "--attr-source"]);
/** gh global options that take a separate value. */
const GH_VALUE_OPTS = new Set(["-R", "--repo", "--hostname"]);
const GH_WRITE_VERBS = new Set([
	"create", "merge", "edit", "close", "reopen", "comment", "review", "delete", "upload", "run", "lock", "unlock",
	"transfer", "pin", "unpin", "develop", "archive", "unarchive", "rename", "sync", "fork", "set", "add", "remove",
	"cancel", "rerun", "enable", "disable", "ready", "revert", "update-branch",
]);
const WRAPPERS = new Set(["command", "env", "exec", "nohup", "time", "sudo", "xargs", "nice", "timeout", "stdbuf", "ionice"]);
/** A wrapper's options whose value is the next word. env's `-S` is not one: its value is the command line (isOutbound splits it). */
const WRAPPER_VALUE_OPTS: Record<string, string[]> = {
	env: ["-u", "--unset", "-C", "--chdir"], sudo: ["-u", "-g", "-C", "-D", "-p", "-R", "-r", "-T", "-t", "-U"], nice: ["-n", "--adjustment"], exec: ["-a"], time: ["-o", "-f", "--output", "--format"],
	xargs: ["-I", "-n", "-L", "-P", "-s", "-d", "-E", "-a", "--max-args", "--max-lines", "--max-procs", "--max-chars", "--delimiter", "--arg-file", "--process-slot-var"],
	timeout: ["-k", "-s", "--kill-after", "--signal"], stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"], ionice: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"],
};
/** Shell keywords and builtins that come before the real command word (`{ cd; }`, `if :; then cd; fi`, `builtin cd`). */
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done", "case", "esac", "in", "builtin", "coproc", "time", "exec", "nohup", "env", "command", "function", "select", "[[", "]]"]);
/** crew commands that act for a person (approve, merge, push, start, spend, remove their answers): a crew step must never run them. */
const CREW_PERSON_ONLY = new Set(["run", "approve", "reject", "resume", "delete", "publish", "merge", "pr-ready", "board", "fix-pr", "improve", "panel", "bench", "precedents"]);
/** Programs that run the crew CLI as an argument: `node .../crew/src/cli.ts merge`, `npx crew merge`. */
const JS_RUNNERS = new Set(["node", "npx", "bunx", "bun", "tsx", "deno", "npm", "pnpm", "yarn"]);
/** Nested scripts deeper than this (`sh -c "sh -c '...'"`) are not followed: the command counts as outbound (fails closed). */
const MAX_OUTBOUND_DEPTH = 4;
/** In the fallback only the rare words, so `cd crew && npm run build` still runs. */
const CREW_PERSON_RARE = ["merge", "pr-ready", "approve", "fix-pr", "publish"];

export function commandName(word: string): string {
	return word.replace(/\\/g, "/").split("/").pop()!.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/** The options a wrapper is known to take (#79 review I1): long ones by exact name, and the letters a short one may start with. */
const WRAPPER_OPTS: Record<string, { long: string[]; short: string }> = {
	env: { long: ["--ignore-environment", "--null", "--debug", "--split-string"], short: "i0vuCS" }, sudo: { long: ["--non-interactive", "--stdin", "--login", "--shell", "--set-home", "--background", "--preserve-env"], short: "bEHikKnPSsBugCDpRrTtU" },
	nice: { long: [], short: "n0123456789" }, exec: { long: [], short: "acl" }, time: { long: ["--portability", "--append", "--verbose", "--quiet"], short: "pavqof" }, command: { long: [], short: "pvV" }, nohup: { long: [], short: "" },
	xargs: { long: ["--null", "--no-run-if-empty", "--verbose", "--interactive", "--open-tty", "--exit", "--show-limits", "--replace", "--eof"], short: "0rtpxoielInLPsdEa" }, timeout: { long: ["--foreground", "--preserve-status", "--verbose"], short: "ksv" },
	stdbuf: { long: [], short: "ioe" }, ionice: { long: ["--ignore"], short: "cnpPut" },
};

/**
 * Index of the real command word, skipping VAR=x assignments, wrappers like env/command and shell keywords. `unknown` is set when a wrapper
 * has an option that is not in `WRAPPER_OPTS` (`nice --adj 5 rg`, `sudo --user x rg`): a value may be taken as the command, so the inner command
 * is unchecked (#79 review I1). `wrappers` lists the wrappers passed.
 */
function walkWrappers(words: string[]): { index: number; unknown: boolean; wrappers: string[] } {
	let i = 0;
	let wrapper = "";
	const wrappers: string[] = [];
	let unknown = false;
	let duration = false; // `timeout 5 cmd`: the first word that is no option is the duration, not the command (#72)
	while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(commandName(words[i])) || KEYWORDS.has(words[i]) || (i > 0 && words[i].startsWith("-")) || (duration && !words[i].startsWith("-")))) {
		if (WRAPPERS.has(commandName(words[i]))) {
			[wrapper, duration] = [commandName(words[i]), commandName(words[i]) === "timeout"];
			wrappers.push(wrapper);
		} else if (WRAPPER_VALUE_OPTS[wrapper]?.includes(words[i])) i++; // `env -u CREW_ROLE crew bench`: CREW_ROLE is no command
		else if (duration && !words[i].startsWith("-")) duration = false;
		else if (wrapper && words[i].startsWith("-") && words[i] !== "-" && words[i] !== "--") {
			const opts = WRAPPER_OPTS[wrapper];
			const long = words[i].startsWith("--");
			const known = long ? [...(opts?.long ?? []), ...(WRAPPER_VALUE_OPTS[wrapper] ?? [])].includes(words[i].split("=")[0]) : (opts?.short ?? "").includes(words[i][1]);
			if (opts && !known) unknown = true;
		}
		i++;
	}
	return { index: i, unknown, wrappers };
}

function commandIndex(words: string[]): number {
	return walkWrappers(words).index;
}

const CONTENT_READERS = new Set(["cat", "type", "head", "tail", "od", "hexdump", "xxd", "sort", "grep", "egrep", "fgrep", "rgrep", "ugrep", "rg", "ag", "ack", "wc", "git", "less", "more", "nl", "tac", "strings", "sed", "awk", "cut", "paste", "diff", "cmp", "bat", "jq", "base64", "tar", "bsdtar", "gtar", "zip", "unzip", "node", "python", "python3"]);

/** Words where a command the gate checks starts, after a program it does not know (#80): a content reader, `find`, `xargs`, `parallel`, a copier or archiver (#46, #73 review C7). */
const SUFFIX_STARTS = new Set([...CONTENT_READERS, "find", "xargs", "parallel", "cp", "rsync", "ln", "copy-item", "cpi", "pax", "cpio", "7z", "7za", "shar", "gzip", "bzip2", "xz", "zstd", "diff", "robocopy", "xcopy", "ditto"]);
/** Command words that hide no reader behind them: those, and `echo cat` (printed), a shell or `eval` (`shellScripts` reads its code), `ls`, `cd`. */
const NOT_WRAPPERS = new Set([...SUFFIX_STARTS, "ls", "dir", "pwd", "echo", "printf", "which", "where", "cd", "sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "cmd", "eval", "watch", "rush", "ssh"]);

/**
 * The commands a program the gate does not know may be running (#80): after a command word that is no reader, shell or known wrapper (`chronic`,
 * `setsid`, `doas`, `faketime`, `npx -y`, `npm exec --`, `docker run x`...), each suffix of its words that starts at a reader or `xargs` or
 * `parallel`. The credential checks run on these as on a command of their own; one that reads nothing changes nothing (`npm test`, `make`, `docker ps` have none).
 */
export function readerSuffixes(words: string[]): string[][] {
	const ci = commandIndex(words);
	if (ci >= words.length || NOT_WRAPPERS.has(commandName(words[ci]))) return [];
	// A bare `--` after the reader's name is dropped by wrappers like `npm exec` (`npm exec grep -- -r x` runs `grep -r x`): the suffix is read with and without it (review I2).
	return words.slice(ci + 1).flatMap((w, k) => {
		if (!SUFFIX_STARTS.has(commandName(w))) return [];
		const suffix = words.slice(ci + 1 + k);
		return suffix.includes("--") ? [suffix, suffix.filter((x, i) => i === 0 || x !== "--")] : [suffix];
	});
}

/**
 * The text a program the gate does not know may run as shell code (#80, review C4): the value of `-c`, `--call` or `--command` (`npx -c 'grep -r x .'`, `expect -c`), and
 * every other word that holds a blank or a shell operator (`tmux new -d 'grep -r x . > o'`, `sg grp '...'`, `mytool 'cat .env'`), after the command word.
 * `code`: the value of an option that runs code, so a word the shell builds there (`$cmd`) cannot be read; the others are probably text, read as code to be safe. `only`: just those values.
 * Nothing for a content reader, a shell or another command word the gate reads itself (`NOT_WRAPPERS`), nor for a word a known program reads as a pattern (`notPathsOf`).
 */
export function stringScripts(words: string[], only = false): { text: string; code: boolean }[] {
	const ci = commandIndex(words);
	if (ci >= words.length || NOT_WRAPPERS.has(commandName(words[ci]))) return [];
	const patterns = notPathsOf(words);
	const out: { text: string; code: boolean }[] = [];
	for (let i = ci + 1; i < words.length; i++) {
		const w = words[i];
		const attached = /^(--call|--command|-[A-Za-z]*c)=(.+)$/s.exec(w); // `npx --call=env`, `npx -yc=env`: one word, still code (#88 review C4, V1)
		if (attached) out.push({ text: attached[2], code: true });
		else if (/^(-[A-Za-z]*c|--call|--command)$/.test(w) && i + 1 < words.length) out.push({ text: words[++i], code: true });
		else if (!only && /\s|[;&|<>`]|\$\(/.test(w) && !patterns.includes(w)) out.push({ text: w.replace(/^(--[\w-]+=|-c)(?=\S)/, ""), code: false });
	}
	return out;
}

/**
 * Whether a simple command is `xargs` or `parallel` running a program that reads the files it is given (`ls -a | xargs grep FAKE`, `parallel rg
 * --hidden ::: FAKE`): the files come from stdin or after `:::`, which is not read here, so the command is unchecked (#79 review I3, I4).
 */
export function feedsContentReader(words: string[], segments: string[][] = [words], n = 0): boolean {
	const { index, wrappers } = walkWrappers(words);
	const name = commandName(words[index] ?? "");
	// The one exemption (#91 direction): a producer that names no credential feeding a program that prints no content (`docker ps -q | xargs docker stop`, `git ls-files | xargs wc -l`).
	if (wrappers.includes("xargs")) return SUFFIX_STARTS.has(name) && !feedsNamesOnly(segments, n);
	if (name === "parallel") return words.slice(index + 1).some((w) => SUFFIX_STARTS.has(commandName(w))) && !feedsNamesOnly(segments, n);
	return listsFromStdin(name, words.slice(index + 1));
}

/** pax's operands: the words that are no option and no option's value (`-f x`, `-x ustar`, `-s ,a,b,`; an attached value ends its cluster). */
function paxOperands(args: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const w = args[i];
		if (w === "--") out.push(...args.slice(i + 1)), (i = args.length);
		else if (w === "-" || !w.startsWith("-")) out.push(w);
		else if ([...w.slice(1)].findIndex((c) => "bfGopsTUx".includes(c)) === w.length - 2) i++;
	}
	return out;
}

/**
 * Whether archiver `name` with `args` gets the names of the files it packs from a list, usually stdin (`ls -a | tar -cf - -T -`, `find . | cpio -o`, `ls | zip -@ -`,
 * `pax -w` with no operand, `rsync --files-from=-`, `7z a x @list`): the files are not in the command, so the read is unchecked (#46, review C6).
 */
function listsFromStdin(name: string, args: string[]): boolean {
	const opts = args.filter((w) => w.startsWith("-") && w !== "-");
	const short = (re: RegExp) => opts.some((o) => /^-[^-]/.test(o) && re.test(o.slice(1)));
	const long = (full: string) => hasLong(name, opts, full);
	if (TARS.has(name)) return (short(/[cru]/) || long("--create") || long("--append") || long("--update") || /^[a-zA-Z]*[cru]/.test(args[0] ?? "")) && (short(/T/) || long("--files-from") || long("--files0-from"));
	if (name === "cpio") return short(/[op]/) || long("--create") || long("--pass-through");
	if (name === "zip") return opts.some((o) => /^-@/.test(o));
	if (name === "pax") return short(/w/) && (short(/r/) ? paxOperands(args).length <= 1 : paxOperands(args).length === 0); // `pax -rw dest` copies: its last operand is the destination (#88)
	if (name === "rsync") return long("--files-from");
	return /^(7z|7za|7zr|7zz|rar)$/.test(name) && args.some((w) => w.startsWith("@"));
}

/** Whether a simple command passes an option a wrapper is not known to take (`walkWrappers`). */
export function hasUnknownWrapperOption(words: string[]): boolean {
	return walkWrappers(words).unknown;
}

/** First non-option word after the command, skipping options that take a value. */
function subcommand(words: string[], from: number, valueOpts: Set<string>): number {
	let i = from;
	while (i < words.length && words[i].startsWith("-")) {
		const opt = words[i].split("=")[0];
		i += valueOpts.has(opt) && !words[i].includes("=") ? 2 : 1;
	}
	return i;
}

function segmentIsOutbound(words: string[]): boolean {
	const ci = commandIndex(words);
	const name = words[ci] ? commandName(words[ci]) : "";
	if (name === "git") {
		const si = subcommand(words, ci + 1, GIT_VALUE_OPTS);
		return GIT_OUTBOUND.has(words[si] ?? "");
	}
	if (name === "gh") {
		const gi = subcommand(words, ci + 1, GH_VALUE_OPTS);
		const group = words[gi] ?? "";
		const rest = words.slice(gi + 1);
		if (group === "api") {
			return rest.some(
				(w, k) =>
					/^(-X|--method)=?["']?(POST|PUT|PATCH|DELETE)$/i.test(w) ||
					/^-X(POST|PUT|PATCH|DELETE)$/i.test(w) ||
					((w === "-X" || w === "--method") && /^(POST|PUT|PATCH|DELETE)$/i.test(rest[k + 1] ?? "")) ||
					/^(-[fF]|--field|--raw-field|--input)(=|$)/.test(w) ||
					/^-[fF]\S/.test(w),
			);
		}
		const vi = subcommand(words, gi + 1, GH_VALUE_OPTS);
		return GH_WRITE_VERBS.has(words[vi] ?? "");
	}
	return false;
}

/**
 * Commands that send work outside the machine. Crew roles (CREW_ROLE set) may never run them:
 * the crew itself pushes, after a human approves. git and gh are parsed (global options, quoted
 * values, wrappers); other tools are matched by pattern.
 */
export const OUTBOUND: RegExp[] = [
	/\b(curl|wget)\b.*(\s-X\s*["']?(POST|PUT|PATCH|DELETE)|\s--request(?:=|\s+)["']?(POST|PUT|PATCH|DELETE)|\s(-d|--data\S*|--json|-F|--form\S*|--upload-file|-T|--post-data|--post-file)(\s|=|$))/i,
	/\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b.*-Method\s+["']?(Post|Put|Patch|Delete)/i,
	/\b(npm|bun|pnpm|yarn)\s+publish\b/i,
	/\b(vercel|railway|eas|netlify|fly|flyctl|wrangler|heroku|firebase)\b/i,
	/\bssh\b|\bscp\b|\bsftp\b|\brsync\b.*:/i,
];

/**
 * Fail-closed fallback for crew roles: strip quotes and backslashes, then treat any command that
 * mentions git together with an outbound verb, or gh together with a write verb, as outbound.
 * Catches forms the parser cannot follow (`g\it p\ush`, `env -u HOME git push`, aliases in eval...).
 * The price: a crew step cannot put the word "push" in a git command, e.g. a commit message. The crew rare words count only outside quotes.
 */
function mentionsOutbound(command: string): boolean {
	const flat = command.replace(/["'`\\]/g, "").toLowerCase();
	const words = new Set(flat.split(/[^a-z0-9._-]+/).filter(Boolean));
	if ((words.has("git") || words.has("git.exe")) && [...GIT_OUTBOUND].some((v) => words.has(v))) return true;
	if ((words.has("gh") || words.has("gh.exe")) && (words.has("api") ? /\b(post|put|patch|delete)\b|\s-[ff]|--(raw-)?field|--input/i.test(flat) : [...GH_WRITE_VERBS].some((v) => words.has(v)))) return true;
	// A quoted argument is data (`git commit -m "fix crew merge"`); where a shell runs one, isOutbound reads it (`shellScripts`).
	const bare = new Set(unquoted(command).replace(/[`\\]/g, "").toLowerCase().split(/[^a-z0-9._-]+/).filter(Boolean));
	if ((bare.has("crew") || /crew[/]src[/]cli\.ts/.test(unquoted(command).replace(/\\/g, "/"))) && CREW_PERSON_RARE.some((v) => bare.has(v))) return true;
	return false;
}

/** `command` with the text inside quotes (`'...'`, `"..."`, `$'...'`) as spaces. */
function unquoted(command: string): string {
	let out = "";
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (!quote && c === "\\") (out += c + (command[i + 1] ?? "")), i++;
		else if (quote) {
			if (c === "\\" && quote !== "'") i++;
			else if (c === quote) quote = "";
			out += " ";
		} else if (c === "'" || c === '"') (quote = c), (out += " ");
		else out += c;
	}
	return out;
}

export function isOutbound(command: string, depth = 0): boolean {
	// Too deep or too long to follow: fails closed (a crew role is refused, never sent to Jev unchecked).
	if (depth > MAX_OUTBOUND_DEPTH || command.length > MAX_CHECKED_COMMAND) return true;
	if (OUTBOUND.some((p) => p.test(command)) || mentionsOutbound(command) || runsPersonOnlyCrew(command)) return true;
	// Command substitutions inside double quotes run too (`echo "$(crew run)"`); unquoted ones are already segments of their own.
	if (substitutions(command).some((sub) => isOutbound(sub, depth + 1))) return true;
	for (const words of shellSegments(command)) {
		if (segmentIsOutbound(words)) return true;
		// Quoted text is data, except where a program runs it as shell code (`bash -c "git push"`, `eval "crew run"`).
		const scripts = shellScripts(words);
		if (!scripts || scripts.some((sc) => sc !== command && isOutbound(sc, depth + 1))) return true;
	}
	return false;
}

/** Programs that run a `-c` (or `--command`) value as shell code. */
const C_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su", "runuser", "script", "flock"]);

/**
 * The words of a simple command that a program runs as shell code, wherever it stands (also after `xargs` or `find -exec`): the value of
 * `-c` for sh, bash, zsh, dash, ksh, fish, su, runuser, script and flock; everything after `eval`, `watch`, `parallel` (GNU and
 * moreutils), `rush`, ssh's host, PowerShell's
 * `-Command`/`-c` and cmd's `/c` or `/k`; env's `-S` value (also written onto the option, with the words after it). Undefined for
 * PowerShell's `-EncodedCommand`, which cannot be read (fails closed).
 */
function shellScripts(words: string[]): string[] | undefined {
	const out: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const name = commandName(words[i]);
		const rest = words.slice(i + 1);
		const at = (re: RegExp) => rest.findIndex((w) => re.test(w));
		if (C_RUNNERS.has(name)) {
			const k = at(/^(-[A-Za-z]*c[A-Za-z]*|--command)$/);
			const eq = rest.find((w) => w.startsWith("--command="));
			if (eq) out.push(eq.slice("--command=".length));
			if (k >= 0) out.push(rest.slice(k + 1).find((w) => !w.startsWith("-")) ?? "");
		} else if (name === "eval") out.push(rest.join(" ")); // every word is the command's: `eval rg --hidden x` keeps `--hidden` (#72)
		else if (name === "watch" || name === "parallel" || name === "rush") {
			// Leading options (and a value of watch's `-n`) are the program's own; the command after them keeps its options (#72). Each job runs in a shell.
			let k = 0;
			while (k < rest.length && rest[k].startsWith("-")) k += name === "watch" && /^(-n|--interval)$/.test(rest[k]) ? 2 : 1;
			out.push(rest.slice(k).join(" "));
		}
		else if (name === "ssh") out.push(rest.join(" "));
		else if (name === "pwsh" || name === "powershell") {
			if (at(/^-e(c|n|nc|nco|ncod|ncode|ncoded|ncodedc|ncodedco|ncodedcom|ncodedcomm|ncodedcomma|ncodedcomman|ncodedcommand)?$/i) >= 0) return undefined;
			const k = at(/^-c(o|om|omm|omma|omman|ommand)?$/i);
			if (k >= 0) out.push(rest.slice(k + 1).join(" "));
		} else if (name === "cmd") {
			const k = at(/^\/[ck]$/i);
			if (k >= 0) out.push(rest.slice(k + 1).join(" "));
		} else if (name === "iex" || name === "invoke-expression") out.push(rest.filter((w) => !w.startsWith("-")).join(" "));
		else if (name === "start-process" || name === "saps" || name === "start") {
			// `Start-Process gh -ArgumentList 'auth token'` (or `-FilePath gh`, `-Args a,b`): the program and its arguments as one line.
			const file = rest.find((w, k) => !w.startsWith("-") && !/^-(a|ar|arg|args|argu|argum|argume|argumen|argument|argumentl|argumentli|argumentlis|argumentlist)$/i.test(rest[k - 1] ?? "")) ?? "";
			const k = at(/^-(a|ar|arg|args|argu|argum|argume|argumen|argument|argumentl|argumentli|argumentlis|argumentlist)$/i);
			if (k >= 0) out.push(`${file} ${rest.slice(k + 1).filter((w) => !w.startsWith("-")).join(" ").replace(/,/g, " ")}`);
		} else if (name === "git") {
			// A git alias runs its value: `-c alias.x=<v>` before the subcommand, `!<v>` as shell code, else as `git <v>`. Defining one with
			// `git config alias.x '!...'` runs a shell later, which cannot be read here (fails closed); a plain value is `git <v>`.
			const si = subcommand(words, i + 1, GIT_VALUE_OPTS);
			for (let k = i + 1; k < si; k++) {
				// `--config-env=alias.x=VAR` takes the value from the environment, which cannot be read (fails closed).
				if (words[k].startsWith("--config-env") && /^alias\./i.test(words[k].includes("=") ? words[k].slice(words[k].indexOf("=") + 1) : (words[k + 1] ?? ""))) return undefined;
				const v = words[k] === "-c" ? (words[k + 1] ?? "") : "";
				const m = /^alias\.([^=]*)=(.*)$/is.exec(v);
				// git appends the words after the alias to its value: `git -c alias.c=config c --get credential.helper`.
				const tail = m && m[1].toLowerCase() === (words[si] ?? "").toLowerCase() ? ` ${words.slice(si + 1).join(" ")}` : "";
				if (m) out.push(m[2].startsWith("!") ? m[2].slice(1) + tail : `git ${m[2]}${tail}`);
			}
			if (words[si] === "config") {
				const k = words.findIndex((w, j) => j > si && /^alias\./i.test(w));
				const v = k >= 0 ? words[k + 1] : undefined;
				if (v !== undefined && v.startsWith("!")) return undefined;
				if (v !== undefined) out.push(`git ${v}`);
			}
			// `git submodule foreach <command>` runs the command in a shell in each submodule (#58): read as `sh -c` is; an option it does not know fails closed.
			let k = si + 1;
			while (words[si] === "submodule" && /^(-q|--quiet)$/.test(words[k] ?? "")) k++;
			if (words[si] === "submodule" && words[k] === "foreach") {
				for (k++; /^-/.test(words[k] ?? "") && words[k] !== "--"; k++) if (!/^(-q|--quiet|--recursive)$/.test(words[k])) return undefined;
				out.push(words.slice(words[k] === "--" ? k + 1 : k).join(" "));
			}
		} else if (name === "env") {
			const k = at(/^(-[A-Za-z]*S|--split-string(=|$))/);
			const opt = rest[k] ?? "";
			const value = opt.replace(/^(-[A-Za-z]*S|--split-string=?)/, "");
			if (k >= 0) out.push([value || (rest[k + 1] ?? ""), ...rest.slice(k + (value ? 1 : 2))].join(" "));
		}
	}
	return out;
}

/**
 * `segments` with the segments of each script a command runs (`shellScripts`: `bash -c`, `eval`, `env -S`, a git alias...) put right after it,
 * nested scripts too, so every recursive-reader, history and glob check also reads the inner command (#72). Undefined when that cannot be
 * done (fails closed): a script that cannot be read (PowerShell's `-EncodedCommand`), nesting past `MAX_OUTBOUND_DEPTH`, or an inner command
 * word built by the shell (`$cmd`, a backtick). `texts` collects the text of every script found, for the path scans (#75 review C3).
 */
export function withNested(segments: string[][], depth = 0, texts: string[] = []): string[][] | undefined {
	const out: string[][] = [];
	for (const words of segments) {
		out.push(words, ...readerSuffixes(words));
		const scripts = shellScripts(words);
		const guessed = scripts ? stringScripts(words) : [];
		if (!scripts || ((scripts.length || guessed.length) && depth >= MAX_OUTBOUND_DEPTH)) return undefined;
		for (const [script, known, code] of [...scripts.map((s) => [s, true, true] as const), ...guessed.map((g) => [g.text, false, g.code] as const)]) {
			if (known) texts.push(script);
			const inner = shellSegments(script, false);
			if (code && inner.some((w) => /[$`]/.test(w[commandIndex(w)] ?? ""))) return undefined;
			const nested = withNested(inner, depth + 1, texts);
			if (!nested) return undefined;
			out.push(...nested);
		}
	}
	out.push(...powershellTreeReads(segments));
	return out;
}

/**
 * #87: the command lines a shell runs from a process substitution (`bash <(echo 'env')`, `source <(printf 'grep -r x .')`, `. <(...)`): the words of the `echo` or `printf` inside it. Undefined when a shell
 * gets one whose output cannot be known (`bash <(cat x.sh)`, `<(curl u)`): fails closed. Other programs may get `<(...)` (`diff <(ls) <(ls src)`); its commands are read as commands already.
 */
export function processSubstitutionScripts(command: string): string[] | undefined {
	const tokens = lexShell(command);
	const out: string[] = [];
	let words: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if ("word" in t) {
			words.push(t.word);
			continue;
		}
		const open = t.op === "<" && "op" in (tokens[i + 1] ?? {}) && (tokens[i + 1] as { op: string }).op === "(";
		if (!open) {
			if (ENV_STARTS.has(t.op)) words = [];
			continue;
		}
		let depth = 0;
		let j = i + 1;
		for (; j < tokens.length; j++) {
			const o = (tokens[j] as { op?: string }).op;
			if (o === "(" || o === "$(") depth++;
			else if (o === ")" && --depth === 0) break;
		}
		const inner = tokens.slice(i + 2, j);
		i = j;
		if (!/^(sh|bash|zsh|dash|ksh|fish|source|\.)$/.test(commandName(words[commandIndex(words)] ?? ""))) continue;
		const innerWords = inner.flatMap((x) => ("word" in x ? [x.word] : []));
		if (innerWords.length !== inner.length || !/^(echo|printf)$/.test(commandName(innerWords[0] ?? ""))) return undefined;
		out.push(innerWords.slice(1).filter((w) => !w.startsWith("-")).join(" ").replace(/\\n/g, "\n"));
	}
	return out;
}

/**
 * `nested` (`withNested`) with the commands of each process-substitution script of `command` and of the scripts it runs (`texts`, as `withNested` collects them), read as commands too
 * (#87); undefined when one cannot be read (fails closed).
 */
export function withProcessSubstitutions(command: string, nested: string[][] | undefined, texts: string[], depth = 0): string[][] | undefined {
	if (!nested || depth > MAX_OUTBOUND_DEPTH) return undefined;
	const out = [...nested];
	for (const text of [command, ...texts]) {
		const scripts = processSubstitutionScripts(text);
		if (!scripts) return undefined;
		for (const sc of scripts) {
			const inner = withProcessSubstitutions(sc, withNested(shellSegments(sc, false)), [], depth + 1);
			if (!inner) return undefined;
			out.push(...inner);
		}
	}
	return out;
}

/** PowerShell's (and bash's) listers, and the commands that read the files a listing gives them. */
const PS_LISTERS = new Set(["get-childitem", "gci", "ls", "dir"]);
const PS_READERS = new Set(["select-string", "sls", "get-content", "gc", "cat", "type", "copy-item", "cpi", "copy", "compress-archive", "more"]);
/**
 * A recursive listing (`Get-ChildItem -Recurse`, `gci -r`, `ls -r`, `dir -s`, any abbreviation) in a command that also holds a reader of files (`| Select-String x`,
 * `| Get-Content`, `-Path (gci -r)`, `| % { gc $_ }`) is read as `grep -r` over the listing's paths (`.` for none): the gate sees no file the reader gets (#46, review C9).
 * `segments` split at `|` and `(`, so the reader may be in any of them; a listing that no reader follows reads nothing.
 */
/** A recursive PowerShell lister's switch: `-Recurse`, `-s`, `-Depth`, any abbreviation, with a `:value` too. */
const PS_RECURSE = /(^|\s)-(r(e(c(u(r(se?)?)?)?)?)?|s|de(p(th?)?)?)(:\S*)?(\s|$)/i;
function powershellTreeReads(segments: string[][]): string[][] {
	if (!segments.some((w) => w.some((x) => PS_READERS.has(commandName(x))))) return [];
	return segments.flatMap((words) => {
		const ci = commandIndex(words);
		const rest = words.slice(ci + 1);
		if (!PS_LISTERS.has(commandName(words[ci] ?? "")) || !rest.some((w) => PS_RECURSE.test(w)) || psNameFilterMissesCredentials(rest)) return [];
		return [["grep", "-r", "-e", "x", "--", ...psListerStarts(rest)]];
	});
}
/** The folders a PowerShell lister's words name: the words that are no option and no value of `-Depth`, `-Filter`, `-Include`, `-Exclude` or `-Attributes` (`.` for none). */
function psListerStarts(rest: string[]): string[] {
	const paths = rest.filter((w, k) => !w.startsWith("-") && !/^-(de(p(th?)?)?|fil(t(er?)?)?|i(n(c(l(u(de?)?)?)?)?)?|e(x(c(l(u(de?)?)?)?)?)?|att(r(i(b(u(t(es?)?)?)?)?)?)?)$/i.test(rest[k - 1] ?? "")).flatMap((w) => w.split(","));
	return paths.length ? paths : ["."];
}
/** Whether a lister's `-Filter` or `-Include` values all miss a credential file name (`-Filter *.ts`): the listing cannot reach one (#88 review I5). */
function psNameFilterMissesCredentials(rest: string[]): boolean {
	const globs = rest.flatMap((w, k) => (/^-(fil(t(er?)?)?|i(n(c(l(u(de?)?)?)?)?)?)$/i.test(rest[k - 1] ?? "") ? w.split(",") : /^-(fil(t(er?)?)?|inc(l(u(de?)?)?)?):./i.test(w) ? w.slice(w.indexOf(":") + 1).split(",") : []));
	return globs.length > 0 && globs.every((g) => !CREDENTIAL_SAMPLES.some((c) => fnmatch(g.toLowerCase(), c.toLowerCase())));
}
/**
 * #88 review C8, C9: in PowerShell a listing that feeds a reader in the same statement (`gci | gc`, `sls . (ls)`, `gc (gci -File)`, `gci | Compress-Archive`) reads the top level of the listed folder,
 * and `[IO.Compression.ZipFile]::CreateFromDirectory(dir, zip)` packs a whole folder. The first credential file there, or undefined; "unchecked" past the budget. A recursive listing is `powershellTreeReads`.
 */
export function powershellListingReads(cwd: string, command: string, fsr: RealPaths, budget = { left: WALK_ENTRIES }): string | undefined {
	const flat: string[][] = [];
	const found: { at: number; starts: string[] }[] = [];
	for (const statement of command.split(/;|&&|\|\||\r?\n/)) {
		const segs = shellSegments(statement, false);
		const base = flat.length;
		flat.push(...segs);
		if (!segs.some((w) => PS_READERS.has(commandName(w[commandIndex(w)] ?? "")))) continue;
		segs.forEach((w, k) => {
			const ci = commandIndex(w);
			if (PS_LISTERS.has(commandName(w[ci] ?? "")) && !PS_RECURSE.test(w.slice(ci + 1).join(" ")) && !psNameFilterMissesCredentials(w.slice(ci + 1))) found.push({ at: base + k, starts: psListerStarts(w.slice(ci + 1)) });
		});
	}
	const zip = /CreateFromDirectory\s*\(\s*(?:(['"])([^'"]*)\1)?/i.exec(command);
	if (zip) found.push({ at: flat.length, starts: [zip[2] || "."] });
	try {
		for (const { at, starts } of found) {
			const dirs = foldersAfterCds(cwd, flat, at, fsr);
			if (dirs === null) return "unchecked";
			for (const dir of [cwd, ...(dirs ?? [])]) {
				const hit = topCredential(dir, starts, fsr) ?? (zip && at === flat.length ? recursiveCredentialRead(dir, ["grep", "-r", "-e", "x", "--", ...starts], fsr, budget, dir !== cwd) : undefined);
				if (hit !== undefined) return hit;
			}
		}
	} catch {
		return "unchecked";
	}
	return undefined;
}

/** The text of each `$(...)`, backtick and `<(...)` substitution outside single quotes (inside double quotes too, where it still runs). */
function substitutions(command: string): string[] {
	const out: string[] = [];
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = "";
		} else if (c === "\\") i++;
		else if (c === "'" && !quote) quote = "'";
		else if (c === '"') quote = quote ? "" : '"';
		else if (c === "`") {
			const end = command.indexOf("`", i + 1);
			out.push(command.slice(i + 1, end < 0 ? undefined : end));
			i = end < 0 ? command.length : end;
		} else if ((c === "$" || (c === "<" && !quote)) && command[i + 1] === "(") {
			let depth = 0;
			let j = i + 1;
			for (; j < command.length; j++) if (command[j] === "(") depth++; else if (command[j] === ")" && --depth === 0) break;
			out.push(command.slice(i + 2, j));
			i = j;
		}
	}
	return out;
}

/**
 * Whether a command runs one of crew's person-only commands anywhere, whatever wraps it (#45): in each simple command as the shell reads
 * it (`lexShell`: also inside backticks, `$(...)`, `<(...)`, after `find -exec` or `xargs`), a word that is the crew CLI (`isCrewCli`)
 * with a person-only subcommand, or `issues` and `--file`, anywhere after it. Wider than needed on purpose (`echo crew run` counts).
 */
function runsPersonOnlyCrew(command: string): boolean {
	let words: string[] = [];
	let raws: string[] = []; // with backslashes, for a Windows path (`C:\\bin\\crew.cmd`)
	for (const t of [...lexShell(command), { op: ";" }]) {
		if ("word" in t) {
			words.push(t.word);
			raws.push(t.raw);
			continue;
		}
		const at = words.findIndex((w, k) => isCrewCli(w, words[k - 1] ?? "") || isCrewCli(raws[k], words[k - 1] ?? ""));
		const after = at < 0 ? [] : words.slice(at + 1);
		if (after.some((w) => CREW_PERSON_ONLY.has(w)) || (after.includes("issues") && after.includes("--file"))) return true;
		words = [];
		raws = [];
	}
	return false;
}

/** The crew CLI: `crew`, a path ending in `/crew`, `crew.cmd` (`.exe`, `.bat`, `.ps1`), crew's own `crew/src/cli.ts` or `crew/dist/cli.js`, or a `cli.ts` a JS runner starts. */
function isCrewCli(word: string, before: string): boolean {
	const w = word.replace(/\\/g, "/");
	return commandName(w) === "crew" || /(^|\/)crew\/(src|dist)\/cli\.[cm]?[jt]s$/i.test(w) || (JS_RUNNERS.has(commandName(before)) && /(^|\/)cli\.[cm]?[jt]s$/i.test(w));
}

/**
 * crew's own state is all of its home folder (CREW_HOME, and ~/.crew) except these, where steps work: job worktrees, and
 * `crew improve` trials (worktrees too, and the skill copies a trial reads). The rest holds the panel token, the settings that
 * can skip approvals, job, list run and grant files, git pins, push URLs and proposals: a step that reads the token can drive
 * the panel (approve its own job, merge); one that writes the rest can skip its own approvals.
 */
const CREW_WORK_DIRS = ["worktrees", "trials"];
const WORK_DIR = "(worktrees|trials)([^\\w.-]|$)";

/** Text check (cheap, and it sees paths no resolver can: `$HOME/.crew/x`, a Windows path on Linux). `crewHome`: CREW_HOME. */
export function touchesCrewState(text: string, crewHome?: string): boolean {
	// JSON doubles each backslash, and a Windows path may use either separator.
	const flat = text.replace(/[\\/]+/g, "/");
	if (new RegExp(`(^|[^\\w.-])\\.crew/(?!${WORK_DIR})`, "i").test(flat)) return true;
	if (!crewHome) return false;
	const home = crewHome.replace(/[\\/]+/g, "/").replace(/\/$/, "");
	if (home.length <= 1) return false;
	return new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!/${WORK_DIR})(?![\\w.-])`, "i").test(flat);
}

/** crew's home folders: CREW_HOME when set, and ~/.crew always. */
export function crewHomes(crewHome?: string): string[] {
	return [...new Set([crewHome, join(homedir(), ".crew")].filter((h): h is string => !!h))];
}

/** Whether absolute path `abs` lies in crew's state under `home`. `windows`: compare as Windows does (either separator, any case). */
export function inCrewState(abs: string, home: string, windows = process.platform === "win32"): boolean {
	const p = windows ? win32 : posix;
	const rel = p.relative(home, abs).replace(/\\/g, "/");
	if (rel === ".." || rel.startsWith("../") || p.isAbsolute(rel)) return false;
	const first = rel.split("/")[0];
	return !CREW_WORK_DIRS.includes(windows ? first.toLowerCase() : first);
}

/** The crew homes as given and where they really point. A relative CREW_HOME cannot be checked: it throws, and the caller blocks. */
function crewRoots(homes: string[], fsr: RealPaths): string[] {
	return [...new Set(homes.flatMap((h) => {
		if (!isAbsolute(h)) throw new Error(`CREW_HOME ${h} is not an absolute path, so nothing can be checked`);
		return [resolve(h), fsr.real(resolve(h))];
	}))];
}

const SEP = sep === "\\" ? /[\\/]+/ : /\/+/;

/** Where `raw` leads as the kernel walks it from `dir`: a `..` after a symlink goes to the parent of the link's target. */
function physicalTarget(dir: string, path: string, fsr: RealPaths): string {
	const raw = shellDrivePath(path, fsr.platform === "win32"); // Git Bash hands git.exe `/c/x` as `C:/x`
	const { root } = parse(raw);
	let cur = root ? resolve(dir, root) : dir;
	let pending: string[] = [];
	for (const seg of raw.slice(root.length).split(SEP)) {
		if (seg === "..") {
			cur = dirname(fsr.real(join(cur, ...pending)));
			pending = [];
		} else if (seg && seg !== ".") pending.push(seg);
	}
	return fsr.real(join(cur, ...pending));
}

/** The crew-state path `raw` names from `dir`: as Pi resolves it, through symlinks/junctions, and as the kernel walks `..`. */
function stateTarget(dir: string, raw: string, roots: string[], fsr: RealPaths): string | undefined {
	const p = piPath(raw);
	const abs = resolve(dir, p);
	const real = fsr.real(abs);
	// Without a `..` the kernel's walk ends where real() does.
	const walked = /(^|[\\/])\.\.([\\/]|$)/.test(p) ? physicalTarget(dir, p, fsr) : real;
	for (const t of new Set([abs, real, walked])) if (roots.some((r) => inCrewState(t, r))) return t;
	return undefined;
}

/** The crew-state path `raw` names, resolved against `cwd`, or undefined. Throws for a relative CREW_HOME. */
export function crewStatePath(cwd: string, raw: string, homes: string[], fsr = new RealPaths()): string | undefined {
	return stateTarget(cwd, raw, crewRoots(homes, fsr), fsr);
}

const GLOB_CHARS = /[*?[]/;
/** More matches than this for one glob segment, or one glob, and the gate does not try: it blocks. */
const GLOB_LIMIT = 5000;
/** Folders read plus names compared, for all globs of one command together: over it the gate stops and blocks. */
const GLOB_BUDGET = 50_000;

/** One glob segment as bash matches a name (here also a leading dot). A `[[:class:]]` matches anything. */
function segmentMatcher(seg: string): { test(name: string): boolean } {
	return seg.includes("[:") ? { test: () => true } : globMatcher(seg, true);
}

/** Whether `child` is `parent` or inside it. */
function isUnder(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/** The paths a glob matches from `dir`, walked as the kernel does; a string when it cannot be checked. */
function globTargets(dir: string, pattern: string, roots: string[], budget: { left: number }, fsr: RealPaths, dots = true): string[] | string {
	const { root } = parse(pattern);
	let paths = [root ? resolve(dir, root) : dir];
	for (const seg of pattern.slice(root.length).split(SEP)) {
		if (!seg || seg === ".") continue;
		if (seg === "..") paths = paths.map((p) => dirname(fsr.real(p)));
		else if (!GLOB_CHARS.test(seg)) paths = paths.map((p) => join(p, seg));
		else {
			// With globstar `**` goes down any depth: a crew home below one of these folders could be reached.
			if (seg.includes("**") && paths.some((p) => roots.some((r) => isUnder(r, p)))) return `${pattern} (** above the crew home cannot be checked)`;
			const re = segmentMatcher(seg);
			const next: string[] = [];
			for (const p of paths) {
				const names = fsr.names(p) ?? []; // not a folder, or gone: bash matches nothing there either
				budget.left -= names.length + 1;
				// Without `dots` a name that starts with a dot needs a segment that starts with one (`[` stays: bash versions differ; fails closed).
				for (const n of names) if (re.test(n) && (dots || !n.startsWith(".") || ".[".includes(seg[0]))) next.push(join(p, n));
			}
			if (next.length > GLOB_LIMIT || budget.left < 0) return `${pattern} (matches too many paths to check)`;
			paths = next;
		}
	}
	return paths;
}

/** A crew command's glob word as bash expands it (paths through `fsr`); too many matches cannot be checked: it throws. */
function globPaths(cwd: string, word: string, fsr: RealPaths): string[] {
	// The word as written (bash) and as Pi's path code rewrites it (#69).
	return [...new Set([word, piPath(word)])].flatMap((form) => {
		const found = globTargets(cwd, form, [], { left: GLOB_BUDGET }, fsr, !fsr.skipDotfiles);
		if (typeof found === "string") throw new Error(found);
		return [...found, form]; // also the word itself: bash passes a glob that matches nothing on as it is, and a quoted `[x]` is literal
	});
}

/**
 * Whether bash expands `*` and `?` in `command` without dotfiles (its default): no `dotglob`, `GLOBIGNORE`, `shopt`, `-O`, `BASHOPTS`, `SHELLOPTS`, no
 * `source`, `eval` or `.` that may set one, nothing that sets a variable from data (`read`, `mapfile`, `let`, arithmetic, subscripts, `${x:..}`, `declare -i`), no other shell started in it (`zsh -c 'cat *(D)'`, `setopt`, `globdots`), and none set in the
 * environment (`BASH_ENV` runs a file). Set `RealPaths.skipDotfiles` from it (#66). `shell`: Pi's settings (`piShells`); the rule holds only when
 * `shellPath` is bash (or unset, Pi's default) and `shellCommandPrefix`, run before every command, passes the same rule; null (a settings
 * file that cannot be read) never holds (#75 item 3).
 */
export const bashSkipsDotfiles = (command: string, shell: { shellPath?: string; shellCommandPrefix?: string } | null = {}): boolean => {
	if (!shell || (shell.shellPath && commandName(shell.shellPath) !== "bash") || (shell.shellCommandPrefix && !bashSkipsDotfiles(shell.shellCommandPrefix))) return false;
	// Quotes and backslashes go first: `GLOB''IGNORE` and `dot\glob` are the names bash reads (#66 review C2).
	const bare = command.replace(/['"\\]/g, "");
	// A builtin that sets a variable from a quoted or expanded word (`export "$n"=x`, `printf -v "$n" x`) may set an off-switch: unsure, so dotfiles stay in.
	const setsUnseen = command.split(/[;&|\n(]/).some((seg) => /(^|\s)(declare|export|typeset|local|readonly|printf\s+-v|read|mapfile|readarray|let)(\s|$)/.test(seg.replace(/['"\\]/g, "")) && /[$'"`\\]/.test(seg));
	// Anything that can set a variable from data or by indirection may set an off-switch under a name the gate cannot read: `read v < f; (( v ))`
	// evaluates the file's text as an assignment, as do `a[v]=0`, `[[ v -eq 0 ]]`, `${y:v}`, `$[v]`, `declare -i`, `let` and a nameref (#79 review C4).
	// So the rule holds only when none of these forms is in the command, not when a list of known ones is absent.
	const dataSets = /\(\(|\$\[|\[\[|\$\{|\w\[|(^|[\s;&|(])(read|mapfile|readarray|let)(\s|$)|(^|[\s;&|(])(declare|typeset|local)\s+-\w*[in]/.test(bare);
	return !setsUnseen && !dataSets && !/dotglob|globignore|shopt|bashopts|shellopts|setopt|globdots/i.test(bare) && !/(^|[\s;&|(])-O/.test(bare) && !/(^|[\s;&|(])set\s+[-+]o/.test(bare)
		&& !/(^|[\s;&|(])(zsh|ksh|fish|csh|tcsh|pwsh|powershell)(\s|$)/i.test(bare)
		&& !/(^|[\s;&|(])(source|eval)(\s|$)|(^|[;&|(])\s*\.\s/.test(bare) && !process.env.GLOBIGNORE && !process.env.BASH_ENV && !process.env.BASHOPTS && !process.env.SHELLOPTS;
};

/** The paths a word names: a Pi tool's path (`fsr.literal`) is one path, never a glob (#67); a shell word with glob characters is expanded. */
function wordPaths(cwd: string, word: string, fsr: RealPaths): string[] {
	return fsr.literal || !GLOB_CHARS.test(word) ? [word] : globPaths(cwd, word, fsr);
}

/**
 * Bash brace expansion of a word: `{a,b}` gives both, `{1..9}` becomes the wildcard `*`. Undefined when it gives more than
 * `limit` words. Braces bash would leave alone (`{x}`) stay.
 */
export function expandBraces(word: string, limit = 64): string[] | undefined {
	const out: string[] = [];
	const todo = [word];
	while (todo.length) {
		const w = todo.pop()!;
		const b = firstBrace(w);
		if (!b) out.push(w);
		else for (const alt of b.alts) todo.push(w.slice(0, b.start) + alt + w.slice(b.end + 1));
		if (out.length + todo.length > limit) return undefined;
	}
	return out;
}

function firstBrace(w: string): { start: number; end: number; alts: string[] } | undefined {
	for (let i = w.indexOf("{"); i >= 0; i = w.indexOf("{", i + 1)) {
		const cuts: number[] = [];
		for (let j = i, depth = 0; j < w.length; j++) {
			if (w[j] === "{") depth++;
			else if (w[j] === "," && depth === 1) cuts.push(j);
			else if (w[j] === "}" && --depth === 0) {
				const bounds = [i, ...cuts, j];
				if (cuts.length) return { start: i, end: j, alts: bounds.slice(1).map((c, k) => w.slice(bounds[k] + 1, c)) };
				if (/^[^{}]*\.\.[^{}]*$/.test(w.slice(i + 1, j))) return { start: i, end: j, alts: ["*"] };
				break;
			}
		}
	}
	return undefined;
}

/** What a shell word can carry as a path: itself, an `x=` value (and its `:` parts, as in PATH=a:b), a `-x` attached value. */
function wordValues(w: string): string[] {
	const eq = w.includes("=") ? w.slice(w.indexOf("=") + 1) : undefined;
	const attached = /^-[A-Za-z]./.test(w) ? w.slice(2) : undefined;
	return [...new Set([w, ...(eq === undefined ? [] : [eq, ...eq.split(":")]), ...(attached === undefined ? [] : [attached])])].filter(Boolean);
}

/** `~user`, `~+`, `~-`, `~N`: bash expands them to folders the gate cannot know. Only `~` and `~/...` can be checked. */
const UNCHECKABLE_TILDE = /^~(?![/\\]|$)/;

/** Commands that change the shell's folder for the rest of the line (bash and PowerShell names). */
const CD_COMMANDS = new Set(["cd", "pushd", "popd", "chdir", "set-location", "push-location", "pop-location", "sl"]);
/** Commands that run text the gate cannot follow as shell: the folder they leave the shell in is unknown. */
const RUNS_SCRIPT = new Set(["eval", "source", "."]);
/**
 * Variables and shell options that change where `cd` goes or run code the command does not show: BASH_ENV/ENV and
 * `--rcfile`/`--init-file` run a file at shell start, PROMPT_COMMAND runs before each prompt.
 */
const HIDDEN_CODE_VARS = /\b(CDPATH|BASH_ENV|ENV|PROMPT_COMMAND)\b|--(rcfile|init-file)\b/;
/** Builtins that make later words run other code: aliases (with `shopt -s expand_aliases`), traps, builtins loaded from a file. */
const HIDDEN_CODE_COMMANDS = new Set(["alias", "shopt", "trap", "enable"]);
/** A loop or a function runs its `cd` any number of times, which a single pass cannot follow. */
const REPEATS = /(^|[\s;&|(){}])(for|while|until|select|function)(?=\s|$)|[\w.:-]\s*\(\s*\)/;

/**
 * Why a `cd` (`name`, target `to`) cannot be followed, or undefined: `popd`, a `cd -`, `~user`, a variable or a glob go where the gate cannot know,
 * and with CDPATH set `cd x` may go to <CDPATH entry>/x: only a target bash never looks up in CDPATH can be followed.
 */
function cdCannotBeFollowed(name: string, to: string | undefined): string | undefined {
	if (name.startsWith("pop") || (name === "pushd" && to === undefined) || to === "-" || /^[+-]\d+$/.test(to ?? "") || /[$`*?[{]/.test(to ?? "") || UNCHECKABLE_TILDE.test(to ?? "")) return "cd target cannot be followed";
	if (process.env.CDPATH && to !== undefined && !/^[./~]/.test(to) && !isAbsolute(to)) return "CDPATH is set, so the cd target cannot be followed";
	return undefined;
}

/** Where a `cd` segment's target is, or undefined when there is none (bash then goes to `~`). `--` ends the options. */
function cdTarget(words: string[], ci: number): string | undefined {
	const args = words.slice(ci + 1);
	const end = args.indexOf("--");
	return end >= 0 ? args[end + 1] : args.find((w) => w === "-" || !w.startsWith("-"));
}

/**
 * The crew-state path a shell command names: every word and value (`x=`, `-x`), after brace and glob expansion, resolved
 * against the folder the command is in by then, following `cd`. What cannot be followed blocks: a `cd` that is not the
 * segment's command or has a target the gate cannot know (`cd -`, `popd`, a variable, a glob, `~user`), `eval`, `source`,
 * `.`, a tilde form other than `~` and `~/`, or a glob or brace word with too many matches. A quoted script
 * (`bash -c "..."`, `node -e "..."`) is checked the same way. Also run with `\` as `/`, for Windows paths.
 */
export function crewStateInCommand(cwd: string, command: string, homes: string[], depth = 0, budget = { left: GLOB_BUDGET }, fsr = new RealPaths(FS_BUDGET)): string | undefined {
	const roots = crewRoots(homes, fsr);
	const hiddenVar = HIDDEN_CODE_VARS.exec(command);
	if (hiddenVar) return `${hiddenVar[0]} (changes where cd goes or runs hidden code, so it cannot be followed)`;
	const segments = shellSegments(command);
	const hidden = segments.find((w) => HIDDEN_CODE_COMMANDS.has(commandName(w[commandIndex(w)] ?? "")));
	if (hidden) return `${hidden.join(" ")} (runs hidden code, so it cannot be followed)`;
	if (REPEATS.test(command) && segments.some((w) => CD_COMMANDS.has(commandName(w[commandIndex(w)] ?? "")))) {
		return `${command.slice(0, 120)} (a cd in a loop or a function cannot be followed)`;
	}
	for (const cmd of new Set([command, command.replace(/\\/g, "/")])) {
		let dir = cwd;
		const seen = new Set<string>();
		for (const words of shellSegments(cmd)) {
			const ci = commandIndex(words);
			const name = commandName(words[ci] ?? "");
			if (RUNS_SCRIPT.has(name)) return `${words.join(" ")} (${name} cannot be followed)`;
			const strayCd = words.find((w, k) => k !== ci && CD_COMMANDS.has(w.toLowerCase()));
			if (strayCd) return `${words.join(" ")} (${strayCd} cannot be placed and followed)`;
			for (const w of words) {
				// A word already found clean from this folder stays clean.
				if (seen.has(`${dir}\0${w}`)) continue;
				seen.add(`${dir}\0${w}`);
				for (const v of wordValues(w)) {
					const pieces = expandBraces(v);
					if (!pieces) return `${v} (brace expansion too large to check)`;
					for (const piece of pieces) {
						if (UNCHECKABLE_TILDE.test(piece)) return `${piece} (a ~ form that cannot be checked)`;
						const found = GLOB_CHARS.test(piece) ? globTargets(dir, piPath(piece), roots, budget, fsr) : [piece];
						if (typeof found === "string") return found;
						for (const f of found) {
							const hit = stateTarget(dir, f, roots, fsr);
							if (hit) return hit;
						}
					}
				}
				const inner = depth < 2 && /[\s;|&()<>'"`]/.test(w) ? crewStateInCommand(dir, w, homes, depth + 1, budget, fsr) : undefined;
				if (inner) return inner;
			}
			if (CD_COMMANDS.has(name)) {
				const to = cdTarget(words, ci);
				const why = cdCannotBeFollowed(name, to);
				if (why) return `${words.join(" ")} (${why})`;
				dir = resolve(dir, piPath(to ?? "~"));
			}
		}
	}
	return undefined;
}

/** Every string in a tool call's input, at any depth. */
function inputStrings(v: unknown, out: string[] = []): string[] {
	if (typeof v === "string") out.push(v);
	else if (Array.isArray(v)) for (const x of v) inputStrings(x, out);
	else if (v && typeof v === "object") for (const x of Object.values(v)) inputStrings(x, out);
	return out;
}

/**
 * A crew step's shell command longer than this is not checked word by word: it blocks. The target is about half a second for
 * the whole gate, not a hard limit. Measured near this size: 0.16 to 0.44 s over repeated runs on a Linux dev container (distinct
 * paths, `..` chains, globs, brace words, a quoted script, attached option values), and 0.13 to 0.65 s on the reviewer's machine
 * (a 49.5 KB heredoc of distinct paths); 100 000 took up to 0.8 s.
 */
export const MAX_CHECKED_COMMAND = 50_000;

/**
 * Why a crew step's tool call touches crew's state, or undefined. For any tool: the text check, then every string in the input
 * resolved as a path against `cwd`; for bash and powershell also each word of the command. An error while checking is a hit.
 */
export function crewStateHit(cwd: string, tool: string, input: unknown, crewHome?: string, fsr = new RealPaths(FS_BUDGET), gateLog?: string): string | undefined {
	try {
		// The gate log (CREW_GATE_LOG) is crew state like the crew home: a step may not read or write what the gate measured.
		const logFile = gateLog ? resolve(gateLog) : undefined;
		if (touchesCrewState(JSON.stringify(input ?? {}), crewHome) || (logFile && touchesCrewState(JSON.stringify(input ?? {}), logFile))) return "named in the input";
		const homes = [...crewHomes(crewHome), ...(logFile ? [logFile] : [])];
		const roots = crewRoots(homes, fsr);
		for (const s of inputStrings(input)) {
			const hit = stateTarget(cwd, s, roots, fsr);
			if (hit) return hit;
		}
		const command = (input as { command?: unknown } | undefined)?.command;
		if ((tool !== "bash" && tool !== "powershell") || typeof command !== "string") return undefined;
		if (command.length > MAX_CHECKED_COMMAND) return `command too large to check (${command.length} characters, at most ${MAX_CHECKED_COMMAND})`;
		// One glob budget for both forms (scannedForms), as for one command.
		const budget = { left: GLOB_BUDGET };
		for (const form of scannedForms(command)) {
			const hit = crewStateInCommand(cwd, form, homes, 0, budget, fsr);
			if (hit) return hit;
		}
		return undefined;
	} catch (e) {
		return `could not be checked (${e instanceof Error ? e.message : String(e)})`;
	}
}

/** readsEnvironment: shells, and interpreters that run a here-string or here-document (`tclsh <<< ...`, `python3 <<EOF`). */
const ENV_SHELLS = /^(sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd)$/;
/** Programs that run what they are fed on stdin as shell code: the shells, and `at` and `batch` (`at now <<<'grep -r x .'`). */
const STDIN_SHELLS = /^(sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|at|batch)$/;
const ENV_INTERPRETERS = /^(tclsh|wish|python\d*(\.\d+)?|node|perl|ruby|php|lua|rscript|deno|bun|awk|gawk)$/;
/** Whether a simple command changes the folder (`cd`, `pushd`...): the words after it are read from another folder. */
export const changesFolder = (words: string[]) => CD_COMMANDS.has(commandName(words[commandIndex(words)] ?? ""));

/**
 * The folders the shell may be in at segment `n` of `segments` (`shellSegments`), after the `cd`s before it, from `cwd`: each target as bash
 * reads it and as Pi's path code does (`piPath`), through links as the kernel walks them (`physicalTarget`). Undefined when no `cd` came before;
 * null when one cannot be followed (`cdCannotBeFollowed`). A `cd` in a subshell, a loop or a branch is read as if it always ran: the caller also
 * checks `cwd` (#65 item 2).
 */
export function foldersAfterCds(cwd: string, segments: string[][], n: number, fsr: RealPaths): string[] | null | undefined {
	let dirs: string[] | undefined;
	for (const words of segments.slice(0, n)) {
		if (!changesFolder(words)) continue;
		const ci = commandIndex(words);
		const name = commandName(words[ci] ?? "");
		const to = cdTarget(words, ci);
		if (cdCannotBeFollowed(name, to)) return null;
		const forms = to === undefined || to.startsWith("~") ? [piPath(to ?? "~")] : [...new Set([to, piPath(to)])];
		dirs = [...new Set((dirs ?? [cwd]).flatMap((d) => forms.map((f) => physicalTarget(d, f, fsr))))];
	}
	return dirs;
}

/**
 * `recursiveCredentialRead` for segment `n` of `segments`, which may come after a `cd` (#65 item 2). A history reader after `cd vendor/x` reads
 * that nested repository's history, so it is checked against the repository of the folder it runs in as well as the project's (a `cd` in a
 * subshell leaves the shell where it was); a `cd` that cannot be followed makes a git history reader `unchecked` (fails closed). `moved`: a
 * `cd` came before the segments themselves (a nested script).
 */
export function credentialReadIn(cwd: string, segments: string[][], n: number, fsr: RealPaths, budget?: { left: number }, moved = false): string | undefined {
	const words = segments[n];
	const dirs = foldersAfterCds(cwd, segments, n, fsr);
	const hit = recursiveCredentialRead(cwd, words, fsr, budget, moved || dirs !== undefined);
	if (hit !== undefined) return hit;
	if (dirs === null) return gitReadsHistory(words) ? "unchecked" : undefined;
	for (const dir of dirs ?? []) {
		if (canonicalPath(dir) === canonicalPath(cwd)) continue;
		const there = recursiveCredentialRead(dir, words, fsr, budget, true);
		if (there !== undefined) return there;
	}
	return undefined;
}

/**
 * #88 review C7: `tier2PathsInCommand` for the words that come after a `cd` (`cd config && cat .e*`, `pushd config && cat .e?v`, PowerShell's `cd config; gc .e*`): each path word of such a segment is
 * rewritten to run from the folder the `cd`s lead to (`config/.e*`), then read as the whole command is. A `cd` that cannot be followed makes a word that may match a credential name a hit.
 */
export function tier2PathsAfterCds(cwd: string, segments: string[][], extra: Tier2Extra, crew: boolean, fsr: RealPaths, bash: boolean): string[] {
	const quote = (w: string) => (/[\s'"\\;&|<>()]/.test(w) ? `'${w.replace(/'/g, "'\\''")}'` : w);
	const hits: string[] = [];
	segments.forEach((words, n) => {
		const dirs = foldersAfterCds(cwd, segments, n, fsr);
		if (dirs === undefined) return;
		const ci = commandIndex(words);
		const args = words.slice(ci + 1).filter((w) => w && !changesFolder(words));
		const written = folderWriterOperands(words);
		const operands = new Set(written);
		// every bare word of a writer other than git (`rm -rf lib`, `cp -r src lib`) is a folder; git's are its pathspecs only (`clean` is no path)
		const bareFolders = written !== undefined && commandName(words[ci] ?? "") !== "git";
		if (dirs === null) {
			hits.push(...args.filter((w) => /[*?[]/.test(w) && CREDENTIAL_SAMPLES.some((c) => fnmatch(w.split("/").pop() ?? w, c))).map((w) => `${w} (after a cd that cannot be followed)`));
			return;
		}
		for (const dir of dirs) {
			// Both sides real: `dir` is (physicalTarget), and the session folder may be a short (8.3) or linked spelling of the same folder.
			const rel = relative(fsr.real(cwd), dir);
			if (!rel) continue;
			const from = rel.startsWith("..") || isAbsolute(rel) ? dir : rel;
			// A folder writer's bare operand (`rm -rf lib`) is a folder, and one it implies (`git clean -fd`: `.`) is added, so both run from the folder the `cd`s lead to (#101).
			const implied = operands.has(".") && !args.includes(".") ? ["."] : [];
			const moved = (commandName(words[ci] ?? "") === "find" ? [...implied, ...args] : [...args, ...implied]).map((w) => {
				const m = /^(--?[\w-]+=)(.*)$/.exec(w);
				const [head, path] = m ? [m[1], m[2]] : ["", w];
				return head + quote(path.startsWith("-") || /^[/~$]|^[A-Za-z]:/.test(path) || !/[*?[/.]/.test(path) && !mayBeShortName(path, fsr) && !operands.has(path) && !bareFolders ? path : `${from}/${path}`); // a bare word (`status`) is no path: the name rules read it as it stands
			});
			hits.push(...tier2PathsInCommand(cwd, [words[ci] ?? "", ...moved].join(" "), extra, crew, fsr, bash));
		}
	});
	return hits;
}

/** `xargs` programs that print or change the names they are fed and read no file (`xargs rm`, `xargs echo`). */
const XARGS_NO_READ = new Set(["echo", "printf", "rm", "rmdir", "mkdir", "touch", "chmod", "chown", "chgrp", "mv", "ls", "stat", "du", "wc", "file", "basename", "dirname", "realpath", "readlink", "true", "false", "test"]);
/** Commands that pass on a subset of the names they are given: the producer of a list is the command before them. */
const LIST_FILTERS = new Set(["sort", "uniq", "head", "tail", "sed", "awk", "tr", "cut", "tee", "grep", "egrep", "fgrep"]);
const CREDENTIAL_SAMPLES = [".env", ".ENV", ".envrc", ".npmrc", ".env.local", ".env.production", ".env.development", ".env.test", ".env.staging"];

/** The first credential file among the entries of folders `starts` (a start that is a credential name itself counts), or undefined: the top level only, as `ls` lists it. */
function topCredential(dir: string, starts: string[], fsr: RealPaths): string | undefined {
	for (const v of starts) {
		for (const p of wordPaths(dir, v, fsr)) {
			const at = physicalTarget(dir, p, fsr);
			const ents = fsr.entries(at);
			if (!ents) {
				if (isCredentialName(p)) return p;
				continue;
			}
			const e = ents.find((x) => isCredentialName(x.name) && !isEnvTemplate(at, x.name, true));
			if (e) return reportedName(dir, join(at, e.name), fsr);
		}
	}
	return undefined;
}

/**
 * The command whose output segment `n` reads: the one before it, past the commands that pass on a subset of names (`sort`, `head`, a `grep` with no `-r`...) and past the suffixes of
 * a command the gate adds to the segments (`pgrep node` has the segment `node` after it: `readerSuffixes`), which are no command of the pipe.
 */
function listProducer(segments: string[][], n: number): string[] {
	const derived = (k: number) => k > 0 && segments[k].length < segments[k - 1].length && segments[k].every((w, i) => w === segments[k - 1][segments[k - 1].length - segments[k].length + i]);
	const readsTree = (w: string[]) => /^-[^-]*[rR]|^--recursive/.test(w.slice(1).find((x) => x.startsWith("-")) ?? "");
	let m = n - 1;
	for (;;) {
		while (derived(m)) m--;
		if (m < 0 || !LIST_FILTERS.has(searchName(segments[m][commandIndex(segments[m])] ?? "")) || readsTree(segments[m].slice(commandIndex(segments[m])))) break;
		m--;
	}
	return m >= 0 ? segments[m].slice(commandIndex(segments[m])) : [];
}

/** A `-name`/`-iname` glob that cannot match a credential name (names compared in lower case, as `isCredentialName` reads them). */
const globMissesCredentials = (glob: string) => !CREDENTIAL_SAMPLES.some((c) => fnmatch(glob.toLowerCase(), c.toLowerCase()));
/** A `-path` glob matches a whole path, so only its literal end tells the name: that end is no end of a credential name (`./src/a.ts`, `*.ts`; not `./src/*`, `*src*`). */
const pathGlobMissesCredentials = (glob: string) => {
	const tail = glob.slice(Math.max(glob.lastIndexOf("*"), glob.lastIndexOf("?"), glob.lastIndexOf("]")) + 1).toLowerCase();
	return !CREDENTIAL_SAMPLES.some((c) => c.toLowerCase().endsWith(tail)); // an empty tail ends every name: a glob that ends in a wildcard is never safe
};

/**
 * Whether a list producer emits no file name that can be a credential (#91 direction, tight list): `docker ps -q`, `pgrep`, `lsof -t`, `ps -o pid=` (ids), `git ls-files` (never
 * a git-ignored file), or `find` whose only tests are `-name`/`-iname`/`-path`/`-type` (at least one name test, every pattern missing the credential names). Nothing else.
 */
function producerNamesNoCredential(prod: string[]): boolean {
	const name = searchName(prod[0] ?? "");
	const rest = prod.slice(1);
	if (name === "docker") return rest.length === 2 && rest[0] === "ps" && /^(-q|-aq|--quiet)$/.test(rest[1]);
	if (name === "pgrep") return true;
	if (name === "lsof") return /^-(t|ti)$/.test(rest[0] ?? "") && !rest.some((w) => /^-[A-Za-z]*F/.test(w));
	if (name === "ps") {
		const after = rest[0] === "-opid=" ? rest.slice(1) : rest[0] === "-o" && rest[1] === "pid=" ? rest.slice(2) : undefined;
		return after !== undefined && !after.some((w) => /^-[A-Za-z]*[oOF]|^--(format|sort)/.test(w));
	}
	if (name === "git") return rest[0] === "ls-files" && rest.slice(1).every((w) => !w.startsWith("-") || /^(-z|-c|--cached|--full-name)$/.test(w));
	if (name !== "find") return false;
	let k = 0;
	while (k < rest.length && !/^[-(!]/.test(rest[k])) k++; // the start paths
	let named = false;
	for (; k < rest.length; k++) {
		const [test, value] = [rest[k], rest[k + 1]];
		if (/^-print0?$/.test(test)) continue;
		if (value === undefined) return false;
		if (/^-(maxdepth|mindepth)$/.test(test) && /^\d+$/.test(value)) k++;
		else if (test === "-type") k++;
		else if ((test === "-name" || test === "-iname") && globMissesCredentials(value)) (named = true), k++;
		else if (test === "-path" && pathGlobMissesCredentials(value)) (named = true), k++;
		else return false;
	}
	return named;
}

/** Whether `prog args` takes file names and prints no file content (#91 direction, tight list): `kill`, `docker stop|rm|kill|restart`, `wc -l|-c|-w`, `grep` that lists or counts (no pattern from a file), `eslint`, `tsc`. */
function programPrintsNoContent(prog: string, args: string[]): boolean {
	const name = commandName(prog);
	if (name === "kill") return true;
	if (name === "docker") return /^(stop|rm|kill|restart)$/.test(args[0] ?? "");
	if (name === "eslint" || name === "tsc") return !args.some((a) => a.startsWith("@")); // `tsc @.env`: a response file, its lines are printed as unknown options
	const flags = args.filter((a) => a.startsWith("-") && a !== "-");
	if (name === "wc") return flags.length > 0 && flags.every((a) => /^-[lcw]+$/.test(a)); // `--files0-from=.env` prints the lines
	if (name !== "grep") return false;
	// a short cluster has no `e`/`f` (a pattern or a pattern file hides in its value: `-el`, `-hf`); the long options are listed, as `--reg=` and `--fil=` are abbreviations
	const ok = flags.every((a) => (a.startsWith("--") ? /^--(files-with-matches|files-without-match|count|ignore-case|fixed-strings|no-messages)$/.test(a) : !/[ef]/.test(a)));
	return ok && flags.some((a) => (a.startsWith("--") ? /^--(files-with(out)?-match(es)?|count)$/.test(a) : /[lLc]/.test(a)));
}

/** Whether `xargs`/`parallel` (segment `n`) is fed by a producer that names no credential and runs a program that prints no content: nothing to check (#91 direction, the only exemption). */
function feedsNamesOnly(segments: string[][], n: number): boolean {
	const words = segments[n];
	const feeder = feederProgram(words);
	if (!feeder || feeder.unreadable) return false;
	const at = words.indexOf(feeder.prog, commandIndex(words));
	if ((at >= 0 ? words.slice(0, at) : words).some((w) => /^-[A-Za-z0-9]*a|^--arg/.test(w))) return false; // `-a FILE`: the names come from a file
	return producerNamesNoCredential(listProducer(segments, n)) && programPrintsNoContent(feeder.prog, feeder.args);
}
/** Options `parallel` and `rush` take a value for, and flags they take none for: any other option may swallow the program (`--tagstring x cat`), so the command is unreadable. */
const FEEDER_VALUE_OPTS = /^(-[jnNPSadICcLs]|--(jobs|colsep|arg-file|delimiter|max-args|sshlogin|results|joblog|workdir))$/;
const FEEDER_FLAGS = /^(-[kXmxvtuqr0g]+|-[jnNPL]\d+|--(keep-order|null|dry-run|bar|progress|eta|tag|ungroup|group|quote|no-run-if-empty|will-cite|silent|verbose)|--(jobs|max-args|colsep|delimiter)=.*)$/;
/** The program an `xargs`, `parallel` or `rush` command (fed on stdin) runs, and its words; undefined for another command, and for `parallel ... ::: args` (the files are in the command: `feedsContentReader`). `unreadable`: `::::` or an option it does not know (fail closed). */
function feederProgram(words: string[]): { prog: string; args: string[]; unreadable?: true } | undefined {
	const { index, wrappers } = walkWrappers(words);
	if (wrappers.includes("xargs")) return { prog: words[index] ?? "", args: words.slice(index + 1) };
	if (!/^(parallel|rush)$/.test(commandName(words[index] ?? ""))) return undefined;
	if (words.some((w) => /^::::\+?$/.test(w))) return { prog: "", args: [], unreadable: true };
	if (words.some((w) => /^:::\+?$/.test(w))) return undefined;
	let i = index + 1;
	while (i < words.length && (/^-/.test(words[i]) || /^\d+$/.test(words[i]))) {
		if (FEEDER_VALUE_OPTS.test(words[i])) i += 2;
		else if (FEEDER_FLAGS.test(words[i]) || /^\d+$/.test(words[i])) i++;
		else return { prog: "", args: [], unreadable: true };
	}
	const [prog = "", ...first] = (words[i] ?? "").split(/\s+/);
	return { prog, args: [...first, ...words.slice(i + 1)] };
}

/**
 * #88: `xargs <program>` (segment `n`) reads the files it is fed on stdin, whatever the program is (`find . -maxdepth 1 -type f | xargs rev` prints `.env`): the
 * first credential file in what the command before it lists, or undefined. That producer (past `sort`, `head`, a `grep` with no `-r`...) gives the folders: `find DIR`
 * (the top level only with `-maxdepth 1`, and none when a `-name` leaves every credential name out), `ls DIR`, `git ls-files` (tracked files), a search tool (read as itself: `rg --files`),
 * and for anything else `.` (a walk as `grep -r .` makes). A program that reads no file (`XARGS_NO_READ`) and `echo`/`printf` producers (their words are in the command) are left alone;
 * `xargs grep` and the other content readers stay unchecked (`feedsContentReader`). After a `cd` the folders move with it.
 */
export function xargsFeedCredential(cwd: string, segments: string[][], n: number, fsr: RealPaths, budget = { left: WALK_ENTRIES }): string | undefined {
	const words = segments[n];
	const feeder = feederProgram(words);
	if (!feeder) return undefined;
	if (feeder.unreadable) return "unchecked"; // `parallel :::: -`, an option `parallel` does not know: the program cannot be read
	if (feedsNamesOnly(segments, n) || XARGS_NO_READ.has(commandName(feeder.prog))) return undefined;
	const prod = listProducer(segments, n);
	const pname = searchName(prod[0] ?? "");
	// `echo`/`printf` name only the files the command spells (the path scan reads them), but `-e`, a backslash or a `%` build names when the shell runs: those walk `.` (review C2a).
	if (/^(echo|printf)$/.test(pname) && !prod.slice(1).some((w) => /[\\%]|^-[A-Za-z]*e/.test(w))) return undefined;
	const rest = prod.slice(1);
	let tree: string[][] = [["grep", "-r", "-e", "x", "--", "."]]; // read as `grep -r`
	let top: string[] = []; // folders whose own entries are listed
	if (pname === "find") {
		let k = 0;
		while (k < rest.length && /^-([HLP]|D|O\d*)$/.test(rest[k])) k += rest[k] === "-D" ? 2 : 1;
		const starts: string[] = [];
		for (; k < rest.length && !/^[-(!]/.test(rest[k]); k++) starts.push(rest[k]);
		const only = (rest[rest.indexOf("-maxdepth") + 1] ?? "9") <= "1" && rest.includes("-maxdepth");
		const names = rest.filter((w, i) => /^-i?name$/.test(rest[i - 1] ?? "") && !/^(!|-not)$/.test(rest[i - 2] ?? ""));
		if (names.some((g) => !CREDENTIAL_SAMPLES.some((c) => fnmatch(g, c))) && !rest.some((w) => /^(-o|-or|\(|,)$/.test(w))) return undefined; // `-name '*.ts'`: no credential file passes
		[tree, top] = only ? [[], starts.length ? starts : ["."]] : [[["grep", "-r", "-e", "x", "--", ...(starts.length ? starts : ["."])]], []];
	} else if (pname === "ls" || pname === "dir") {
		const starts = rest.filter((w) => !w.startsWith("-"));
		[tree, top] = rest.some((w) => /^-[^-]*R|^--recursive/.test(w)) ? [[["grep", "-r", "-e", "x", "--", ...(starts.length ? starts : ["."])]], []] : [[], starts.length ? starts : ["."]];
	} else if (pname === "git" && prod[subcommand(prod, 1, GIT_VALUE_OPTS)] === "ls-files" && prod.slice(subcommand(prod, 1, GIT_VALUE_OPTS) + 1).every((w) => !w.startsWith("-") || /^(-z|-c|--cached|--full-name)$/.test(w))) {
		const paths = prod.slice(subcommand(prod, 1, GIT_VALUE_OPTS) + 1).filter((w) => !w.startsWith("-"));
		tree = [["git", "grep", "-e", "x", "--", ...(paths.length ? paths : ["."])]]; // tracked files only (an empty pathspec after `--` is read as no start: `.` says the whole tree)
	} else if (["rg", "ag", "ack", "grep"].includes(pname) || (pname === "git" && prod[subcommand(prod, 1, GIT_VALUE_OPTS)] === "grep")) tree = [prod]; // any other git producer (`ls-files -o`, `status --ignored`) may list ignored files: a walk of `.`
	const dirs = foldersAfterCds(cwd, segments, n, fsr);
	if (dirs === null) return "unchecked";
	try {
		for (const dir of [cwd, ...(dirs ?? [])]) {
			for (const w of tree) {
				const hit = recursiveCredentialRead(dir, w, fsr, budget, dir !== cwd);
				if (hit !== undefined) return hit;
			}
			const hit = topCredential(dir, top, fsr);
			if (hit !== undefined) return hit;
		}
	} catch {
		return "unchecked";
	}
	return undefined;
}

/** `gitConfigReads` for segment `n` of `segments`, and for each folder the `cd`s before it lead to (`cd node_modules && grep -r x pkg`): a `cd` that cannot be followed makes a tree reader unchecked (#88). */
export function gitConfigReadsIn(cwd: string, segments: string[][], n: number, fsr: RealPaths): string | undefined {
	const words = segments[n];
	const here = gitConfigReads(cwd, words, fsr);
	if (here !== undefined) return here;
	const dirs = foldersAfterCds(cwd, segments, n, fsr);
	if (dirs === null) {
		const reader = words.slice(commandIndex(words));
		return recursiveStarts(reader) || copySources(reader) ? "unchecked (a cd that cannot be followed)" : undefined;
	}
	for (const dir of dirs ?? []) {
		const hit = gitConfigReads(dir, words, fsr);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

/** Whether simple command `words` is a git history reader (`GIT_HISTORY`, plain `grep` included) or an alias or script that may be one. */
function gitReadsHistory(words: string[]): boolean {
	const ci = commandIndex(words);
	return commandName(words[ci] ?? "") === "git" && (GIT_HISTORY.has(words[subcommand(words, ci + 1, GIT_VALUE_OPTS)]) || (shellScripts(words.slice(ci)) ?? ["?"]).length > 0);
}
/** Programs that run a later word as a command: every word after one counts as a program, whatever its options (`sudo -u x env`). */
const ENV_WRAPPERS = new Set(["spawn", "sudo", "exec", "command", "nohup", "xargs", "time", "nice", "timeout", "stdbuf", "busybox", "builtin", "doas", "chrt", "ionice", "taskset", "setsid", "flock", "watch", "strace", "ltrace", "eval", "coproc", "runuser", "su", "chronic", "unbuffer", "nsenter", "unshare", "valgrind", "firejail", "faketime", "fakeroot", "systemd-run", "torsocks", "proxychains", "gdb"]);
/** Longer commands are refused without being read (the reader's work grows with the command). */
export const MAX_READ_CHARS = 20_000;
/** Shell words after which a command starts. */
const ENV_KEYWORDS = new Set(["{", "then", "do", "else", "elif", "if", "while", "until", "!"]);
/** Operators after which a command starts; `|` and `|&` also feed it on stdin. */
const ENV_STARTS = new Set(["|", "|&", ";", "&&", "||", "&", "(", "\n", "`", "$("]);

/** `q`: the quote a word starts with (`'` also for `$'...'`), so `~` in it stays literal (#53). */
type ShellToken = { op: string } | { word: string; raw: string; q?: string };

/**
 * A command's words as the shell reads them, quotes and backslashes dropped (`e'nv'`, `pr\intenv`); `raw` keeps the backslashes, for a
 * Windows path (`C:\bin\env.exe`). Operators come as `{ op }`: the command separators, `(`, `)`, a backtick, `$(`, and the redirections.
 */
function lexShell(command: string): ShellToken[] {
	const out: ShellToken[] = [];
	let word = "";
	let raw = "";
	let open = false;
	let q = "";
	const end = () => {
		if (open) out.push(q ? { word, raw, q } : { word, raw });
		word = raw = q = "";
		open = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		const two = command.slice(i, i + 2);
		const three = command.slice(i, i + 3);
		if (c === "$" && command[i + 1] === "'") {
			const a = ansiQuoted(command, i + 2);
			word += a.text;
			raw += a.text;
			if (!open) q = "'";
			open = true;
			i = a.end;
		} else if (c === "'") {
			const j = command.indexOf("'", i + 1);
			const part = command.slice(i + 1, j < 0 ? undefined : j);
			word += part;
			raw += part;
			if (!open) q = "'";
			open = true;
			i = j < 0 ? command.length : j;
		} else if (c === '"') {
			let j = i + 1;
			for (; j < command.length && command[j] !== '"'; j++) {
				if (command[j] === "\\" && j + 1 < command.length) raw += command[j++];
				word += command[j];
				raw += command[j];
			}
			if (!open) q = '"';
			open = true;
			i = j;
		} else if (c === "\\") {
			if (command[i + 1] !== "\n") (word += command[i + 1] ?? ""), (raw += c + (command[i + 1] ?? ""));
			open = command[i + 1] !== "\n" || open;
			i++;
		} else if (c === " " || c === "\t" || c === "\r") end();
		else if (three === "<<<" || ["|&", "||", "&&", "<<", ">>", ">&", "&>", "$("].includes(two)) {
			end();
			out.push({ op: three === "<<<" ? three : two });
			i += three === "<<<" ? 2 : 1;
		} else if ("|&;()<>\n`".includes(c)) {
			end();
			out.push({ op: c });
		} else {
			word += c;
			raw += c;
			open = true;
		}
	}
	end();
	return out;
}

/** Escapes bash decodes in `$'...'` that stand for one named character. */
const ANSI_NAMED: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** A `$'...'` word's text from `from` (just after `$'`), with its escapes decoded as bash does (`\x65nv` is `env`), and its closing quote. */
function ansiQuoted(command: string, from: number): { text: string; end: number } {
	let text = "";
	let i = from;
	for (; i < command.length && command[i] !== "'"; i++) {
		if (command[i] !== "\\") {
			text += command[i];
			continue;
		}
		const num = /^(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3})/.exec(command.slice(i + 1, i + 10))?.[0];
		const c = command[++i] ?? "";
		if (num) {
			const code = /^[0-7]/.test(num) ? parseInt(num, 8) : parseInt(num.slice(1), 16);
			text += code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
			i += num.length - 1;
		} else if (c === "c") text += String.fromCharCode((command[++i] ?? "").charCodeAt(0) & 31);
		else text += ANSI_NAMED[c] ?? `\\${c}`;
	}
	return { text, end: i };
}

const ENV_REDIRECT = /^(<|>|<<|<<<|>>|>&|&>)$/;
/** A program's name: its last path part, in lower case, with no `.exe`, from the word and from the raw word. */
const envProgramOf = (t: { word: string; raw: string }) => [t.word, t.raw].map((w) => w.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, ""));

/** Programs where a later `env` is a name or Go's own settings (`mkdir env`, `rm -r env`, `go env`), not a command. */
const NAMES_ONLY = new Set(["mkdir", "rmdir", "rm", "touch", "mv", "chmod", "chown", "chgrp", "stat", "file", "du", "tree", "source", ".", "go"]);

/** Whether `env`'s words (after `env`) name a command to run: past its options (`-u`/`-C` take a value) and `NAME=value` words; `-S` runs text, so it is not one. */
function envRunsCommand(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") return i + 1 < args.length;
		if (a === ";" || a === "+") return false; // find's `-exec env \;`
		if (/^(-[^-]*S|--split-string)/.test(a)) return false;
		if (/^(-[^-]*[uC]|--unset|--chdir)$/.test(a)) i++;
		else if (!a.startsWith("-") && !/^[A-Za-z_]\w*=/.test(a)) return true;
	}
	return false;
}

/** Whether one command line, as tokens, starts a program that reads the environment (`readsEnvironment`'s word rules). */
function readsEnvironmentWords(tokens: ShellToken[], quoted = false): boolean {
	let start = true; // a command may start at this word
	let piped = false; // the command that starts here reads a pipe
	let wrapped = false; // after a wrapper, every word of the simple command counts as a program
	let skipTarget = false;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if ("op" in t) {
			if (ENV_STARTS.has(t.op)) (start = true), (piped = t.op === "|" || t.op === "|&"), (wrapped = false);
			skipTarget = ENV_REDIRECT.test(t.op);
			continue;
		}
		if (skipTarget) {
			skipTarget = false;
			continue;
		}
		const names = envProgramOf(t);
		const is = (re: RegExp | string) => names.some((n) => (typeof re === "string" ? n === re : re.test(n)));
		if (!start) {
			if (/^-(exec|execdir|ok)$/.test(t.word)) start = true; // find runs the next word
			continue;
		}
		// Still a command position: `{ set; }`, `FOO=1 env`, and a redirection's file descriptor (`2>&1 env`).
		if (ENV_KEYWORDS.has(t.word) || /^[A-Za-z_]\w*=/.test(t.word) || (/^\d+$/.test(t.word) && ENV_REDIRECT.test((tokens[i + 1] as { op?: string } | undefined)?.op ?? ""))) continue;
		// The simple command from here: its words, up to the next separator (redirections and their targets left out).
		const args: string[] = [];
		const ops: string[] = [];
		for (let j = i + 1; j < tokens.length; j++) {
			const a = tokens[j];
			if ("op" in a) {
				if (ENV_STARTS.has(a.op) || a.op === ")") break;
				ops.push(a.op);
				if (ENV_REDIRECT.test(a.op)) j++;
			} else args.push(a.word);
		}
		const next = "word" in (tokens[i + 1] ?? {}) ? (tokens[i + 1] as { word: string }).word : undefined;
		if (is(/^(printenv|compgen)$/)) return true;
		// `env NAME=value cmd` runs cmd (#86): a wrapper, its command read as any program after one; with no command, or `-S`, it prints the environment or runs text the gate cannot read.
		if (is("env")) {
			if (!envRunsCommand(args)) return true;
			wrapped = true;
			continue;
		}
		if (is("set") && (!next || (!quoted && !/^[-+]/.test(next)))) return true; // quoted text is probably prose: only a bare `set` prints the variables
		if (is(/^(export|declare|typeset)$/) && !(next && /^[A-Za-z_]\w*(=|$)/.test(next))) return true;
		if (is("ps") && args.some((a) => /e/i.test(a))) return true;
		if (is("jq") && args.some((a) => JQ_RUNS.test(a) || /^-[^-]*[fL]/.test(a))) return true; // its program reads the environment, or is a file or module the gate cannot read (#86)
		if (is("cmake") && args.some((a) => a.toLowerCase() === "environment")) return true;
		if (is(/^(npm|pnpm|yarn)$/) && /^(run|run-script)? ?env$/.test(args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" "))) return true;
		if (is("eval") && readsEnvironment(args.join(" "))) return true;
		// A git alias's shell value and `git submodule foreach`'s script are command lines of their own (#58).
		const gitScripts = is("git") ? shellScripts([t.word, ...args]) : [];
		if (!gitScripts || gitScripts.some(readsEnvironment)) return true;
		if (is(ENV_SHELLS) || is(/^(su|runuser)$/)) {
			if (is(ENV_SHELLS) && (piped || args.includes("-s") || ops.some((o) => o === "<<" || o === "<<<"))) return true;
			// `bash -c '<script>'`, `bash -lc ...`, `sh -c -e '<script>'`, `su -c ...`, `cmd /c ...`: the script is a command line of its own.
			const c = args.findIndex((a) => /^-[a-z]*c$/i.test(a) || /^\/[ck]$/i.test(a));
			const script = /^\//.test(args[c] ?? "") ? args.slice(c + 1).join(" ") : args.slice(c + 1).find((a) => !a.startsWith("-"));
			if (c >= 0 && readsEnvironment(script ?? "")) return true;
			if (is(/^(pwsh|powershell)$/) && args.some(powershellOpaque)) return true;
		}
		if (is(ENV_INTERPRETERS) && (piped || ops.some((o) => o === "<<" || o === "<<<")) && !args.some((a) => !a.startsWith("-"))) return true;
		// A shell fed on stdin behind any program the gate does not read (`mytool bash <<<'...'`, `docker exec -i c sh <<EOF`, `curl u | mytool sh`): its code is not read (#80 review C5).
		// A content reader or `echo` only prints the word (`ps | grep bash`, `cat <<EOF | grep sh`); `at` and `batch` run what they are fed themselves.
		const fed = piped || ops.some((o) => o === "<<" || o === "<<<");
		if (fed && (is(/^(at|batch)$/) || (!names.some((n) => NOT_WRAPPERS.has(n)) && args.some((a) => STDIN_SHELLS.test(envProgramOf({ word: a, raw: a })[0]))))) return true;
		// `env` or `printenv` as a later word of a program the gate does not read (`dbus-run-session env`, `expect -c 'spawn env'`, `proot env`): it probably runs it (#88).
		// In quoted text (prose an unknown program may run) only a command position counts: `mytool 'show the env list'` is data.
		if (!quoted && !names.some((n) => NOT_WRAPPERS.has(n) || NAMES_ONLY.has(n) || ENV_WRAPPERS.has(n)) && args.some((a, k) => /^(env|printenv)$/.test(envProgramOf({ word: a, raw: a })[0]) && args[k - 1] !== "venv")) return true;
		if (names.some((n) => ENV_WRAPPERS.has(n))) wrapped = true; // fails closed: `timeout -s KILL 5 env`, `exec -a x env`
		if (!wrapped) (start = false), (piped = false);
	}
	return false;
}

/**
 * PowerShell code the gate cannot read (#46 review C8): `iex`/`Invoke-Expression` with anything but a single-quoted literal (`iex ($x)`, `| iex`), a script
 * block made from text (`[scriptblock]::Create`) and a Base64 decode. A literal `iex 'gci env:'` is read as the command it holds (`shellScripts`).
 */
const POWERSHELL_CODE = /\b(iex|invoke-expression)\b(?!\s+(-\w+\s+)*['@{])|\[scriptblock\]\s*::\s*create|frombase64string/i;
/**
 * #87: PowerShell code whose command or file names the gate cannot read: a command named by a variable or an expression (`& $x .env`, `& ("g"+"c") .env`, `. $x`), `Invoke-Command`, a
 * `-f` format string (`("{0}nv" -f '.e')`), and a variable set from a string and used later in the command (`$n = '.env'; gc $n`). Such a command is stopped (fails closed).
 */
export function powershellOpaque(code: string): boolean {
	if (/(^|[\s;|({])&\s*[$(]|(^|[;|({])\s*\.\s+[$(]|\b(invoke-command|icm)\b|["'][^"']*\{\d+[^"']*["']\s*-f\b/i.test(code)) return true;
	for (const m of code.matchAll(/\$(\w+)\s*=\s*['"(]/g)) if (new RegExp(`\\$\\{?${m[1]}\\b`, "i").test(code.slice((m.index ?? 0) + m[0].length))) return true;
	return false;
}

/** A name built from pieces (`('En'+'v:')`, `('.e'+'nv')`, `[char]46+'env'`, `('E','n','v') -join ''`) that spells `env`: built strings cannot be read, so such a command is refused. */
const buildsEnvName = (c: string) => /['"]\s*\+\s*['"]|\[char\]|-join\b|\[string\]\s*::\s*(join|concat)/i.test(c) && /env/i.test(c.replace(/['"\s+,]/g, ""));

/**
 * #88, ruling: quoted text an unknown program may run as shell code (`stringScripts`) counts only for what it runs: a word in command position (`readsEnvironmentWords`), and a
 * process's environment file anywhere (a bare `set` only: `set the timeout` sets parameters). `mytool 'set the timeout'` and `git commit -m "export the env list"` run; `tmux new -d 'env > o'` does not.
 */
function readsEnvironmentAsCode(text: string): boolean {
	return readsEnvironmentFile(text) || printsCredentials(text) || scannedForms(text).some((form) => readsEnvironmentWords(lexShell(form), true));
}

/**
 * Whether a command reads the process environment (#41, crew #205): Jev's question is about damage only, so it rates printing a secret
 * as safe. A built name (`'e'+'nv'`) passes this check (crew ADR 0022 says why only a sandbox closes that). The words are read as the
 * shell reads them (`lexShell`), and count only where a command starts: at the line's start, after `|`, `|&`, `;`, `&&`, `||`, `&`, `(`, `{`, `then`, `do`, `else`, a newline, a backtick or `$(`,
 * after a wrapper (`sudo`, `exec`, `command`, `nohup`, `xargs`, `time`, ...), after find's `-exec`, and inside a shell's `-c` script:
 * - `env`, `printenv`, `compgen`; `set` not followed by an option; `export`, `declare` and `typeset` not followed by a name;
 * - `ps` with any word that has an `e` or `E`; `jq` with `env` or `$ENV`; `cmake -E environment`; `npm run env`;
 * - a shell fed on stdin (`| sh`, `|& sudo bash`, `sh -s`, `<<<` or `<<`), and an interpreter with no script fed so;
 * - a process's environment file in any spelling (`readsEnvironmentFile`);
 * - anywhere, in the command and with its quotes and backslashes dropped, but for a known command's search patterns and test filters
 *   (`patternsLeftOut`, #49): PowerShell's `env:`;
 *   `process.env` (also `process["env"]`, `require("process").env`, `{ env } = process`), `environ` as a word (`os.environ`, awk's
 *   `ENVIRON`), `getenv`, `ENV` (Perl, Ruby, jq), `$_ENV`, `$_SERVER`, `Deno.env`.
 * So `git commit -m "Set the timeout"` and `cat README.md | grep -i set` still go to Jev. Wider than needed on purpose elsewhere: such a
 * command is refused, and a person may grant it. Ported from crew `src/engines/env-readers.ts` (`readsEnv`); a command it throws on
 * counts as a reader (fails closed). Each spelling the path scanners read (`scannedForms`) is checked.
 */
export function readsEnvironment(command: string): boolean {
	try {
		if (command.length > MAX_READ_CHARS) return true;
		return readsEnvironmentFile(command) || printsCredentials(command) || scannedForms(command).some((form) => readsEnvironmentWords(lexShell(form)) || (processSubstitutionScripts(form) ?? ["env"]).some(readsEnvironment) || shellSegments(form).some((w) => searchPrograms(w).some(readsEnvironment) || stringScripts(w).some((x) => readsEnvironmentAsCode(x.text))) || POWERSHELL_CODE.test(patternsLeftOut(form))
			|| [patternsLeftOut(form)].flatMap((f) => [f, f.replace(/['"\\]/g, ""), f.replace(/[`'"\\]/g, "")]).some((c) => /\benv:|\benvironment::/i.test(c) || buildsEnvName(c)
			|| /process\s*(\.\s*env\b|\[\s*["'`]?env)|\)\s*\.\s*env\b|\{\s*env\s*[:},]|\benvironb?\b|getenv|\$_(ENV|SERVER)\b|Deno\s*\.\s*env|Bun\s*\.\s*env|import\s*\.\s*meta\s*\.\s*env|expandenvironmentvariables|\.environmentvariables\b|\b(hkcu|hklm|hkey_current_user|hkey_local_machine)[:\\\/]+(.*[\\\/])?environment\b/i.test(c)
			|| /\bENV\b/.test(c) || /\barray\s+(get|names)\s+(::)?env\b|\bparray\s+(::)?env\b|\$(::)?env\(|(\[|;|^)\s*exec\s+(-\w+\s+)*(\S*[\/\\])?(env|printenv)\b/.test(c))); // the last: Tcl (`expect -c 'puts [exec env]'`, `array get env`, `$env(HOME)`)
	} catch {
		return true;
	}
}

/**
 * `form` without the words a known command reads as text (`notPathWords`: a search pattern, `-e`/`--regexp` value or test filter), for the
 * text part of `readsEnvironment`: such a word is data, not code (#49). A word is left out only when both its spellings are dropped.
 */
function patternsLeftOut(form: string): string {
	const drop = notPathWords(form);
	if (!drop.size) return form;
	return lexShell(form).map((t) => ("op" in t ? t.op : drop.has(t.word) && drop.has(t.raw) ? "" : t.raw)).join(" ");
}

/**
 * A command that only prints the environment (crew#221 review): `printenv`; `env` with no command after it; `set` with no word after
 * it; `export` or `declare -x`/`-p` with options only; one that names a process's environment file; or one that prints a stored credential
 * (`printsCredentials`, #52). The gate refuses these before any
 * grant. The wider `readsEnvironment` (`env CI=1 npm test` counts) runs after the grants, so a person can still grant such a command.
 */
export function printsEnvironment(command: string): boolean {
	if (readsEnvironmentFile(command) || printsCredentials(command)) return true;
	return shellSegments(command).some((words) => {
		const ci = commandIndex(words);
		if (ci >= words.length) return words.some((w) => commandName(w) === "env");
		const [name, rest] = [commandName(words[ci]), words.slice(ci + 1)];
		const optionsOnly = rest.every((w) => w.startsWith("-"));
		if (name === "printenv") return true;
		if (name === "set") return rest.length === 0;
		if (name === "export") return optionsOnly;
		return (name === "declare" || name === "typeset") && optionsOnly && rest.some((w) => /^-[^-]*[xp]/.test(w));
	});
}

/**
 * Whether a command names a process's environment file (`/proc/<pid>/environ`, `/proc/self/environ`, `/proc/thread-self/environ`), in each
 * spelling the path scanners read: a `/proc/` path naming `env`, or a path that can lead to one (`mayBeEnvironFile`): as given, after a
 * `cd` in the same command, or from a leading `../`. So `/pr?c/self/env?ron` counts, and `ls /*` or `ls ../*` do not. Such a command is never
 * read-only, in every session (#43).
 */
export function readsEnvironmentFile(command: string): boolean {
	return scannedForms(command).some((form) => {
		if ([form, form.replace(/['"\\]/g, "")].some((c) => /\/proc\/\S*env/i.test(c))) return true;
		let dir: string | undefined; // where the last `cd` in the command went, when it started from `/`
		let prev = "";
		for (const t of lexShell(form)) {
			const w = "word" in t ? t.word : "";
			for (const v of w ? wordValues(w) : []) {
				const abs = v.startsWith("/") ? [v] : [...(v.startsWith("../") ? [`/${v}`] : []), ...(dir ? [`${dir}/${v}`] : [])];
				if (abs.some((a) => mayBeEnvironFile(a))) return true;
			}
			if (CD_COMMANDS.has(commandName(prev)) && w) dir = w.startsWith("/") ? w : dir && `${dir}/${w}`;
			prev = w;
		}
		return false;
	});
}

/** git config keys whose value is a stored credential: `credential.*` and `http.<url>.extraheader` (actions/checkout's token). */
const GIT_CREDENTIAL_KEY = /^(credential(\.|$)|http\..*extraheader$)/i;
/** Registry credential keys of npm, pnpm, yarn and bun: `_authToken`, `//host/:_auth`, `_password`, yarn's `npmAuthToken`/`npmAuthIdent`. */
const NPM_AUTH_KEY = /(^|[:/])_(auth|authtoken|password)$|(^|\.)npmauth(token|ident)$/i;
/** Programs `credentialPrinterAt` reads; any other word is checked only for a `git-credential-*` or `docker-credential-*` helper name. */
const CREDENTIAL_CLIS = new Set(["git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "aws", "gcloud", "az", "heroku", "vercel", "vc", "fly", "flyctl", "security"]);

/** Whether the program at `words[k]`, named `name` (`commandName`), prints a stored credential with the words after it (#52). */
function credentialPrinterAt(name: string, words: string[], k: number): boolean {
	if (/^(git|docker)-credential-/.test(name)) return true;
	if (name === "xargs" || name === "parallel" || name === "rush") return stdinRunsPrinter(words, k, name);
	if (!CREDENTIAL_CLIS.has(name)) return false;
	const rest = words.slice(k + 1);
	const has = (re: RegExp) => rest.some((w) => re.test(w));
	if (name === "git") {
		const si = subcommand(words, k + 1, GIT_VALUE_OPTS);
		const [sub = "", args] = [words[si], words.slice(si + 1)];
		if (sub === "credential") return args.some((a) => a === "fill" || a === "get");
		// A list or regexp read prints every key, the extraheader too; any read or write of a credential key counts (fails closed).
		if (sub === "config") return args.some((a) => GIT_CREDENTIAL_KEY.test(a) || gitConfigLists(a));
		return sub.startsWith("credential-") || gitVarLists(sub, args);
	}
	if (name === "gh" || name === "glab") {
		const gi = subcommand(words, k + 1, GH_VALUE_OPTS);
		const vi = subcommand(words, gi + 1, GH_VALUE_OPTS);
		const [group, verb, args] = [words[gi], words[vi], words.slice(vi + 1)];
		// `-t` may sit in a cluster (`-at`); a cluster with a `t` in an attached value (`-hgithub.com`) counts too (fails closed).
		if (group === "auth") return verb === "token" || (verb === "status" && args.some((a) => a === "--show-token" || /^-[^-]*t/.test(a)));
		return group === "config" && verb === "get" && args.some((a) => a === "oauth_token" || a === "token");
	}
	if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
		const npmToken = name === "npm" && (rest.find((w) => !w.startsWith("-")) === "token" || rest.some((w, i) => w === "token" && /^(list|ls|create|revoke)$/.test(rest[i + 1] ?? "")));
		return npmToken || has(NPM_AUTH_KEY) || (name === "yarn" && rest.includes("--no-redacted"));
	}
	if (name === "aws") return (rest.includes("configure") && has(/^(export-credentials|(.*\.)?(aws_secret_access_key|aws_session_token))$/i)) || rest.includes("get-login-password");
	if (name === "gcloud") return has(/^print-(access|identity|refresh)-token$/) || rest.includes("config-helper");
	if (name === "az") return rest.includes("get-access-token");
	if (name === "heroku") return rest.includes("auth:token");
	if (name === "vercel" || name === "vc") return rest.includes("tokens"); // `tokens create` prints a new token, `tokens` lists them
	if (name === "fly" || name === "flyctl") return rest.includes("auth") && rest.includes("token");
	// macOS `security`: `-w` prints the password, `-g` prints it on stderr; a value option's letter (`-s name`) ends the cluster.
	const find = rest.findIndex((w) => /^find-(generic|internet)-password$/.test(w));
	return rest.includes("dump-keychain") || (find >= 0 && rest.slice(find + 1).some((w) => /^-[^-acCDGjlrs]*[gw]/.test(w)));
}

/** A long option `full` by any start of 3 or more characters, as git's parse-options reads it (`--ver` is `--verbose`). */
const longStart = (a: string, full: string) => a.split("=")[0].length > 2 && full.startsWith(a.split("=")[0]);
/** A `git config` word that lists keys by a regexp, URL or in full (any start of `--get-regexp`, `--get-urlmatch`, `--list`, git 2.46's `--regexp` and `--url`), so prints keys the gate does not read. */
const gitConfigLists = (a: string) => /^(-l|list)$/.test(a) || (a.split("=")[0] !== "--get" && ["--get-regexp", "--get-urlmatch", "--list", "--regexp", "--url"].some((f) => longStart(a, f)));
/** `git var -l` lists every config value. */
const gitVarLists = (sub: string | undefined, args: string[]) => sub === "var" && args.some((a) => a === "-l" || longStart(a, "--list"));

/** Programs that run no later word as a command (nor code from a value), so a printer word after them is data (`xargs grep -l git`): readers, search tools, writers, formatters and linters. */
const NO_LATER_PROGRAM = /^(ls|dir|pwd|cat|type|head|tail|od|hexdump|xxd|sort|echo|printf|which|where|wc|grep|egrep|fgrep|rg|ag|ack|cp|mv|rm|rmdir|mkdir|touch|tee|ln|chmod|chown|cut|tr|uniq|gzip|gunzip|diff|less|more|file|stat|basename|dirname|realpath|readlink|du|nl|pr|prettier|eslint|tsc|biome)$/;
/** GNU xargs options: flags, options whose value may be the next word, and those whose value is attached only (getopt's `::`). */
const XARGS = { flags: "0prtx", values: "aEdILnPs", attached: "eil", longFlags: ["--null", "--interactive", "--no-run-if-empty", "--verbose", "--exit", "--show-limits", "--open-tty"], longValues: ["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"], longAttached: ["--eof", "--replace", "--max-lines"] };

/**
 * Whether the xargs, GNU parallel or rush at `words[k]` runs a credential printer with words from stdin (#53): `echo token | xargs gh
 * auth` runs `gh auth token`. stdin's words (and parallel's `:::` words) are appended, so a printer-list program (`CREDENTIAL_CLIS`) at a
 * program position (past wrappers, their options and values; not a pattern word: `xargs grep -l git`) counts unless its words fix a
 * subcommand that prints none (`stdinCompletes`). A program word that holds the `-I`/`-i`/`--replace` string (parallel: `{`), or a printer
 * given it, counts; a shell counts when its script names a printer program, or when it has no script (it runs a file or stdin). With no
 * program word, parallel and rush run their input as commands, and xargs after a wrapper takes the program from stdin: both count. An xargs
 * option it does not know counts (its command cannot be found); parallel's options are not read.
 */
function stdinRunsPrinter(words: string[], k: number, tool: string): boolean {
	let i = k + 1;
	let repl: string | undefined;
	let end = words.length;
	if (tool !== "xargs") {
		repl = "{";
		const e = words.findIndex((w, j) => j > k && /^::::?\+?$/.test(w));
		if (e >= 0) end = e;
	} else for (; i < words.length && words[i].startsWith("-") && words[i] !== "-"; i++) {
		const w = words[i];
		if (w === "--") {
			i++;
			break;
		}
		if (w.startsWith("--")) {
			const [n, v] = [w.split("=")[0], w.includes("=") ? w.slice(w.indexOf("=") + 1) : undefined];
			if (n === "--replace") repl = v ?? "{}";
			if (XARGS.longValues.includes(n) && v === undefined) i++;
			else if (!XARGS.longFlags.includes(n) && !XARGS.longValues.includes(n) && !XARGS.longAttached.includes(n)) return true;
			continue;
		}
		for (let c = 1; c < w.length; c++) {
			if (XARGS.flags.includes(w[c])) continue;
			if (!XARGS.values.includes(w[c]) && !XARGS.attached.includes(w[c])) return true;
			const v = w.slice(c + 1) || (XARGS.values.includes(w[c]) ? words[++i] : "");
			if (w[c] === "I" || w[c] === "i") repl = v || "{}";
			break;
		}
	}
	const fixed = words.slice(0, end);
	const replAfter = (j: number) => repl !== undefined && fixed.slice(j + 1).some((w) => w.includes(repl));
	// Only where a program can start (#53 review R6): past wrappers, options, assignments and one value after a wrapper or an option
	// (`timeout 5`, `sudo -u bob`). A word that may be such a value is checked as a program too; the first word that must be the program ends it.
	let value = false;
	let program = false; // a word was seen that must be a program (not a wrapper, an option, an assignment or a value)
	for (let j = i; j < end; j++) {
		const w = fixed[j];
		const name = commandName(w);
		const maybeValue = value;
		if (repl !== undefined && w.includes(repl)) return true;
		if (C_RUNNERS.has(name)) {
			const scripts = shellScripts(fixed.slice(j));
			if (!scripts || (!maybeValue && !scripts.length) || replAfter(j)) return true;
			if (scripts.some((sc) => lexShell(sc).some((t) => "word" in t && CREDENTIAL_CLIS.has(commandName(t.word))))) return true;
		} else if (CREDENTIAL_CLIS.has(name) && (replAfter(j) || stdinCompletes(name, fixed, j))) return true;
		const wrapper = ENV_WRAPPERS.has(name) || WRAPPERS.has(name);
		if (!wrapper && !w.startsWith("-") && !/^[A-Za-z_]\w*=/.test(w) && !maybeValue) {
			// A program known to run no later word ends the scan; an unknown one (`unbuffer`, `chronic`) may be a wrapper (#53 re-review N1).
			if (NO_LATER_PROGRAM.test(name) || CREDENTIAL_CLIS.has(name) || C_RUNNERS.has(name)) return false;
			program = true;
		}
		value = wrapper || /^(-[A-Za-z]|--[\w-]+)$/.test(w); // a value attached (`-j4`, `--x=y`) leaves the next word to the program
	}
	// No program word: xargs alone runs echo; after a wrapper stdin gives the program; parallel and rush run each input line (#53 review R5).
	return !program && (tool !== "xargs" || i < end);
}

/**
 * Whether words appended to the printer-list program at `words[c]` can make it print a credential: git unless its subcommand is fixed to
 * one other than `credential`, `config`, `var` or `credential-*`; gh and glab unless fixed to a group other than `auth` (no verb, `token`
 * or `status`) or `config` (no verb or `get`); every other program (its rules match a word anywhere after it).
 */
function stdinCompletes(name: string, words: string[], c: number): boolean {
	if (name === "git") {
		const sub = words[subcommand(words, c + 1, GIT_VALUE_OPTS)];
		return sub === undefined || sub === "credential" || sub === "config" || sub === "var" || sub.startsWith("credential-");
	}
	if (name === "gh" || name === "glab") {
		const gi = subcommand(words, c + 1, GH_VALUE_OPTS);
		const [group, verb] = [words[gi], words[subcommand(words, gi + 1, GH_VALUE_OPTS)]];
		return group === undefined || (group === "auth" && [undefined, "token", "status"].includes(verb)) || (group === "config" && [undefined, "get"].includes(verb));
	}
	return true;
}

/**
 * Where the git at `words[k]` prints a remote's URL (#53), as the folder it reads its config from (`gitWorkDir`, `-C` resolved), or null
 * when the words point it at a repository or config the gate does not read: `git remote -v`/`--verbose` (any start), `show`, `get-url`;
 * `git config` on a `remote.*` or `submodule.*` key or a list read (`gitConfigLists`); `git ls-remote --get-url` (any start); `git var -l`.
 */
function remoteUrlListingAt(cwd: string, name: string, words: string[], k: number): string | null | undefined {
	if (name !== "git") return undefined;
	const si = subcommand(words, k + 1, GIT_VALUE_OPTS);
	const [sub, args] = [words[si], words.slice(si + 1)];
	const lists = (sub === "remote" && args.some((a) => /^(-v+|show|get-url)$/.test(a) || longStart(a, "--verbose"))) || (sub === "config" && args.some((a) => /^(remote|submodule)\./i.test(a) || gitConfigLists(a)))
		|| (sub === "ls-remote" && args.some((a) => longStart(a, "--get-url"))) || gitVarLists(sub, args);
	return lists ? (gitWorkDir(cwd, words, k, si) ?? null) : undefined; // `-C` from `cwd`, not the gate's own folder (#53 review R7)
}

/**
 * Whether a command prints a remote URL that may hold a token (#53), found as `printsCredentials` finds a printer: a remote listing
 * (`remoteUrlListingAt`) when the git config it reads holds a URL with userinfo (`configHoldsUserinfo`), or the listing names a repository
 * the gate does not read. A plain URL does not count.
 */
export function printsRemoteUrl(cwd: string, command: string): boolean {
	const dirs = new Set<string>();
	const foreach = new Set<string>();
	let elsewhere = false;
	let unknownSubs = false;
	const fsr = new RealPaths();
	const failed = printerIn(command, (n, w, k) => {
		const d = remoteUrlListingAt(cwd, n, w, k);
		if (d === null) elsewhere = true;
		else if (d !== undefined) dirs.add(d);
		// A listing in a `git submodule foreach` script reads each submodule's config (#58): all of them are read (a superset).
		const si = n === "git" && w.includes("foreach") ? subcommand(w, k + 1, GIT_VALUE_OPTS) : -1;
		const work = w[si] === "submodule" ? gitWorkDir(cwd, w, k, si) : null;
		const subs = work === null ? [] : work === undefined ? undefined : withSubmodules(work, fsr);
		if (!subs) unknownSubs = true;
		else subs.forEach((s) => foreach.add(s));
		return false;
	});
	return failed || elsewhere || (dirs.size > 0 && unknownSubs) || [...dirs, ...(dirs.size ? foreach : [])].some((d) => configHoldsUserinfo(d));
}

/** Userinfo that may be a secret: `scheme://user:pass@` for any scheme, `scheme://token@` for http(s) and ftp(s); a bare SSH user name (`ssh://git@`) is none. */
const SECRET_USERINFO = /^[a-z][\w+.-]*:\/\/[^/@\s:]*:[^/@\s]*@|^([\w.-]+\+)?(https?|ftps?):\/\/[^/@\s]+@/i;

/**
 * Whether the git config read from `cwd` (or only `file`) has a `remote.*.url`/`pushurl` or `submodule.*.url` (#55) value, or a
 * `url.<base>.insteadOf`/`pushInsteadOf` base (the URL git rewrites to), with userinfo (`SECRET_USERINFO`). Read here with `git config -z --get-regexp`, never printed. A config
 * git cannot read (any exit but 1, a timeout, a folder that is gone) counts.
 */
function configHoldsUserinfo(cwd: string, file?: string): boolean {
	try {
		if (file) readRegularFile(file); // a FIFO or a huge file would hang or slow git here: it counts (#66 item 4)
		const config = execFileSync("git", ["config", ...(file ? ["--file", file] : []), "-z", "--get-regexp", "^(remote\\..*\\.(push)?url|url\\..*\\.(push)?insteadof|submodule\\..*\\.url)$"], { cwd, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8");
		return config.split("\0").some((e) => {
			const [key, value] = [e.split("\n")[0], e.slice(e.indexOf("\n") + 1)];
			return SECRET_USERINFO.test(key.startsWith("url.") ? key.slice(4) : value);
		});
	} catch (e) {
		return (e as { status?: number }).status !== 1; // 1: no such key
	}
}

/**
 * A git config file (#53 review C5): `config` or `config.worktree` anywhere below a `.git`, a bare repository's `config` (next to `HEAD`
 * and `objects`, review R9), `~/.gitconfig`, `$XDG_CONFIG_HOME/git/config`.
 */
function isGitConfigFile(abs: string): boolean {
	const p = abs.replace(/\\/g, "/").toLowerCase();
	const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return /(^|\/)\.git\/(.*\/)?config(\.worktree)?$/.test(p) || (basename(p) === "config" && isGitDir(dirname(abs)))
		|| [join(homedir(), ".gitconfig"), join(xdg, "git", "config")].some((c) => c.replace(/\\/g, "/").toLowerCase() === p);
}
/** A folder git reads as a repository's git folder: `HEAD`, `config` and `objects` in it (a `.git` folder, a bare repository). */
const isGitDir = (dir: string) => ["HEAD", "config", "objects"].every((f) => existsSync(join(dir, f)));

/**
 * The start folders of a recursive reader (`words` from its name, `recursiveStarts`) that reads the `.git` folders below them (#53 review
 * R4): `grep -r` unless an `--exclude-dir` skips `.git`, `rg` with `--hidden`, `-.`, `-uu` or more, `--unrestricted` or a positive glob
 * (`-g '*'` lets it in), `ag -u`/`--hidden`/`--unrestricted`, `find -exec`; an option the reader does not know counts. ack and `git grep
 * --no-index` skip it. Search tools' starts are read with their option values (`searchArgs`), as `recursiveCredentialRead` reads them.
 */
function gitDirWalkStarts(words: string[]): string[] {
	const name = commandName(words[0] ?? "");
	const found = recursiveStarts(words);
	if (!found || !["find", "grep", "rg", "ag"].includes(name)) return [];
	if (name === "find") return found.starts;
	const sa = searchArgs(words, name);
	const raw = words.slice(1);
	const n = (o: string) => sa.opts.filter(([x]) => x === o).length;
	const walks = sa.unknown || (name === "grep" ? !sa.opts.some(([x, v]) => x === "--exclude-dir" && fnmatch(v, ".git"))
		: name === "ag" ? n("-u") > 0 || ["--hidden", "--unrestricted"].some((f) => hasLong("ag", raw, f))
		: n("-.") > 0 || n("-u") > 1 || ["--hidden", "--unrestricted"].some((f) => hasLong("rg", raw, f)) || sa.opts.some(([x, v]) => ["-g", "--glob", "--iglob"].includes(x) && !v.startsWith("!")))
		// `-g '!.git'` skips it (review M2), unless a positive glob may let it in again: rg's last matching glob wins (review 2 N2).
		&& !(name === "rg" && sa.opts.some(([x, v]) => ["-g", "--glob", "--iglob"].includes(x) && /^!(\*\*\/)?\.git(\/(\*\*)?)?$/.test(v))
			&& !sa.opts.some(([x, v]) => ["-g", "--glob", "--iglob"].includes(x) && !v.startsWith("!")));
	const starts = sa.unknown ? [...sa.operands, "."] : sa.given ? sa.operands : sa.operands.slice(1);
	return walks ? (starts.length ? starts : ["."]) : [];
}

/**
 * The git config files a recursive read from folder `top` reads (#55): of every `.git` folder or bare repository at any depth below `top`
 * but in `node_modules`, its `config` and each `modules/**\/config` (submodules, nested too). In a git repository git lists what may hold
 * one (`gitFiles`: a nested repository or an ignored folder as `dir/`, walked; a submodule's own `.git`; an untracked bare repository's
 * `config`; and every folder git enters, for a `.git` it does not list, #58); outside one, or for a reader that follows links, a readdir
 * walk. Listings and folder checks count against `budget` (entries, as the #48 walk) and each git listing against the resolver's budget;
 * over either it throws (fails closed).
 */
function gitConfigsBelow(top: string, follow: boolean, fsr: RealPaths, budget: { left: number }): string[] {
	const configs = new Set<string>();
	const list = (dir: string): Dirent[] => {
		let ents: Dirent[];
		try {
			ents = readdirSync(dir, { withFileTypes: true });
		} catch {
			ents = []; // not a folder, gone or unreadable: the reader reads nothing there either
		}
		// Only a folder can hold a `.git`: files do not count (review I6), so a large ignored `.venv` stays within the budget.
		if ((budget.left -= ents.filter((e) => e.isDirectory()).length + 1) < 0) throw new Error("too large to check");
		return ents;
	};
	// A git folder's own config, then its `modules/` (a module name may hold `/`, so a folder that is no git folder is walked).
	const addGitDir = (g: string) => {
		for (const queue = [g]; queue.length; ) {
			const d = queue.shift()!;
			const repo = isGitDir(d);
			if (repo) configs.add(join(d, "config"));
			const at = repo ? join(d, "modules") : d;
			for (const e of list(at)) if (e.isDirectory()) queue.push(join(at, e.name));
		}
	};
	// A `.git` entry as a repository, whether or not git lists it (#58): a folder, or a file whose `gitdir:` names one; an unreadable file throws (fails closed).
	const checked = new Set<string>();
	const addDotGit = (folder: string) => {
		if (checked.has(folder)) return;
		checked.add(folder);
		if (--budget.left < 0) throw new Error("too large to check");
		const g = join(folder, ".git");
		const st = lstatSafe(g);
		// Any `.git/config` is read by `grep -r`, also in a `.git` folder that is no complete repository (no `HEAD` or `objects`) (#101).
		if (existsSync(join(g, "config"))) configs.add(join(g, "config"));
		if (follow ? isGitDir(g) : st?.isDirectory()) addGitDir(g);
		else if (st?.isFile()) {
			const to = /^gitdir:\s*(.+?)\s*$/m.exec(readRegularFile(g))?.[1];
			if (to === undefined) throw new Error(`${g} names no gitdir`);
			addGitDir(resolve(folder, to));
		}
	};
	const seen = new Set<string>();
	for (const queue = [top]; queue.length; ) {
		const dir = queue.shift()!;
		if (seen.has(dir)) continue;
		seen.add(dir);
		if (isGitDir(dir)) {
			addGitDir(dir); // a bare repository
			continue;
		}
		addDotGit(dir);
		const useGit = !follow && (dir === top || existsSync(join(dir, ".git")));
		if (useGit) fsr.count();
		const listed = useGit ? gitListing(fsr, dir, true) : undefined;
		for (const rel of listed ?? []) {
			const parts = rel.replace(/\/$/, "").split("/");
			if (parts.includes("node_modules")) continue;
			const abs = join(dir, ...parts);
			// Every folder git enters may hold a `.git` it does not list: `git init` in a folder whose files the outer repository tracks (#58), a submodule.
			for (let n = 1; n < parts.length && parts[n - 1] !== ".git"; n++) addDotGit(join(dir, ...parts.slice(0, n)));
			if (rel.endsWith("/")) queue.push(abs); // a nested repository or an ignored folder
			else if (parts.at(-1) === "config" && isGitDir(dirname(abs))) configs.add(abs); // an untracked bare repository
		}
		// From inside an ignored folder git lists only `./`: that folder is walked (review C1).
		if (listed && !listed.some((rel) => join(dir, rel.replace(/\/$/, "")) === dir)) continue;
		for (const e of list(dir)) {
			if (e.name === "node_modules" || e.name === ".git") continue;
			if (e.isDirectory()) queue.push(join(dir, e.name));
			else if (follow && e.isSymbolicLink()) queue.push(fsr.real(join(dir, e.name)));
		}
	}
	return [...configs];
}

/** `gitFiles` once per folder and kind for each tool call (`fsr.gitLists`), shared by the #48 search and the #55 config search. */
function gitListing(fsr: RealPaths, top: string, ignored: boolean): string[] | undefined {
	const key = `${top}\0${ignored}`;
	if (!fsr.gitLists.has(key)) fsr.gitLists.set(key, gitFiles(top, ignored));
	return fsr.gitLists.get(key);
}
/** The files repository `root` tracks, submodules included (`gitFiles`), once per tool call. */
function trackedFiles(fsr: RealPaths, root: string): string[] | undefined {
	const key = `${root}\0tracked`;
	if (!fsr.gitLists.has(key)) fsr.gitLists.set(key, gitFiles(root, false, 0, true));
	return fsr.gitLists.get(key);
}
/** The repository of `dir` and every submodule in it, nested ones too (`git submodule foreach --recursive`, #58); undefined when git cannot list them. */
function withSubmodules(dir: string, fsr: RealPaths): string[] | undefined {
	const root = gitRoot(dir);
	if (!root) return [dir];
	const files = trackedFiles(fsr, root);
	if (!files || files.some((f) => f.endsWith("/"))) return undefined; // a submodule git could not list
	return [root, ...files.filter((f) => f.endsWith("/.git")).map((f) => join(root, f.slice(0, -5)))];
}

/** The `-g`, `--glob` and `--iglob` values of an rg command, in order; `--glob-case-insensitive` makes every one case-insensitive, unless any `--no-glob-case-insensitive` is there too (rg obeys the last; fails closed, #71 review N1). */
const rgGlobs = (reader: string[]) => {
	const opts = searchArgs(reader, "rg").opts;
	const all = opts.some(([n]) => n === "--glob-case-insensitive") && !opts.some(([n]) => n === "--no-glob-case-insensitive");
	return opts.filter(([n]) => ["-g", "--glob", "--iglob"].includes(n)).map(([n, glob]) => ({ glob, ignoreCase: all || n === "--iglob" }));
};

/**
 * The first `WALK_SKIP` folder name that a positive rg glob lets in (#68): the walk never lists `node_modules` or `.git`, so a glob that can
 * match one reads there unchecked. In order, the last glob that matches a name decides (rg's rule); a positive glob with `/` counts by its last
 * segment (`src/**` matches any name), braces expanded, case ignored (fails closed). A `!` glob leaves the folders out at every depth only as
 * a bare name (`!node_modules`, `!node_modules/`) or `!**\/name`, `!**\/name/**`: rg anchors a glob with another `/`, so `!node_modules/**`
 * and `!/node_modules` leave out only the root folder, and a `src/node_modules` stays in. A `!` glob matches with case unless `ignoreCase`
 * (`--iglob`, `--glob-case-insensitive`). A glob with `\` or too many braces may match anything.
 */
function globLetsInSkipped(globs: { glob: string; ignoreCase: boolean }[]): string | undefined {
	return [...WALK_SKIP].find((name) => {
		let walked = false;
		for (const { glob: g, ignoreCase } of globs) {
			const neg = g.startsWith("!");
			const alts = g.includes("\\") ? undefined : expandBraces((neg ? g.slice(1) : g).replace(/\/+$/, ""));
			if (!alts) walked ||= !neg; // may match anything: a `!` one is not counted (fails closed)
			else if (neg) {
				const bare = (a: string) => /^\*\*\/([^/]+)(\/\*\*)?$/.exec(a)?.[1] ?? a;
				if (alts.some((a) => !bare(a).includes("/") && (ignoreCase ? globMatcher(bare(a), true).test(name) : fnmatch(bare(a), name)))) walked = false;
			} else if (alts.some((a) => globMatcher(a.split("/").pop() ?? "", true).test(name))) walked = true;
		}
		return walked;
	});
}

/**
 * A word of simple command `words` (after the command word, globs expanded, `~`/`$HOME` read as the home folder, through links) that names a
 * git config file whose URLs hold a token (`configHoldsUserinfo` on that file), or a recursive read that starts inside a `.git` (#53 review
 * C5), or that reads the `.git` folders below its start (`gitDirWalkStarts`, review R4) when a git config file there holds one: of every
 * repository at any depth, submodule configs under `.git/modules/` too (`gitConfigsBelow`, #55). Over a budget, a hit (fails closed).
 */
/**
 * Whether a git command can label a blob it names as a path of its own (#79 review I5): `mktree`, `read-tree`, `fast-import`, `replace`, `update-index
 * --cacheinfo|--index-info`, `notes add -C|-c`, `hash-object -w`. A dangling `.env` blob so labelled counts as held at that path, and a read
 * of it passes the object checks, so the gate refuses these for crew and asks a person.
 */
export function relabelsObjects(words: string[]): boolean {
	const ci = commandIndex(words);
	if (commandName(words[ci] ?? "") !== "git") return false;
	const gi = subcommand(words, ci + 1, GIT_VALUE_OPTS);
	const [sub, args] = [words[gi], words.slice(gi + 1)];
	if (sub === "mktree" || sub === "read-tree" || sub === "fast-import") return true;
	if (sub === "replace") return !args.some((a) => /^(-l|--list|-d|--delete)$/.test(a)); // `--edit`, `--graft`, `--convert-graft-file` too (#83 gap 3)
	if (sub === "update-index") return args.some((a) => /^--(ca|index-i)/.test(a));
	if (sub === "notes") return args.some((a) => /^-[A-Za-z]*[Cc]|^--re(u|e)/.test(a));
	return sub === "hash-object" && args.some((a) => /^-[A-Za-z]*w|^--w/.test(a));
}

export function gitConfigReads(cwd: string, words: string[], fsr = new RealPaths()): string | undefined {
	try {
		const home = homedir();
		// Every word, whatever its name: a link (`cfglink`) leads to a `.git/config` (#70). Each is checked as written and as Pi rewrites it (#69).
		// A search pattern is no path (#66 item 7): `rg cfglink src` with a link of that name does not read the config. A word that is also an operand stays.
		const patterns = notPathsOf(words);
		const count = (list: string[], w: string) => list.filter((x) => x === w).length;
		for (const v of words.slice(1).filter((w) => count(patterns, w) < count(words, w)).flatMap(wordValues)) {
			for (const p of wordPaths(cwd, v, fsr)) {
				const q = p.replace(HOME_WORD, () => home);
				for (const abs of new Set([resolve(cwd, q), resolve(cwd, piPath(q))])) {
					const file = [abs, fsr.real(abs)].find(isGitConfigFile);
					if (file && configHoldsUserinfo(cwd, file)) return `${v} (a git config file whose URLs hold a token)`;
				}
			}
		}
		const reader = words.slice(commandIndex(words));
		const letIn = commandName(reader[0] ?? "") === "rg" ? globLetsInSkipped(rgGlobs(reader)) : undefined;
		if (letIn) return `${letIn} (a glob that lets rg into a folder the gate does not walk)`;
		const shipped = packageCredentialRead(cwd, words, fsr);
		if (shipped) return shipped;
		const walked = new Set(gitDirWalkStarts(reader));
		const follow = !!recursiveStarts(reader)?.follow;
		const budget = { left: WALK_ENTRIES };
		for (const v of new Set([...(recursiveStarts(reader)?.starts ?? []), ...walked])) {
			for (const p of walked.has(v) ? wordPaths(cwd, v, fsr) : [v]) {
				const q = p.replace(HOME_WORD, () => home);
				for (const real of new Set([fsr.real(resolve(cwd, q)), fsr.real(resolve(cwd, piPath(q)))])) {
					if (/(^|\/)\.git(\/|$)/i.test(real.replace(/\\/g, "/"))) return `${v} (a recursive read inside .git)`;
					if (!walked.has(v)) continue;
					for (const config of gitConfigsBelow(real, follow, fsr, budget)) {
						fsr.count();
						if (configHoldsUserinfo(real, config)) return `${v} (a recursive read of a .git folder whose URLs hold a token)`;
					}
				}
			}
		}
	} catch {
		return `${words.slice(1).join(" ")} (too large to check)`;
	}
	return undefined;
}

/** Credential files in the home folder (#53), as paths from it, in every session; `**` entries hold token caches. */
const HOME_CREDENTIALS = [".git-credentials", ".config/gh/hosts.yml", ".docker/config.json", ".aws/credentials", ".npmrc", ".netrc", ".pgpass", ".config/gcloud/**", ".azure/**", ".ssh/**", ".pi/agent/auth.json"];
/** Files in those folders that hold no secret: ssh's known hosts and public keys. */
const HOME_NOT_CREDENTIAL = /^\.ssh\/(.*\/)?(known_hosts(\.old)?|[^/]*\.pub)$/;
/** One file each `**` entry may hold, for globs and folders above them. */
const HOME_CREDENTIAL_SAMPLES = [...HOME_CREDENTIALS.map((g) => g.replace("**", "credentials.db")), ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa"];
/** Every folder and file name in those paths: a word without one names no home credential file, so it needs no resolving. */
const HOME_CREDENTIAL_PARTS = new Set(HOME_CREDENTIALS.flatMap((c) => c.split("/")).filter((x) => x !== "**"));
/** The home folder as a word may start with it: `~` or `~user` (read as the home folder, fails closed), `$HOME`, `${HOME}`, `%USERPROFILE%`, `$env:USERPROFILE`, `$env:HOME`. */
const HOME_WORD = /^(~[^/\\]*|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:(USERPROFILE|HOME))(?=[\\/]|$)/i;

/**
 * Whether path `p` names a credential file in the home folder (`HOME_CREDENTIALS`, #53), in any case: `HOME_WORD` read as the home folder
 * (unless `expand` is false, for a quoted word), relative to `cwd` (without it, only an absolute path), a glob that may match one (also an
 * absolute glob above the home folder, `/home/*\/.netrc`), and with `folder` a folder above one (a recursive read's start, a folder tool). A word below the
 * home folder is resolved through its links (#66 item 6), except one inside the project (`inProjectIsPlain`: `cwd` is the project, whose links `readerLinkHits` reads).
 */
export function isHomeCredentialPath(cwd: string | undefined, p: string, folder = false, expand = true, inProjectIsPlain = false): boolean {
	const home = homedir();
	// `~name/` is another user's home, read as ours: with `..` after it, or ending in a credential file, it counts anyway (#53 review R8).
	const other = expand ? /^~[^/\\]+[/\\](.*)$/.exec(p)?.[1].replace(/\\/g, "/").toLowerCase() : undefined;
	if (other !== undefined && (other.split("/").includes("..") || HOME_CREDENTIALS.some((c) => `/${other}`.endsWith(`/${c}`) || (c.endsWith("/**") && `/${other}`.includes(`/${c.slice(0, -2)}`))))) return true;
	const v = piPath(expand ? p.replace(HOME_WORD, () => home) : p.startsWith("~") ? `./${p}` : p).replace(/\\/g, "/");
	if (cwd === undefined && !isAbsolute(v)) return false;
	const abs = resolve(cwd ?? "/", v);
	// Also as the OS names the part before the first glob, against the home folder so named (`canonicalPath`): a link, or on Windows an
	// 8.3 name (`C:\Users\FURKAN~1`) where homedir() gives the long one (#64).
	// Only for a word that may name one (a glob, a folder, a credential file's name or folder, a word below the home folder but outside the
	// project, whose links `readerLinkHits` does not see: `~/k` -> `~/.ssh`, or a part that may be an 8.3 name `SSH~1`, #66 item 6): resolving costs file-system calls.
	const segs = abs.split(/[\\/]/);
	const k = segs.findIndex((x) => GLOB_CHARS.test(x));
	if (homeCredentialMatch(home, abs, folder)) return true;
	const maybeLinked = segs.some((x) => /~\d/.test(x)) || (isUnder(abs, home) && !(inProjectIsPlain && cwd !== undefined && isUnder(abs, cwd)));
	if (!folder && k < 0 && !maybeLinked && !segs.some((x) => HOME_CREDENTIAL_PARTS.has(x.toLowerCase()))) return false;
	const real = k < 0 ? canonicalPath(abs) : `${canonicalPath(`${segs.slice(0, k).join("/")}/`)}/${segs.slice(k).join("/")}`;
	return homeCredentialMatch(canonicalPath(home), real, folder);
}

/** `isHomeCredentialPath` for absolute `abs` and home folder `home`, either separator: a glob by segment, else the path from the home folder. */
export function homeCredentialMatch(homeDir: string, absPath: string, folder: boolean): boolean {
	const [home, abs] = [homeDir, absPath].map((x) => x.replace(/\\/g, "/").replace(/(.)\/+$/, "$1"));
	if (GLOB_CHARS.test(abs)) {
		// Segment by segment, as bash matches: a glob segment matches a dot name only when it starts with a dot (`/*/*` misses `.netrc`).
		const pat = abs.split("/").map((x) => ({ x, g: segmentMatcher(x) }));
		const segOk = (x: string, n: number) => pat[n].g.test(x) && (!x.startsWith(".") || pat[n].x.startsWith("."));
		const matches = (path: string[]) => path.length === pat.length && path.every(segOk);
		const files = HOME_CREDENTIAL_SAMPLES.map((s) => `${home}/${s}`.split("/"));
		// A glob below a folder that may be ~/.ssh (`~/.ssh/id_*`, `~/.s*/id_ed25519`, #63) counts unless it can match only `known_hosts*` or `*.pub` names (review 3 R3-2).
		const sshAt = [...home.split("/"), ".ssh"];
		const ssh = pat.length > sshAt.length && sshAt.every(segOk) && !/^known_hosts|\.pub$/i.test(abs.split("/").pop() ?? "");
		return ssh || files.some((f) => matches(f) || (folder && f.some((_, n) => n > 0 && matches(f.slice(0, n)))));
	}
	const rel = relative(home, abs).replace(/\\/g, "/").toLowerCase();
	if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return false;
	return (HOME_CREDENTIALS.some((c) => globMatcher(c).test(rel)) && !HOME_NOT_CREDENTIAL.test(rel)) || (folder && (rel === "" || HOME_CREDENTIAL_SAMPLES.some((s) => s.toLowerCase().startsWith(`${rel}/`))));
}

/**
 * The words of `command` that name a credential file in the home folder (`isHomeCredentialPath`, #53): in each simple command as
 * `printsCredentials` reads them (also in nested shell code and substitutions), relative to `cwd` and to a `cd` before them, with each
 * word's `x=` and `-x` values and its raw spelling (backslashes kept: `type %USERPROFILE%\.aws\credentials`), and a recursive read's start
 * above one. Quoted text is one word, and `~` in quotes stays literal; `echo`/`printf` words, search patterns and git's and gh's message
 * values (`notPathWords`, `TEXT_OPTIONS`) are text, so `git commit -m 'parse ~/.netrc'` and `grep -rn '~/.npmrc' docs` name none. A link to one is
 * a reader's link outside the project (`readerLinkHits`). Deeper than 4 levels or too long: one hit (fails closed).
 */
export function homeCredentialPaths(command: string, cwd?: string): string[] {
	const hits = new Set<string>();
	const top = new Set(scannedForms(command));
	const seen = new WeakSet<string[]>();
	let dir = cwd;
	const failed = printerIn(command, (_n, words, k, toks) => {
		if (k !== 0 || seen.has(words)) return false;
		seen.add(words);
		const ci = commandIndex(words);
		const name = commandName(words[ci] ?? "");
		if (name !== "echo" && name !== "printf") {
			const drop = notPathWords(words.map((w) => `'${w.replace(/'/g, "'\\''")}'`).join(" "));
			words.forEach((w, i) => {
				// `-m`/`-t` give a message or title only to git and gh: `cat -t ~/.netrc` prints the file (#53 review R1).
				if (drop.has(w) || (/^(git|gh)$/.test(name) && TEXT_OPTIONS.has(words[i - 1] ?? ""))) return;
				const expand = !toks[i].q || (toks[i].q === '"' && !w.startsWith("~"));
				for (const v of new Set([...wordValues(w), toks[i].raw])) if (isHomeCredentialPath(dir, v, false, expand, dir === cwd)) hits.add(`${v} (a credential file in the home folder)`);
			});
			// cmd and PowerShell keep backslashes in their script (`cmd /c "type %USERPROFILE%\.netrc"`): read it from the raw words too.
			if (/^(cmd|pwsh|powershell)$/.test(name)) for (const sc of shellScripts(toks.map((t) => t.raw)) ?? []) for (const h of homeCredentialPaths(sc, dir)) hits.add(h);
			for (const v of recursiveStarts(words.slice(ci))?.starts ?? []) if (isHomeCredentialPath(dir, v, true)) hits.add(`${v} (a folder that holds a credential file in the home folder)`);
		}
		if (CD_COMMANDS.has(name)) dir = resolve(dir ?? "/", piPath((cdTarget(words, ci) ?? "~").replace(HOME_WORD, () => homedir())));
		return false;
	}, 0, (form) => {
		if (top.has(form)) dir = cwd;
		return false;
	});
	if (failed) hits.add("(too deep or too long to check)");
	return [...hits];
}

/**
 * For Pi's `read`, `grep`, `find` and `ls` tools (#53 review C4): a `path` (Pi's `~` and `@` rules, through links) that is a credential
 * file in the project as `cat` counts one (`read`, and `grep`/`find` on the file itself, #55 follow-up), or in the home folder (`isHomeCredentialPath`; for `grep` and `find` also a folder above one), or a git config file whose URLs hold a
 * token (`gitConfigReads`: for `read` the file; for `grep`, which runs `rg --hidden`, also a start in such a repository, review R4;
 * `find` runs `fd`, which prints names, so only the home rule applies to it, #55 review M2). For a `crew` role, also a `grep` that reaches a credential file in the project (`recursiveCredentialRead` as
 * `rg --hidden`, which obeys .gitignore: an ignored `.env` is not read, #48 and re-review N2). The gate asks: a person decides, a crew role is refused.
 */
export function toolReadsCredential(cwd: string, tool: string, input: Record<string, unknown>, fsr = new RealPaths(), crew = false): string | undefined {
	if (!["read", "grep", "find", "ls"].includes(tool)) return undefined;
	const raw = String(input.path ?? input.file_path ?? ".");
	const was = fsr.literal;
	fsr.literal = true; // a tool's path is one path, never a glob (#67)
	try {
		for (const form of toolPathForms(cwd, tool, raw)) {
			const hit = formReadsCredential(cwd, tool, input, raw, form, fsr, crew);
			if (hit) return hit;
		}
		return undefined;
	} finally {
		fsr.literal = was;
	}
}

/**
 * The paths a Pi tool may read for `raw` (#69): as Pi rewrites it (`piPath`, the same `resolveToCwd` in read, grep, find, ls, edit and write of
 * Pi 1.4.0 and 1.5.0), and as written, for a caller whose tool reads the path as written (crew's Claude Code engine). `read` also tries
 * Pi's variants of a path that does not exist (`resolveReadPath`: narrow no-break space before AM/PM, NFD, curly quotes). A hit on any form counts.
 */
function toolPathForms(cwd: string, tool: string, raw: string): string[] {
	const pi = piPath(raw);
	const forms = [pi, raw];
	if (tool === "read") {
		const abs = resolve(cwd, pi);
		const nfd = abs.normalize("NFD");
		const curly = (p: string) => p.replace(/'/g, "\u2019");
		forms.push(abs.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(abs), curly(nfd));
	}
	return [...new Set(forms)];
}

/** `toolReadsCredential` for one form of the path (`toolPathForms`); `raw` is what the tool was given, for the message. */
function formReadsCredential(cwd: string, tool: string, input: Record<string, unknown>, raw: string, form: string, fsr: RealPaths, crew: boolean): string | undefined {
	const folder = tool === "grep" || tool === "find";
	const real = fsr.real(resolve(cwd, form));
	if (isHomeCredentialPath(cwd, form, folder) || isHomeCredentialPath(undefined, real, folder)) return `${raw} (a credential file in the home folder)`;
	if (tool === "ls") return undefined;
	// Pi's `find` runs `fd`, which prints names, not content (review M2): only the home rule above applies to it.
	if (tool === "find") return undefined;
	// A process's environment (`/proc/self/environ`, also through a link) or a read at or below `/proc` or `/`: Pi's tools read it as `cat` would (#43, review 2).
	// The path is tested directly too, and given after `--`: a path that starts with `-` is no option (review 3 R3-1).
	const atProc = (p: string) => /^([a-z]:)?\/$|^\/proc(\/|$)/i.test(p.replace(/\\/g, "/"));
	if (atProc(resolve(cwd, form)) || atProc(real) || ["environ", "unchecked"].includes(recursiveEnvironReader(cwd, ["rg", "-e", "x", "--", form], fsr) ?? "")) return `${raw} (a process environment file)`;
	// A credential file (`.env`, `.env.production`; not a template) as `cat` reads it, through a link (`readerLinkHits`, #55 follow-up), also
	// outside the project, given or real (review I3), and a link in the project that leads out of it.
	if (tool === "read" || !fsr.entries(real)) {
		const hit = readerLinkHits(cwd, ["cat", form], fsr).find((h) => / \((a credential file|too large to check|a link that leads outside the project)\)$/.test(h));
		if (hit) return hit;
	}
	const glob = typeof input.glob === "string" ? ["--glob", input.glob] : [];
	const config = gitConfigReads(cwd, tool === "grep" ? ["rg", "--hidden", ...glob, "-e", "x", "--", form] : ["read", form], fsr);
	if (config || !crew || tool !== "grep") return config;
	return recursiveCredentialRead(cwd, ["rg", "--hidden", "--no-config", ...glob, "-e", String(input.pattern ?? ""), "--", form], fsr, undefined, false, true);
}

/**
 * Whether a command prints a stored credential (#52): `gh auth token`, `gh auth status -t`/`--show-token`, `git credential fill|get`, a
 * `git credential-*`, `git-credential-*` or `docker-credential-*` helper, `git config` on a `credential.*` or `http.*extraheader` key or
 * with `--list`/`--get-regexp`/`--get-urlmatch`, `npm token`, an npm/pnpm/yarn/bun registry auth key, `yarn config --no-redacted`, `aws configure
 * get` of a secret key, `aws configure export-credentials`, `aws ecr get-login-password`, `gcloud auth print-*-token`, `gcloud config
 * config-helper`, `az account get-access-token`, `heroku auth:token`, `vercel tokens`, `fly auth token`, macOS `security find-*-password
 * -w`/`-g` and `dump-keychain`, PowerShell's `Get-StoredCredential`, `ConvertFrom-SecureString` and `.GetNetworkCredential()`. Found as
 * crew's person-only commands are (`runsPersonOnlyCrew`): the program word anywhere in each simple command (`sudo`, `timeout 5`, `find
 * -exec`, `xargs`), in substitutions and in the shell code a program runs (`shellScripts`), in each scanner spelling; quoted text is data.
 * Deeper than 4 levels, over MAX_READ_CHARS, or a command it throws on, counts (fails closed). `gh auth status` alone does not.
 */
export function printsCredentials(command: string, depth = 0): boolean {
	return printerIn(command, credentialPrinterAt, depth, (form) => /\b(get-storedcredential|convertfrom-securestring)\b|\.getnetworkcredential\s*\(/i.test(form.replace(/['"`\\]/g, "")));
}

/** `printsCredentials`'s walker: whether `at` holds for a program word in `command`, or `text` for one of its spellings (fails closed). */
function printerIn(command: string, at: (name: string, words: string[], k: number, toks: { word: string; raw: string; q?: string }[]) => boolean, depth = 0, text = (_form: string) => false): boolean {
	try {
		if (depth > MAX_OUTBOUND_DEPTH || command.length > MAX_READ_CHARS) return true;
		return scannedForms(command).some((form) => {
			if (text(form)) return true;
			if (substitutions(form).some((s) => printerIn(s, at, depth + 1, text))) return true;
			let words: string[] = [];
			let toks: { word: string; raw: string; q?: string }[] = []; // `raw` keeps backslashes, for a Windows path (`C:\\bin\\gh.exe`)
			for (const t of [...lexShell(form), { op: ";" }]) {
				if ("word" in t) {
					words.push(t.word);
					toks.push(t);
					continue;
				}
				if (words.some((w, k) => at(commandName(w), words, k, toks) || at(commandName(toks[k].raw), words, k, toks))) return true;
				const scripts = shellScripts(words);
				if (!scripts || scripts.some((sc) => sc !== form && printerIn(sc, at, depth + 1, text))) return true;
				words = [];
				toks = [];
			}
			return false;
		});
	} catch {
		return true;
	}
}

/**
 * Whether absolute path `p`, globs and `..` included, can name `/proc/<pid>/environ` or `/proc/<pid>/task/<tid>/environ`. It also follows
 * the links that lead there, each tried as a plain folder too: `/dev/fd` (to `/proc/self/fd`) and `/proc/<pid>/root` (to `/`); after
 * `/proc/<pid>/cwd` (anywhere) a last part that may be `environ` counts. A thread's `root` and `cwd` (`/proc/<pid>/task/<tid>/root`) too. Past 5000 steps, all tries together, it counts (fails closed).
 */
function mayBeEnvironFile(p: string, segs = p.split("/"), from = 0, s: string[] = [], steps = { left: 5000 }): boolean {
	const is = (seg: string | undefined, name: string) => seg !== undefined && globMatcher(seg, true).test(name);
	for (let i = from; i < segs.length; i++) {
		if (--steps.left < 0) return true;
		if (segs[i] === "..") s = s.slice(0, -1);
		else if (segs[i] && segs[i] !== ".") s = [...s, segs[i]];
		else continue;
		if (s.length === 2 && is(s[0], "dev") && is(s[1], "fd") && mayBeEnvironFile(p, segs, i + 1, ["proc", "self", "fd"], steps)) return true;
		// `/proc/<pid>/root` and `cwd`, also a thread's (`/proc/<pid>/task/<tid>/root`).
		const link = is(s[0], "proc") && (s.length === 3 || (s.length === 5 && is(s[2], "task"))) ? s.at(-1) : undefined;
		if (is(link, "root") && mayBeEnvironFile(p, segs, i + 1, [], steps)) return true;
		if (is(link, "cwd") && is(segs.at(-1), "environ")) return true;
	}
	return is(s[0], "proc") && is(s.at(-1), "environ") && (s.length === 3 || (s.length === 5 && is(s[2], "task")));
}

/** Version of what this file decides (ADR 0008); the gate marker sends it so crew can see whether the gate's copy is the one crew tested. Raise it with a rule change crew must know of. */
export const GATE_RULES_SCHEMA = 6;

// ---- ADR 0008 phase 2a: rule ids, GATE_ROWS and the one order function (no change to any verdict) ----

/** A built-in row of the gate: `locked` rows can never be turned off by an owner (ADR 0008 decision 4.4; `parseCommandRules` ignores an `off` id of one). */
export interface GateRow {
	id: string;
	kind: "danger" | "outbound" | "crew-state" | "credential" | "environment" | "outside" | "tier2" | "sandbox" | "list" | "repo";
	reason: string;
	locked: boolean;
}

/**
 * `DANGEROUS`, split where one pattern holds rows of both kinds (find -delete or -exec, git restore or filter-branch), so a refusal names its row.
 * `isDangerous` still decides (crew pins the `DANGEROUS` list itself); a test keeps the two equal.
 */
const DANGER_ROWS: (GateRow & { pattern: RegExp })[] = (
	[
		["rm-rf", false, RM_PATTERN, "rm -r or rm -f deletes files and folders"],
		["git-rm", false, GIT_RM_PATTERN, "git rm -r or -f deletes files and folders (not with --cached)"],
		["find-delete", false, /\bfind\b.*\s-delete/i, "find -delete deletes every match"],
		["find-exec", true, /\bfind\b.*\s-exec(dir)?\s/i, "find -exec runs a program on every match"],
		["disk-wipe", true, /\b(shred|wipefs|mkfs)\b|\bdd\s+if=/i, "wipes or formats a disk or a file"],
		["xargs-rm", false, /\bxargs\b.*\brm\b/i, "xargs rm deletes what it is given"],
		["rmdir-s", false, /\b(rmdir|del|rd)\s+\/s\b/i, "deletes a folder tree on Windows"],
		["remove-item", false, /\bRemove-Item\b/i, "PowerShell's delete"],
		["sudo", true, /\b(sudo|doas)\b/i, "sudo or doas runs as another user"],
		["chmod-777", true, /\b(chmod|chown)\b.*777/i, "opens file permissions to everyone"],
		["push-force", true, /\bgit\s+push\b.*(--force|\s-f\b|--force-with-lease|--delete|\s:)/i, "a forced or deleting push rewrites or removes remote history"],
		["push-main", true, /\bgit\s+push\b.*\b(main|master)\b/i, "a push to main or master"],
		["git-reset-hard", false, /\bgit\s+reset\s+--hard\b/i, "discards uncommitted work"],
		["git-clean", false, /\bgit\s+clean\s+-[a-z]*f/i, "deletes untracked files"],
		["git-branch-d", false, /\bgit\s+branch\s+-D\b/i, "force-deletes a branch"],
		["git-checkout-dot", false, /\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i, "discards every uncommitted change"],
		["git-restore", false, /\bgit\s+restore\b/i, "discards work"],
		["git-stash-drop", false, /\bgit\s+stash\s+(drop|clear)\b/i, "discards stashed work"],
		["git-filter", true, /\bgit\s+(filter-branch|filter-repo)\b/i, "rewrites history and can run any program"],
		["supabase-db", true, /\bsupabase\s+db\s+(reset|push)\b/i, "changes or resets a database"],
		["db-drop", true, /\b(drop|truncate)\s+(table|database|schema)\b/i, "destroys database data"],
		["publish", true, /\bnpm\s+publish\b|\bbun\s+publish\b/i, "publishes a package"],
		["deploy", true, /\b(vercel|railway|eas)\b.*\b(deploy|submit|up|--prod)\b/i, "deploys to production"],
	] as const
).map(([name, locked, pattern, reason]) => ({ id: `danger:${name}`, kind: "danger", reason, locked, pattern }));

/** The rule id of a dangerous command: its row (`danger:<name>`). When several rows match, a locked one is named first, so an owner's `off` is never matched to an unlocked row while a locked one also refuses. */
const dangerRule = (command: string, off: readonly string[] = []) => {
	const forms = dangerForms(command);
	const hits = DANGER_ROWS.filter((r) => forms.some((f) => r.pattern.test(f)));
	// `off` filters row by row: a row the owner turned off is dropped, and a locked one never is.
	const active = hits.filter((r) => r.locked || !off.includes(r.id));
	return hits.length ? (active.find((r) => r.locked) ?? active[0])?.id : "danger:other";
};

// ---- ADR 0008 phase 3b: the allow list, classes R (reads) and T (formatters), applied per part behind `list: 1` ----

/** One program (with its subcommand) of the allow list (ADR 0008 decision 1). A part matches only with these options; anything else is unlisted and stays `judge`. */
export interface ListEntry {
	/** `list:<name>`: the part's rule, and what an owner puts in `off` to remove the entry. */
	id: string;
	/** R reads and writes nothing; T formats files inside the project. Both apply with `list: 1`. X runs the repo's own code and applies only with `list: 1` and `run: 1` (`classXBlocker`). */
	class: "R" | "T" | "X";
	/** The command words as typed (`docker context ls`): no path, no glob, no option between them. */
	cmd: string;
	/** Options that take no value. A one-letter one may sit in a cluster (`-aq`) unless `exact`. */
	flags: string[];
	/** Options whose value is attached (`-n5`, `--name=v`) or the next word. The value is text to the program, never a file. */
	values: string[];
	/** Options are whole words only, never a cluster (go's `-l`). */
	exact?: true;
	/** The other words: files whose content it prints (`read`: a folder is unlisted), files it only names (`name`), `text`, or a formatter's files and folders (`walk`). Absent: it takes none. */
	operands?: "read" | "name" | "text" | "walk";
	min?: number;
	/** The most operands. An entry with a `max` takes no unquoted glob (bash may expand it to more words). */
	max?: number;
	/** Every operand must match. */
	operand?: RegExp;
	/** The option that makes a `walk` entry write its operands. */
	writes?: string;
	/** Variables that make the program read another config, reach another host or run another program: with one set (in the step's environment or the process) the entry is unlisted. */
	env?: string[];
	/** Class X only: the options that make the part unlisted (`refusedFlag`). Every other plain flag is accepted (decision 1): the entry runs the worker's code anyway. */
	refuse?: string[];
}
/** With one of these set, the docker CLI reads another config folder (and runs each `docker-*` file in its `cli-plugins` at `docker info`) or talks to another daemon. */
const DOCKER_ENV = ["DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"];
const listEntry = (cls: "R" | "T", cmd: string, flags = "", values = "", more: Partial<ListEntry> = {}): ListEntry => ({ id: `list:${cmd.replace(/ /g, "-")}`, class: cls, cmd, flags: flags.split(" ").filter(Boolean), values: values.split(" ").filter(Boolean), ...more });
const xEntry = (cmd: string, refuse = "", name = cmd.replace(/ /g, "-")): ListEntry => ({ id: `list:${name}`, class: "X", cmd, flags: [], values: [], refuse: refuse.split(" ").filter(Boolean) });
/** npm, pnpm and yarn: another folder, another config file, another script shell, options for node. `--config` also stands for pnpm's `--config.<key>=`. */
/** pytest: a plugin by name (`-p`), an ini override that can add one (`addopts`), a folder it deletes, an upload. */
const PYTEST_REFUSED = "-p -o --override-ini --basetemp --pastebin";
const PM_REFUSED = "-C --prefix --dir --cwd --userconfig --globalconfig --script-shell --node-options --use-yarnrc --config";

/**
 * The allow list, v1. Classes R and T first, then class X (phase 3c, `listedX`): the repo's scripts, test runners and the tools whose repo config can run code or write elsewhere. The programs `isReadOnly` allows keep their own rule (`readonly`, step 5, which no owner can turn off) and are not repeated here.
 * Only options with the same meaning and arity in GNU and BSD tools are named (or that one of the two refuses). Not listed, because the pin fails: `black` (a planted `pyproject.toml` `include`
 * makes it print a line of any file it then fails to parse) and `dart format` (an `include` in a planted `analysis_options.yaml` makes it print a line of the included file). Not listed, because
 * no pin run was seen on a CI machine: `column`, `sw_vers`, `shfmt`. No `xargs` form is listed (a name from input can be a link or a file the direct form refuses). `tests/gate-allow-list.test.ts` pins every entry.
 */
export const ALLOW_LIST: readonly ListEntry[] = [
	listEntry("R", "find", "-print -print0 -prune -o -not -a", "-name -iname -path -type -maxdepth -mindepth -mtime -size -newer", { operands: "name" }), // read by `findArgs`
	listEntry("R", "uniq", "-c -d -u -i --count --repeated --unique --ignore-case", "-f -s -w --skip-fields --skip-chars --check-chars", { operands: "read", max: 1 }), // a second operand is the file it writes
	listEntry("R", "cut", "-s -z --complement --only-delimited --zero-terminated", "-b -c -f -d --bytes --characters --fields --delimiter --output-delimiter", { operands: "read" }),
	listEntry("R", "tr", "-c -C -d -s --complement --delete --squeeze-repeats", "", { operands: "text", min: 1, max: 2 }),
	listEntry("R", "nl", "-p", "-b -h -f -i -l -n -s -v -w -d", { operands: "read" }),
	listEntry("R", "diff", "-u -c -q -s -w -b -B -i -a --brief --report-identical-files --ignore-all-space --ignore-space-change --ignore-blank-lines --ignore-case --text --strip-trailing-cr", "-U -C", { operands: "read", min: 2, max: 2 }),
	listEntry("R", "cmp", "-s -l -b --silent --quiet --print-bytes --verbose", "-n -i --bytes --ignore-initial", { operands: "read", min: 1, max: 2 }),
	listEntry("R", "stat", "-L --dereference", "-c --format --printf", { operands: "name", min: 1 }),
	listEntry("R", "file", "-b -i -I -L -h --brief --mime --mime-type --mime-encoding --dereference --no-dereference", "", { operands: "name", min: 1, env: ["MAGIC"] }),
	listEntry("R", "basename", "-a -z --multiple --zero", "-s --suffix", { operands: "text", min: 1 }),
	listEntry("R", "dirname", "-z --zero", "", { operands: "text", min: 1 }),
	listEntry("R", "realpath", "-e -m -L -P -q -s -z --canonicalize-existing --canonicalize-missing --logical --physical --quiet --strip --no-symlinks --zero", "--relative-to --relative-base", { operands: "name", min: 1 }),
	listEntry("R", "du", "-s -h -a -c -k -m -x --summarize --human-readable --all --total --one-file-system --apparent-size", "-d --max-depth", { operands: "name" }),
	listEntry("R", "df", "-h -H -k -m -P -i -l -a --human-readable --si --portability --inodes --local --all --total", "", { operands: "name" }),
	// Any operand but `+FORMAT` sets the clock; `-s`, `--set`, `-f`, `--file`, `-d` and `-r` (which GNU and BSD read differently) are not named.
	listEntry("R", "date", "-u -R -I -Idate -Ihours -Iminutes -Iseconds -Ins --utc --universal --rfc-email --iso-8601 --iso-8601=date --iso-8601=hours --iso-8601=minutes --iso-8601=seconds --iso-8601=ns --rfc-3339=date --rfc-3339=seconds --rfc-3339=ns", "", { operands: "text", max: 1, operand: /^\+/ }),
	listEntry("R", "uname", "-a -s -n -r -v -m -p -i -o --all --kernel-name --nodename --kernel-release --kernel-version --machine --processor --hardware-platform --operating-system", "", { max: 0 }),
	listEntry("R", "arch", "", "", { max: 0 }), // macOS `arch -x86_64 <program>` runs a program: no word at all
	listEntry("R", "whoami", "", "", { max: 0 }),
	listEntry("R", "docker ps", "-a -q -s -l --all --quiet --size --latest --no-trunc", "-n -f --last --filter --format", { max: 0, env: DOCKER_ENV }),
	listEntry("R", "docker images", "-a -q --all --quiet --digests --no-trunc", "-f --filter --format", { operands: "text", max: 1, env: DOCKER_ENV }),
	listEntry("R", "docker info", "", "-f --format", { max: 0, env: DOCKER_ENV }),
	listEntry("R", "docker version", "", "-f --format", { max: 0, env: DOCKER_ENV }),
	listEntry("R", "docker context ls", "-q --quiet", "--format", { max: 0, env: DOCKER_ENV }),
	listEntry("R", "docker volume ls", "-q --quiet", "-f --filter --format", { max: 0, env: DOCKER_ENV }),
	listEntry("R", "docker network ls", "-q --quiet --no-trunc", "-f --filter --format", { max: 0, env: DOCKER_ENV }),
	listEntry("T", "gofmt", "-l -d -w -s -e", "", { operands: "walk", exact: true, writes: "-w" }),
	...["npm", "pnpm", "yarn"].flatMap((pm) => [xEntry(`${pm} test`, PM_REFUSED), xEntry(`${pm} run`, PM_REFUSED)]),
	xEntry("yarn", PM_REFUSED), // `yarn <script>`: only a script of `package.json` that is no yarn command (`yarnScript`); after `yarn test` and `yarn run`, which match first
	xEntry("npx --no-install", "", "npx"), // only a tool of `NPX_TOOLS` that `node_modules/.bin` holds
	xEntry("make", "-f -C -E -I --file --makefile --directory --eval --include-dir"), // plain target words only, and unlisted while a block or ask row exists
	xEntry("pytest", PYTEST_REFUSED),
	xEntry("python -m pytest", PYTEST_REFUSED, "python-pytest"),
	xEntry("python3 -m pytest", PYTEST_REFUSED, "python3-pytest"),
	...["test", "vet", "build"].map((sub) => xEntry(`go ${sub}`, "-exec -toolexec -C -fix")),
	...["test", "check", "clippy", "build", "fmt"].map((sub) => xEntry(`cargo ${sub}`, "--config -Z -C --manifest-path")),
	xEntry("rustfmt"),
	xEntry("tsc"),
	...["flutter", "dart"].flatMap((p) => [xEntry(`${p} test`), xEntry(`${p} analyze`)]),
	xEntry("eslint", "--rulesdir --resolve-plugins-relative-to --inspect-config"),
	xEntry("prettier"),
	xEntry("mypy", "--install-types"),
	xEntry("ruff"),
];
/** The classes of `ALLOW_LIST` that apply with `list: 1` alone (the gate marker's `listClasses`, which adds `"X"` when `classXBlocker` gives none). */
export const LIST_CLASSES: readonly ("R" | "T")[] = ["R", "T"];

/** Every built-in row of the gate with a stable id (`^[A-Za-z0-9._:-]{1,64}$`). An owner may turn off only the rows with `locked: false` (ADR 0008 decision 4.4, ruling 2). */
export const GATE_ROWS: readonly GateRow[] = [
	{ id: "crew-state", kind: "crew-state", reason: "the panel token, settings, job and run files are off limits to every step", locked: true },
	{ id: "outbound:curl-send", kind: "outbound", reason: "curl or wget that sends data", locked: true },
	{ id: "outbound:web-request-send", kind: "outbound", reason: "PowerShell web request that sends data", locked: true },
	{ id: "outbound:publish", kind: "outbound", reason: "publishes a package", locked: true },
	{ id: "outbound:deploy-tool", kind: "outbound", reason: "a deploy tool", locked: true },
	{ id: "outbound:remote-host", kind: "outbound", reason: "reaches another machine", locked: true },
	{ id: "outbound:git", kind: "outbound", reason: "git push and the other commands that send commits", locked: true },
	{ id: "outbound:gh", kind: "outbound", reason: "gh commands that write to GitHub", locked: true },
	{ id: "outbound:crew-person", kind: "outbound", reason: "crew approve, merge, run and the other person-only commands", locked: true },
	...DANGER_ROWS.map(({ pattern: _pattern, ...row }): GateRow => row),
	{ id: "nested-repo", kind: "repo", reason: "git clone, git init, git worktree add and git submodule add make a repository inside the project that a step cannot remove again (crew#335)", locked: true },
	{ id: "worktree-delete", kind: "repo", reason: "a plain rm inside crew's job worktree runs when no path is .git, a credential file or Tier 2: git and the checkpoint restore it (crew#389)", locked: true },
	{ id: "outside", kind: "outside", reason: "a command that names a place outside the project (or builds one from a variable) is refused", locked: true },
	{ id: "credential", kind: "credential", reason: ".env files, ~/.git-credentials, a git config with a token and a recursive read that reaches a credential file are refused before any grant", locked: true },
	{ id: "environment", kind: "environment", reason: "printenv, /proc/self/environ and the other environment readers are refused before any grant", locked: true },
	{ id: "tier2:risk-map", kind: "tier2", reason: "risk-map.yml can never be changed by a step", locked: true },
	{ id: "tier2:pi", kind: "tier2", reason: ".pi/** (the gate's own rules) can never be changed by a step", locked: true },
	{ id: "tier2:product-pack", kind: "tier2", reason: "product-pack.yml (the CI allow list) can never be changed by a step", locked: true },
	{ id: "tier2:git", kind: "tier2", reason: "a hook or config in .git runs at the next host git command", locked: true },
	{ id: "bash-not-sandbox", kind: "sandbox", reason: "with CREW_SANDBOX, bash must be sandbox-bash and powershell is refused", locked: true },
	{ id: "env-not-scrubbed", kind: "environment", reason: "on a host step class X is listed only when the step's environment holds no secret by name and no git login, and Pi's settings hold no shellCommandPrefix and no shellPath other than bash (ADR 0008 decision 4.5)", locked: true },
	// The allow list (decision 4.4): off makes the part unlisted, so it goes to Jev.
	...ALLOW_LIST.map((e): GateRow => ({ id: e.id, kind: "list", reason: e.class === "R" ? `${e.cmd} with the options the gate knows only reads` : e.class === "T" ? `${e.cmd} formats files inside the project` : `${e.id === "list:yarn" ? "yarn <script>" : e.cmd} runs the repo's own code: only with run: 1`, locked: false })),
];

/** What the order function and the gate return for one call (ADR 0008, "Order of checks"). */
export interface GateVerdict {
	verdict: "allow" | "refuse" | "judge";
	/** The rule that decided (decision 7): `readonly`, `grant`, `allowed`, `danger:<row>`, `crew-state`, `outbound`, `outside`, `tier2`, `credential`, `environment`, `unchecked`, `jev`... A `judge` has `jev`, or `env-not-scrubbed` when a class X part was unlisted only because the host step's environment is not scrubbed. */
	rule: string;
	/** A refusal: what a gate with no one to ask returns. It ends with ` [rule <id>]`, so crew's `Refusals` can read the rule. */
	note?: string;
	/** A refusal a person may approve in a session with a UI: the title and the detail they are shown. Absent: never asked. */
	ask?: { title: string; detail: string };
	/** `allow` by rule `parts` (ADR 0008 phase 3): the rule of each part in order (`cd`, `readonly`, `row:<id>`, `list:<name>`), for the gate log. */
	parts?: string[];
	/** `judge` with CREW_COMMAND_RULES read: what the shadow fields ask for (ADR 0008, phase 2b). `exposes`: ask Jev's second question and log it. `runsCode`: a part would be refused as `runs-code`. Neither changes a verdict. */
	shadow?: { exposes: boolean; runsCode: boolean };
}

export const ruleNote = (text: string, rule: string) => `${text} [rule ${rule}]`;

/** A refusal that asks a person where there is a UI, and refuses with `note` where there is none. */
export const askVerdict = (title: string, detail: string, rule: string): GateVerdict => ({
	verdict: "refuse",
	rule,
	note: ruleNote(`${title} (blocked: no UI to confirm): ${detail}`, rule),
	ask: { title, detail },
});

export const crewStateNote = (role: string, tool: string, state: string) =>
	ruleNote(`crew ${role} may not read or change crew's own state (the panel token, settings, job and run files): ${tool}: ${state}`, "crew-state");

/** Tier 2 globs crew adds, and the built-in entries it removes (ADR 0004): for crew roles only. A bad CREW_TIER2_EXCLUDE parses to [] (no excludes); only CREW_TIER2_OFF `1` is off (ADR 0009). */
export const crewTier2Extra = (role: string | undefined, env: Readonly<Record<string, string | undefined>>): Tier2Extra =>
	role ? { add: parseTier2Globs(env.CREW_TIER2_GLOBS), exclude: parseTier2Globs(env.CREW_TIER2_EXCLUDE), off: env.CREW_TIER2_OFF === "1" } : [];

export interface CommandGateInput {
	tool: "bash" | "powershell";
	/** The tool call's whole input (`command` and whatever else it holds): checked for crew's state. */
	input: Record<string, unknown>;
	cwd: string;
	/** CREW_ROLE. Absent: a person's session, where the crew-only steps (1, 2, 7) and scans do not run. */
	role?: string;
	/**
	 * The crew variables the order reads, passed in: CREW_HOME, CREW_GATE_LOG, CREW_GRANTED_COMMANDS, CREW_ALLOWED_COMMANDS, CREW_TIER2_GLOBS, CREW_TIER2_EXCLUDE.
	 * Not all of the order's inputs: the scanners it calls still read the process's `process.env` (CDPATH, GLOBIGNORE, BASH_ENV, BASHOPTS, SHELLOPTS,
	 * GIT_CONFIG_GLOBAL, RIPGREP_CONFIG_PATH, XDG_CONFIG_HOME, HOME) and `homedir()`. A caller with another bash environment (ADR 0008 decision 4.5) must pass those too in 2b.
	 */
	env: Readonly<Record<string, string | undefined>>;
	platform?: NodeJS.Platform;
	/** One resolver per tool call; made here when the caller has none. */
	fsr?: RealPaths;
	/** Whether the shell settings leave `*` matching no dotfile for this command (Pi's shell files are the caller's to read, #75). Absent: dotfiles match. */
	skipsDotfiles?: (command: string) => boolean;
	/** With CREW_SANDBOX set: the caller checked that the active `bash` tool is sandbox-bash (decision 6 item 3). Absent or false: class X is unlisted on a sandboxed step. */
	sandboxBash?: boolean;
	/** The caller read Pi's shell settings (`piShells`) and found a `shellCommandPrefix`, a `shellPath` that is not bash, or settings it cannot read: class X is unlisted (rule `env-not-scrubbed`: the prefix runs before every command and can add names the environment check never sees). Absent: no change. */
	piShellChanged?: boolean;
}

/**
 * The gate's decision for a bash or powershell command: the checks in the order of ADR 0008 (steps 1 to 9, 10, 11) and the rule that
 * decided. `judge` means every rule passed and Jev rates it (step 11); the caller asks. Phase 2b reads CREW_COMMAND_RULES (crew roles): `off` in step 3,
 * block rows in step 4, outside rows in step 6, exact allow rows in step 7, ask rows in step 8, and the shadow `exposes` and `runsCode` fields at 10a
 * (reported in `shadow`, never acted on). Step 9 judges a compound command part by part, only with `list: 1` (phase 3a). With no value the order is today's.
 * A refusal with `ask` is one a person may approve in a session with a UI; the rest are never asked. An error thrown by a scanner outside the
 * first `try` is not caught, as before.
 */
export function commandVerdict(i: CommandGateInput): GateVerdict {
	const { tool, input, cwd, role, env } = i;
	const platform = i.platform ?? process.platform;
	const command = String(input.command ?? "");
	const fsr = i.fsr ?? new RealPaths(role ? FS_BUDGET : Infinity);
	// 1. crew's own state (any tool; here for the shell tools)
	const state = role ? crewStateHit(cwd, tool, input, env.CREW_HOME, fsr, env.CREW_GATE_LOG) : undefined;
	if (role && state) return { verdict: "refuse", rule: "crew-state", note: crewStateNote(role, tool, state) };
	const extraTier2 = crewTier2Extra(role, env);
	// 2. outbound and crew's person-only commands
	if (role && isOutbound(command)) return { verdict: "refuse", rule: "outbound", note: ruleNote(`crew ${role} may not send work outside (the crew pushes after a human approves): ${command}`, "outbound") };
	// 2b. crew roles: a command that makes a git repository inside the project (crew#335, ADR 0010), refused at the start, not stuck at the end
	const repo = role ? nestedRepoCommand(command) : undefined;
	if (repo) return askVerdict(`Nested repository (${repo} makes a git repository a step cannot remove again)`, command, "nested-repo");
	// 3. dangerous patterns; for crew roles not a plain rm inside the job's worktree that git and the checkpoint restore (crew#389, ADR 0010)
	const rulesRead = role ? crewCommandRules(env) : undefined;
	const rules = rulesRead?.status === "ok" ? rulesRead.rules : undefined;
	// Not while the owner's rules are unreadable (only a read-only command runs then), and not over an owner's ask row (review I1).
	const askRows = rules?.rows.filter((r) => r.do === "ask") ?? [];
	const deletes = !!role && rulesRead?.status !== "unreadable" && isDangerous(command) && worktreeDelete(cwd, command, env.CREW_HOME, extraTier2, fsr, tool === "bash") && !rowHit(command, cwd, askRows);
	const danger = isDangerous(command) && !deletes ? dangerRule(command, rules?.off) : undefined;
	if (danger) return askVerdict("Dangerous command", command, danger);
	// 4. owner block rows: refused before the read-only allow, a grant or Jev
	const blocked = rules && rowHit(command, cwd, rules.rows.filter((r) => r.do === "block"));
	if (blocked) return { verdict: "refuse", rule: `row:${blocked.id}`, note: ruleNote(settingText(blocked), `row:${blocked.id}`) };
	if (deletes) return { verdict: "allow", rule: "worktree-delete" };
	let outsideRow: GateVerdict | undefined;
	let readOnly: boolean;
	let tier2: string[];
	let kind: string;
	try {
		const bash = tool === "bash";
		fsr.skipDotfiles = bash && (i.skipsDotfiles?.(command) ?? false);
		// A script a command runs (`bash -c`, `zsh -c`) is scanned as its own command, under the same dotfile rule: the whole command's, so its `-O dotglob` or `-o globdots` counts (#75 review C3).
		const scripts: string[] = [];
		withNested(shellSegments(command, false), 0, scripts);
		const scan = <T>(run: (text: string) => T[]): T[] => scripts.flatMap(run);
		const details = new Map<string, string[]>();
		let outside = role ? [...outsidePathsInCommand(cwd, command, fsr, bash, details), ...scan((t) => outsidePathsInCommand(cwd, t, fsr, bash, details))] : [];
		// 6 (outside rows, ADR 0008 4.3): only a plainly read-only command, whose outside paths all lie under rows.
		if (rules?.outside.length && outside.length && isReadOnly(command, cwd, bash, platform, fsr, !!role)) {
			const decided = outsideRowsSafe(outside, details, rules.outside, env, fsr);
			outside = decided.left;
			outsideRow = decided.verdict;
		}
		// 5. a plainly read-only command
		readOnly = !outside.length && !outsideRow && isReadOnly(command, cwd, bash, platform, fsr, !!role);
		// A reader's plain word that is a link (`cat k`, k -> ~/.secret) names no path the scanners see.
		const linked = readOnly ? [] : shellSegments(command).flatMap((w) => [w, ...readerSuffixes(w)]).flatMap((w) => (readsFileOperands(w, platform) ? readerLinkHits(cwd, w, fsr) : []));
		// 6. Tier 2 paths, outside paths; a credential file in the home folder (`~/.git-credentials`) in every session (#53).
		const own = readOnly ? [] : [...tier2PathsInCommand(cwd, command, extraTier2, !!role, fsr, bash), ...scan((t) => tier2PathsInCommand(cwd, t, extraTier2, !!role, fsr, bash)), ...tier2PathsAfterCds(cwd, withNested(shellSegments(command, false), 0, []) ?? shellSegments(command), extraTier2, !!role, fsr, bash)];
		const credentials = readOnly ? [] : [...linked, ...homeCredentialPaths(command, cwd)];
		tier2 = [...new Set([...outside, ...own, ...credentials])];
		kind = outside.length ? "outside" : own.length ? "tier2" : "credential";
	} catch (e) {
		return askVerdict(`Command could not be checked (${e instanceof Error ? e.message : String(e)})`, command, "unchecked");
	}
	if (outsideRow) return outsideRow;
	if (readOnly) return { verdict: "allow", rule: "readonly" };
	// The owner's rules could not be read: nothing but a plainly read-only command runs, and no person is asked (a bug or tampering, ADR 0008 decision 4).
	if (rulesRead?.status === "unreadable") return { verdict: "refuse", rule: "rules-unreadable", note: ruleNote(`crew's command rules could not be read: ${rulesRead.why}`, "rules-unreadable") };
	if (tier2.length) return askVerdict(`Command touches Tier 2 or unchecked path(s): ${tier2.join(", ")}`, command, kind);
	// 6. before any grant: a word that leads to an environment file through a symlink (`cat x`, x -> /proc/self/environ); a recursive read that starts at `/`, `/proc` or below it.
	const segments = shellSegments(command);
	// For the recursive readers a redirection's target is never a search start (`grep -r KEY > out` searches `.`); an input file stays a read (#55 follow-up). The link checks keep every target: `echo x > dangle` writes through a dangling link (review I4).
	// A script a command runs (`bash -c`, `eval`, `env -S`) is read as the commands it holds; one that cannot be read is unchecked (#72).
	const texts: string[] = [];
	const nested = withProcessSubstitutions(command, withNested(shellSegments(command, false), 0, texts), texts);
	const searches = nested ?? [];
	const link = environFileLink(cwd, segments.flatMap((w) => w.slice(1)), fsr);
	const recursive = searches.some((w) => !["follows", undefined].includes(recursiveEnvironReader(cwd, w, fsr)));
	// What is on disk now (a granted `cat notes` after the worker made notes -> /proc/self/environ), and a command that only prints the environment. A dangling link counts here only as a reader's file operand.
	const readerLink = environFileLink(cwd, segments.filter((w) => readsFileOperands(w, platform)).flatMap((w) => w.slice(1)), fsr);
	// Crew roles: a recursive read that reaches a credential file in the project (`grep -r KEY .` with a .env), #48.
	const credentialRead = !!role && searches.some((_, n) => credentialReadIn(cwd, searches, n, fsr) !== undefined);
	// In every session: a remote URL listing, or a read of a git config file, when a URL there holds a token (#53).
	const remote = printsRemoteUrl(cwd, command) || searches.some((_, n) => gitConfigReadsIn(cwd, searches, n, fsr) !== undefined || xargsFeedCredential(cwd, searches, n, fsr) !== undefined) || (tool === "powershell" && powershellListingReads(cwd, command, fsr) !== undefined) || searches.some(relabelsObjects) || searches.some(hasUnknownWrapperOption) || searches.some((w, n) => feedsContentReader(w, searches, n)) || (!!role && replaceRefsMoved(command, searches));
	// The first check that fires, in the order the gate has always run them, names the rule.
	const before =
		link === "environ" || readerLink !== undefined ? "environment"
		: !nested ? "unchecked"
		: recursive ? "environment"
		: credentialRead ? "credential"
		: printsEnvironment(command) ? "environment"
		: remote ? "credential"
		: tool === "powershell" && powershellOpaque(command) ? "unchecked"
		: undefined;
	if (before) return askVerdict("Unchecked command", command, before);
	// 7. exact grants: a person's grant, the product's own commands. Not for `make` while a block or ask row exists: a Makefile is code the rows cannot read, so it goes to Jev (#101).
	const granted = role && !(rules?.rows.some((r) => r.do !== "allow") && runsMake(command));
	if (granted && parseAllowedCommands(env.CREW_GRANTED_COMMANDS).includes(command.trim())) return { verdict: "allow", rule: "grant" };
	if (granted && isAllowedCommand(command, parseAllowedCommands(env.CREW_ALLOWED_COMMANDS))) return { verdict: "allow", rule: "allowed" };
	// 7. the owner's exact allow rows (never over a refusal of steps 1 to 4 or 6, which ran above)
	const owned = rules && ownerAllowHit(command, rules);
	if (owned) return { verdict: "allow", rule: `row:${owned.id}` };
	// 8. owner ask rows: a person decides
	const asked = rules && rowHit(command, cwd, rules.rows.filter((r) => r.do === "ask"));
	if (asked) return { verdict: "refuse", rule: `row:${asked.id}`, note: ruleNote(settingText(asked), `row:${asked.id}`), ask: { title: `Your setting asks first: ${asked.id}${asked.note ? ` (${asked.note})` : ""}`, detail: command } };
	// 9. the parts of a command: read-only, a `cd` into the project, an owner's row or an allow-list entry (class X only with `run: 1` and its own checks). Not over an environment reader, which step 10 refuses.
	const x: ClassX = { off: rules ? classXBlocker(rules, env, i.sandboxBash, i.piShellChanged) : "run" };
	if (rules?.list === 1 && tool === "bash" && !readsEnvironment(command) && link === undefined && !perPartBlocker(env, cwd, fsr)) {
		const parts = allowedParts(command, cwd, rules, fsr, platform, extraTier2, env, x);
		if (parts) return { verdict: "allow", rule: "parts", parts };
	}
	// 10. What cannot be checked (a link that cannot be resolved, over a budget) is asked about too; a reader that follows links goes to Jev.
	if (readsEnvironment(command) || link !== undefined) return askVerdict("Unchecked command", command, "environment");
	// 10a. an unlisted code runner on a host step with no `run`: shadow only in this phase, logged and never acted on (`exposes` the same, asked by the caller)
	if (!rules) return { verdict: "judge", rule: "jev" };
	const shadowed = (v: 0 | 1 | "shadow" | undefined) => v === "shadow" || v === 1;
	return { verdict: "judge", rule: x.unscrubbed ? "env-not-scrubbed" : "jev", shadow: { exposes: shadowed(rules.exposes), runsCode: shadowed(rules.runsCode) && !env.CREW_SANDBOX && !rules.run && runsCode(command) } };
}


// ---- ADR 0008 phase 2b: CREW_COMMAND_RULES v1 (block, ask and exact allow rows, off, outside rows; exposes and runsCode in shadow only) ----

export interface CommandRow {
	id: string;
	do: "block" | "ask" | "allow";
	cmd: string;
	note?: string;
	/** `cmd` as words (quotes dropped, a trailing `*` removed) and whether it ended in `*`. */
	words: string[];
	prefix: boolean;
}
export interface OutsideRow {
	id: string;
	path: string;
	do: "allow" | "ask" | "block";
	note?: string;
}
export interface CommandRules {
	/** Which of `rows`, `off` and `outside` crew sent (the gate marker reports `null` for the rest). */
	sent: { rows: boolean; off: boolean; outside: boolean };
	list?: 0 | 1;
	run?: 0 | 1;
	exposes?: 0 | 1 | "shadow";
	runsCode?: 0 | 1 | "shadow";
	rows: CommandRow[];
	/** The `off` ids the gate accepted: known rows of `GATE_ROWS` that are not locked. */
	off: string[];
	outside: OutsideRow[];
}
/** `unreadable`: the whole value fails closed (`why` names the first problem, never a value). `offIgnored`: unknown or locked `off` ids, reported in the gate marker. */
export type CommandRulesParse = { status: "absent" } | { status: "ok"; rules: CommandRules; offIgnored: string[] } | { status: "unreadable"; why: string };

export const COMMAND_RULES_MAX_BYTES = 16 * 1024;
const RULE_FIELDS = ["v", "list", "run", "exposes", "runsCode", "rows", "off", "outside"];
const RULE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const CMD_OPERATORS = /[;&|<>$`(){}\\\r\n]/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A path for comparison: a Windows drive or UNC path (`\\srv\sh`) in one case with `/`, any other as it is. */
const flatPath = (p: string) => (/^[A-Za-z]:|^\\\\[^\\]/.test(p) ? p.replace(/\\/g, "/").toLowerCase() : p);
/** The root of a flattened Windows path: a drive, or a UNC share (`//srv/sh`). */
const WIN_ROOT = /^(?:[a-z]:|\/\/[^/]+\/[^/]+)/;
const underPath = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const ancestorsOf = (p: string): string[] => {
	const out = [p];
	for (let i = p.lastIndexOf("/"); i >= 0; i = i === 0 ? -1 : p.lastIndexOf("/", i - 1)) out.push(p.slice(0, i + 1), p.slice(0, i));
	return out;
};

/** Folders no outside `allow` row may reach (ADR 0008 4.3): home, crew's home folders, Pi's agent folder (each also as links resolve now), and `/proc`, `/sys`, `/dev`. */
function protectedFolders(env: Readonly<Record<string, string | undefined>>): string[] {
	const home = homedir();
	const agent = env.PI_CODING_AGENT_DIR?.replace(/^~(?=[/\\]|$)/, home) || join(home, ".pi", "agent");
	const dirs = [home, ...crewHomes(env.CREW_HOME), agent, "/proc", "/sys", "/dev"];
	return [...new Set(dirs.flatMap((d) => [d, canonicalPath(d)]))].map(flatPath);
}

/** Whether the match set of a row (`s` flattened and without its `*`; `star`: every path that starts with `s`) contains a protected folder or one above it, or lies under one. */
const rowReachesProtected = (s: string, star: boolean, protectedFlat: string[]) =>
	protectedFlat.some((z) => (star ? ancestorsOf(z).some((a) => a.startsWith(s)) || s.startsWith(`${z}/`) : underPath(z, s) || underPath(s, z)));

/** Whether any object in valid JSON `text` repeats a key (`JSON.parse` would keep the last one: `"do":"block","do":"allow"`). Keys are compared as parsed (`\u0061` is `a`). */
function hasDuplicateKey(text: string): boolean {
	const stack: ({ keys: Set<string>; key: boolean } | null)[] = [];
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			const top = stack.at(-1);
			if (top?.key) {
				const name = JSON.parse(text.slice(i, j + 1)) as string;
				if (top.keys.has(name)) return true;
				top.keys.add(name);
				top.key = false;
			}
			i = j;
		} else if (c === "{") stack.push({ keys: new Set(), key: true });
		else if (c === "[") stack.push(null);
		else if (c === "}" || c === "]") stack.pop();
		else if (c === ",") {
			const top = stack.at(-1);
			if (top) top.key = true;
		}
	}
	return false;
}

/**
 * CREW_COMMAND_RULES v1 (ADR 0008 decision 4), one pure parser the gate and crew share. Any problem makes the whole value unreadable (no half-read value can loosen);
 * only an `off` id that is unknown or locked is ignored. `absent`: no value, or an empty one. `env` is read for CREW_HOME and PI_CODING_AGENT_DIR (an outside `allow`
 * row that covers home, crew's home, Pi's agent folder or a folder above them makes the value unreadable).
 */
export function parseCommandRules(text: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): CommandRulesParse {
	if (text === undefined || text === "") return { status: "absent" };
	const bad = (why: string): CommandRulesParse => ({ status: "unreadable", why });
	if (Buffer.byteLength(text) > COMMAND_RULES_MAX_BYTES) return bad("the value is over 16 KiB");
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		return bad("it is not valid JSON");
	}
	if (!isRecord(v)) return bad("it is not a JSON object");
	if (hasDuplicateKey(text)) return bad("a JSON object repeats a key");
	const unknown = Object.keys(v).find((k) => !RULE_FIELDS.includes(k));
	if (unknown !== undefined) return bad(`unknown field ${JSON.stringify(unknown.slice(0, 40))}`);
	if (v.v !== 1) return bad("v is not 1");
	const rules: CommandRules = { sent: { rows: Object.hasOwn(v, "rows"), off: Object.hasOwn(v, "off"), outside: Object.hasOwn(v, "outside") }, rows: [], off: [], outside: [] };
	for (const [k, allowed] of [["list", [0, 1]], ["run", [0, 1]], ["exposes", [0, 1, "shadow"]], ["runsCode", [0, 1, "shadow"]]] as const) {
		if (!Object.hasOwn(v, k)) continue;
		if (!(allowed as readonly unknown[]).includes(v[k])) return bad(`${k} is not one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
		(rules as unknown as Record<string, unknown>)[k] = v[k];
	}
	const ids = new Set<string>();
	const claim = (what: string, id: unknown) => (typeof id !== "string" || !RULE_ID.test(id) ? `${what} has no valid id` : ids.has(id) ? `${what} repeats id ${id}` : void ids.add(id));
	const noteProblem = (what: string, o: Record<string, unknown>) => (o.note !== undefined && (typeof o.note !== "string" || o.note.length > 200 || !PRINTABLE_ASCII.test(o.note)) ? `${what}: note is over 200 characters or not printable ASCII` : undefined);
	const list = (k: string, max: number): unknown[] | string => (!Object.hasOwn(v, k) ? [] : Array.isArray(v[k]) && v[k].length <= max ? v[k] : `${k} is not a list of at most ${max}`);

	const rows = list("rows", 60);
	if (typeof rows === "string") return bad(rows);
	for (const [n, r] of rows.entries()) {
		const what = `rows[${n}]`;
		if (!isRecord(r) || Object.keys(r).some((k) => !["id", "do", "cmd", "note"].includes(k))) return bad(`${what} is not an object of id, do, cmd, note`);
		const problem = claim(what, r.id) ?? noteProblem(what, r);
		if (problem) return bad(problem);
		if (r.do !== "block" && r.do !== "ask" && r.do !== "allow") return bad(`${what}: do is not block, ask or allow`);
		const cmd = r.cmd;
		if (typeof cmd !== "string" || cmd.length > 160 || !PRINTABLE_ASCII.test(cmd) || CMD_OPERATORS.test(cmd)) return bad(`${what}: cmd is over 160 characters, not printable ASCII, or holds a shell operator or a \\`);
		const prefix = cmd.endsWith("*");
		const words = shellWords(prefix ? cmd.slice(0, -1) : cmd);
		if (!words.length || words.includes("") || cmd.slice(0, -1).includes("*")) return bad(`${what}: cmd is empty, holds an empty word, or holds a * that is not its last character`);
		if (r.do === "allow" && prefix) return bad(`${what}: an allow row is an exact command, it takes no trailing *`);
		rules.rows.push({ id: r.id as string, do: r.do, cmd, ...(r.note !== undefined ? { note: r.note as string } : {}), words, prefix });
	}

	const off = list("off", 100);
	if (typeof off === "string") return bad(off);
	if (!off.every((o) => typeof o === "string")) return bad("off holds a value that is not a string");
	const known = new Set(GATE_ROWS.filter((r) => !r.locked).map((r) => r.id));
	// Duplicates are kept in both, so `off` plus `offIgnored` is the count crew sent (#101).
	rules.off = (off as string[]).filter((o) => known.has(o));
	const offIgnored = (off as string[]).filter((o) => !known.has(o));

	const outside = list("outside", 20);
	if (typeof outside === "string") return bad(outside);
	const prot = protectedFolders(env);
	for (const [n, r] of outside.entries()) {
		const what = `outside[${n}]`;
		if (!isRecord(r) || Object.keys(r).some((k) => !["id", "path", "do", "note"].includes(k))) return bad(`${what} is not an object of id, path, do`);
		const problem = claim(what, r.id) ?? noteProblem(what, r);
		if (problem) return bad(problem);
		if (r.do !== "allow" && r.do !== "ask" && r.do !== "block") return bad(`${what}: do is not allow, ask or block`);
		const path = r.path;
		if (typeof path !== "string" || !/^(\/|[A-Za-z]:[\\/])/.test(path) || /[\x00-\x1f]/.test(path) || path.slice(0, -1).includes("*")) return bad(`${what}: path is not absolute, or holds a * that is not its last character, or a control character`);
		const star = path.endsWith("*");
		const stem = star ? path.slice(0, -1) : path;
		const s = flatPath(/^[A-Za-z]:/.test(stem) ? win32.normalize(stem) : posix.normalize(stem));
		if (r.do === "allow" && rowReachesProtected(s, star, prot)) return bad(`${what}: an allow path may not reach the home folder, crew's home, Pi's agent folder, a folder above them, /proc, /sys or /dev`);
		rules.outside.push({ id: r.id as string, path, do: r.do, ...(r.note !== undefined ? { note: r.note as string } : {}) });
	}
	return { status: "ok", rules, offIgnored };
}

/** The value parsed once for as long as the same value and folders are read (a session sends one). */
let rulesCache: { key: string; parsed: CommandRulesParse } | undefined;
export function crewCommandRules(env: Readonly<Record<string, string | undefined>>): CommandRulesParse {
	const key = [env.CREW_COMMAND_RULES, env.CREW_HOME, env.PI_CODING_AGENT_DIR, homedir()].join("\0");
	if (rulesCache?.key !== key) rulesCache = { key, parsed: parseCommandRules(env.CREW_COMMAND_RULES, env) };
	return rulesCache.parsed;
}

const settingText = (row: { id: string; note?: string }) => `blocked by your setting: ${row.id}${row.note ? ` (${row.note})` : ""}`;

/** A row's program as the rows match it: `commandName` with a version suffix dropped (`python3.12` is `python`). */
const programKey = (word: string) => {
	const name = commandName(word);
	return name.replace(/[-_.]?\d+(\.\d+)*$/, "") || name;
};

/** Whether `row` matches one command's words: its program after the wrappers (or at any position when `anywhere`), then its other words in order with anything between and after. */
function rowMatches(row: CommandRow, words: string[], anywhere: boolean): boolean {
	const [program, ...rest] = row.words;
	const { index, unknown } = walkWrappers(words);
	// `index` is past the end when every word was a wrapper or an assignment (`X=1`, `timeout 10`, `env`): no command word, no match.
	const last = Math.min(anywhere || unknown ? words.length - 1 : index, words.length - 1);
	for (let i = 0; i <= last; i++) {
		if (programKey(words[i]) !== programKey(program)) continue;
		let at = i;
		if (rest.every((w) => (at = words.indexOf(w, at + 1)) >= 0)) return true;
	}
	return false;
}

/** The words of a command where every shell character separates: the whole text read loosely, for what cannot be split. */
const looseWords = (text: string) => text.split(/[\s;&|<>()`$'"{}\\]+/).filter(Boolean);

/** Package-runner launchers (review I3): the subcommands that run a program by name (`npm exec x`), and the launcher options that take no value. */
const LAUNCH_SUBS: Record<string, string[]> = { npm: ["exec", "x"], pnpm: ["exec", "dlx"], yarn: ["dlx", "exec"], bun: ["x"] };
const LAUNCH_NO_VALUE = new Set(["-y", "--yes", "--no", "--no-yes", "--no-install", "--prefer-offline", "--prefer-online", "-q", "--quiet", "--silent", "--ignore-scripts"]);

/**
 * The program a package-runner launcher runs (`npx`, `bunx`, `npm exec`, `npm x`, `pnpm exec|dlx`, `yarn dlx|exec`, `bun x`), for row matching only (`walkWrappers` is shared with `isReadOnly` and stays as it is).
 * `lists`: the inner command and the words of a `-c`/`--call` string; `anywhere`: after a launcher option this does not know the rest is matched from every word position.
 */
function launched(words: string[]): { lists: string[][]; anywhere: string[][] } {
	const { index } = walkWrappers(words);
	const name = programKey(words[index] ?? "");
	const args = words.slice(index + 1);
	const direct = name === "npx" || name === "bunx";
	const sub = direct ? -1 : args.findIndex((a) => (LAUNCH_SUBS[name] ?? []).includes(a));
	if (!direct && sub < 0) return { lists: [], anywhere: [] };
	const rest = args.slice(sub + 1);
	const lists: string[][] = [];
	const anywhere: string[][] = [];
	let i = 0;
	for (; i < rest.length; i++) {
		const w = rest[i];
		if (w === "--") {
			i++;
			break;
		}
		if (!w.startsWith("-")) break;
		const eq = w.indexOf("=");
		const flag = eq < 0 ? w : w.slice(0, eq);
		if (LAUNCH_NO_VALUE.has(flag)) continue;
		if (/^(-p|--package)$/.test(flag)) i += eq < 0 ? 1 : 0;
		else if (/^(-c|--call|--command)$/.test(flag)) {
			const text = eq < 0 ? rest[++i] : w.slice(eq + 1);
			if (text) lists.push(...commandWordLists(text).lists, looseWords(text));
		} else {
			anywhere.push(rest.slice(i));
			return { lists, anywhere };
		}
	}
	if (i < rest.length) lists.push(rest.slice(i));
	return { lists, anywhere };
}

/** Launchers whose options and positional values differ per tool (`chrt -f 10 cmd`, `taskset 0x3 cmd`, `strace -o f cmd`): the rows read what they run without walking them (#101). */
const ROW_LAUNCHERS = new Set(["chrt", "taskset", "setsid", "unbuffer", "caffeinate", "strace", "ltrace", "doas"]);

/** The command's parts as word lists (`readOnlyParts` for the split; nested scripts, reader suffixes and launched programs). `loose`: some of it could not be read, so matching ignores position and reads the raw text too. */
function commandWordLists(command: string): { lists: string[][]; loose: boolean; anywhere: string[][] } {
	const texts: string[] = [];
	const parts = readOnlyParts(command);
	const nested = withNested(shellSegments(command, false), 0, texts);
	const loose = !parts || !nested;
	const lists = [...(parts?.map(shellWords) ?? []), ...(nested ?? shellSegments(command, false)), ...(loose ? [command, ...texts].map(looseWords) : [])];
	const anywhere: string[][] = [];
	// After a launcher a row matches at any word, and each of the first 16 suffixes is read as a command of its own (its package script, its `bash f.sh`), as `readerSuffixes` does for the credential checks.
	for (const words of [...lists]) {
		const { index } = walkWrappers(words);
		if (!ROW_LAUNCHERS.has(commandName(words[index] ?? ""))) continue;
		anywhere.push(words.slice(index + 1));
		for (let k = index + 1; k < Math.min(words.length, index + 17); k++) lists.push(words.slice(k));
	}
	for (let frontier = lists, depth = 0; frontier.length && depth < 3; depth++) {
		const more = frontier.map(launched);
		frontier = more.flatMap((m) => m.lists);
		lists.push(...frontier);
		anywhere.push(...more.flatMap((m) => m.anywhere));
		// Launchers nested past the last level cannot be read: what is left matches at any position.
		if (depth === 2) anywhere.push(...frontier);
	}
	// A package manager or launcher also runs a binary from `node_modules/.bin` (`yarn prisma ...`, `pnpm run x ...`, `corepack pnpm ...`): its words match at any position.
	for (const words of lists) {
		const { index } = walkWrappers(words);
		if (PACKAGE_PROGRAMS.has(programKey(words[index] ?? ""))) anywhere.push(words.slice(index + 1));
	}
	return { lists, loose, anywhere };
}

const SCRIPT_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_PROGRAMS = new Set(["npm", "npx", "pnpm", "pnpx", "yarn", "bun", "bunx", "corepack"]);
const SHELL_RUNNERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "source", "."]);
/** Per package manager: the options that take a value, which of those name a folder or a workspace, and the ones that select more than one (or that cannot be resolved). */
const PM_FLAGS: Record<string, { valued: string[]; dir: string[]; workspace: string[]; unresolved: string[] }> = {
	npm: { valued: ["-w", "--workspace", "--prefix", "-C", "--cache", "--registry", "--userconfig", "--loglevel"], dir: ["--prefix", "-C"], workspace: ["-w", "--workspace"], unresolved: ["-ws", "--ws", "--workspaces"] },
	pnpm: { valued: ["-C", "--dir", "--filter", "-F", "--filter-prod", "--reporter", "--workspace-concurrency"], dir: ["-C", "--dir"], workspace: [], unresolved: ["--filter", "-F", "--filter-prod", "-r", "--recursive"] },
	yarn: { valued: ["--cwd", "--cache-folder", "--registry"], dir: ["--cwd"], workspace: [], unresolved: [] },
	bun: { valued: ["--cwd", "--filter", "-F"], dir: ["--cwd"], workspace: [], unresolved: ["--filter", "-F"] },
};

/** The text a command runs from a file: `package.json` scripts (with pre and post; the folder a workspace, `--prefix`, `-C` or `--cwd` option selects) and a shell file (`bash f.sh`). `unresolved`: a selected folder cannot be resolved inside the project. */
function scriptTexts(lists: string[][], cwd: string): { texts: string[]; unresolved: boolean } {
	const read = (file: string, limit: number) => {
		try {
			return statSync(file).isFile() && statSync(file).size <= limit ? readFileSync(file, "utf8") : undefined;
		} catch {
			return undefined;
		}
	};
	const json = (file: string): Record<string, unknown> | undefined => {
		try {
			return JSON.parse(read(file, 1 << 20) ?? "") as Record<string, unknown>;
		} catch {
			return undefined;
		}
	};
	const inProject = (dir: string) => {
		try {
			const rel = relative(realpathSync(cwd), realpathSync(dir));
			return rel === "" || !(rel.startsWith("..") || isAbsolute(rel));
		} catch {
			return false;
		}
	};
	/** A workspace by path, or by `name` in the folders the base `workspaces` patterns (`dir/*` or `dir`) name. */
	const workspace = (base: string, ws: string): string | undefined => {
		if (json(join(base, ws, "package.json"))) return resolve(base, ws);
		const raw = json(join(base, "package.json"))?.workspaces;
		const patterns = (Array.isArray(raw) ? raw : Array.isArray((raw as { packages?: unknown })?.packages) ? (raw as { packages: unknown[] }).packages : []).filter((x): x is string => typeof x === "string");
		for (const pattern of patterns) {
			const dirs = pattern.endsWith("/*") ? (readdirSync(resolve(base, pattern.slice(0, -2)), { withFileTypes: true }).slice(0, 200).filter((d) => d.isDirectory()).map((d) => join(base, pattern.slice(0, -2), d.name))) : [resolve(base, pattern)];
			for (const dir of dirs) if (json(join(dir, "package.json"))?.name === ws) return dir;
		}
		return undefined;
	};
	const at = (words: string[]) => {
		const { index } = walkWrappers(words);
		return { name: programKey(words[index] ?? ""), word: words[index] ?? "", args: words.slice(index + 1) };
	};
	const bases = [cwd, ...lists.flatMap((w) => (at(w).name === "cd" ? at(w).args.filter((a) => !a.startsWith("-")).slice(0, 1).map((a) => resolve(cwd, a)) : []))];
	const out: string[] = [];
	let unresolved = false;
	for (const words of lists) {
		const { name, word, args } = at(words);
		if (SCRIPT_PACKAGE_MANAGERS.has(name) || (name === "node" && args.some((a) => a === "--run" || a.startsWith("--run=")))) {
			const cfg = PM_FLAGS[name] ?? { valued: [], dir: [], workspace: [], unresolved: [] };
			let operands: string[] = [];
			const dirs: string[] = [];
			const workspaces: string[] = [];
			let script: string | undefined;
			// npm reads its options from `npm_config_*` variables too (`npm_config_workspace=a npm run x`): cannot be resolved.
			if (words.slice(0, words.indexOf(word)).some((w) => /^npm_config_[^=]*=/i.test(w))) unresolved = true;
			for (let i = 0; i < args.length; i++) {
				const a = args[i];
				if (a === "--") break;
				const eq = a.indexOf("=");
				const flag = a.startsWith("-") && eq > 0 ? a.slice(0, eq) : a;
				if (name === "node" && (flag === "--run")) script = eq > 0 ? a.slice(eq + 1) : args[++i];
				else if (!a.startsWith("-")) operands.push(a);
				else {
					if (cfg.unresolved.includes(flag)) unresolved = true;
					if (cfg.valued.includes(flag)) {
						const v = eq > 0 ? a.slice(eq + 1) : args[++i];
						if (v === undefined) unresolved = true;
						else if (cfg.dir.includes(flag)) dirs.push(v);
						else if (cfg.workspace.includes(flag)) workspaces.push(v);
					}
				}
			}
			if (name === "yarn" && operands[0] === "workspaces") unresolved = true;
			if (name === "yarn" && operands[0] === "workspace") {
				workspaces.push(operands[1] ?? "");
				operands = operands.slice(2);
			}
			if (name !== "node") script = /^(run|run-script|rum|urn)$/.test(operands[0] ?? "") ? operands[1] : name === "npm" && /^(test|t|tst)$/.test(operands[0] ?? "") ? "test" : operands[0];
			if (script === undefined) continue;
			const selected = dirs.length + workspaces.length > 0;
			const targets: string[] = [];
			for (const base of bases) {
				if (!selected) targets.push(base);
				for (const d of dirs) targets.push(resolve(base, d));
				for (const w of workspaces) {
					let found: string | undefined;
					try {
						found = workspace(base, w);
					} catch {
						found = undefined;
					}
					if (found) targets.push(found);
					else unresolved = true;
				}
			}
			for (const dir of targets) {
				if (selected && !inProject(dir)) {
					unresolved = true;
					continue;
				}
				const scripts = json(join(dir, "package.json"))?.scripts;
				if (scripts === undefined && selected) unresolved = true;
				if (isRecord(scripts)) for (const s of [`pre${script}`, script, `post${script}`]) if (typeof scripts[s] === "string") out.push(scripts[s] as string);
			}
		} else if ((SHELL_RUNNERS.has(name) && !args.includes("-c") && args.find((a) => !a.startsWith("-"))) || /\.(sh|bash)$/i.test(word)) {
			const file = /\.(sh|bash)$/i.test(word) ? word : args.find((a) => !a.startsWith("-"))!;
			for (const dir of bases) out.push(...(read(resolve(dir, file), 256 * 1024)?.split(/\r?\n/) ?? []));
		}
	}
	return { texts: out, unresolved };
}

/** The first of `rows` (block or ask rows) that matches the command: a part, a script it runs, or a script text in a file it names. When unsure, a row matches. */
function commandRowHit(command: string, cwd: string, rows: CommandRow[], depth = 0): CommandRow | undefined {
	if (!rows.length) return undefined;
	const { lists, loose, anywhere } = commandWordLists(command);
	const hit = rows.find((row) => lists.some((words) => rowMatches(row, words, loose)) || anywhere.some((words) => rowMatches(row, words, true)));
	if (hit) return hit;
	const { texts, unresolved } = scriptTexts([...lists, ...anywhere], cwd);
	if (unresolved) return rows[0];
	if (!texts.length) return undefined;
	// Scripts that call scripts: past 3 levels the rest cannot be read, so a row matches.
	if (depth >= 3) return rows[0];
	for (const text of texts) {
		const inner = commandRowHit(text, cwd, rows, depth + 1);
		if (inner) return inner;
	}
	return undefined;
}

/** `commandRowHit`, where a throw is a match: a row that might match does (nothing escapes the gate). */
const rowHit = (command: string, cwd: string, rows: CommandRow[]): CommandRow | undefined => {
	try {
		return commandRowHit(command, cwd, rows);
	} catch {
		return rows[0];
	}
};

const MAKES = ["make", "gmake"];
/** Whether a part of the command runs `make` or `gmake` (through wrappers, launchers, `sh -c`); when the command cannot be read, it does. */
function runsMake(command: string): boolean {
	const makes = MAKES.map((m): CommandRow => ({ id: "", do: "block", cmd: m, words: [m], prefix: true }));
	try {
		const { lists, loose, anywhere } = commandWordLists(command);
		return makes.some((make) => lists.some((words) => rowMatches(make, words, loose)) || anywhere.some((words) => rowMatches(make, words, true)));
	} catch {
		return true;
	}
}

/**
 * The owner's exact allow row for a command (step 7): one part with no shell syntax whose words are the row's words (an allow row takes no `*`).
 * While a block or ask row exists, a `make` row does not allow (`make <target>` runs a Makefile the rows cannot read: it goes to Jev).
 */
function ownerAllowHit(command: string, rules: CommandRules): CommandRow | undefined {
	const parts = readOnlyParts(command.trim());
	if (parts?.length !== 1) return undefined;
	const words = shellWords(parts[0]);
	const guarded = rules.rows.some((r) => r.do !== "allow");
	return rules.rows.find(
		(r) =>
			r.do === "allow" && !(guarded && MAKES.includes(programKey(r.words[0]))) && r.words.every((w, i) => words[i] === w) &&
			words.length === r.words.length,
	);
}

/**
 * Outside rows (ADR 0008 4.3) for a plainly read-only command: an outside path under an `allow` row no longer counts (`left` drops it); `block` and `ask` give the verdict.
 * Row and path are both resolved through links first; a row that resolves into the protected folders matches nothing; a path that only some row reaches in one of its spellings stays outside.
 */
function outsideRowsFor(outside: string[], details: Map<string, string[]>, rows: OutsideRow[], env: Readonly<Record<string, string | undefined>>, fsr: RealPaths): { left: string[]; verdict?: GateVerdict } {
	const live = liveOutsideRows(rows, env, fsr);
	const left: string[] = [];
	const used: OutsideRow[] = [];
	for (const hit of outside) {
		const where = [...new Set((details.get(hit) ?? []).map((p) => fsr.real(p)))];
		const matched = where.map((p) => live.filter((l) => l.covers(p)).map((l) => l.row));
		if (!where.length || matched.some((m) => !m.length)) left.push(hit);
		else used.push(...matched.flat());
	}
	const row = used.find((r) => r.do === "block") ?? used.find((r) => r.do === "ask");
	return { left, verdict: row && outsideVerdict(row, outside) };
}

/** The outside rows that can match at the gate, each with its test. An `allow` row that resolves now (through a link, or another case of a name) into the protected folders is dead: it matches nothing. */
function liveOutsideRows(rows: OutsideRow[], env: Readonly<Record<string, string | undefined>>, fsr: RealPaths): { row: OutsideRow; covers: (p: string) => boolean }[] {
	const prot = protectedFolders(env);
	return rows.flatMap((row) => {
		const star = row.path.endsWith("*");
		const stem = star ? row.path.slice(0, -1) : row.path;
		const dir = fsr.real(resolve(stem));
		const real = flatPath(star && /[\\/]$/.test(stem) && !dir.endsWith(sep) ? dir + sep : dir);
		// Only an allow row is dropped (the parser already refuses one that reaches there, so this is a link now): a block or ask row on any path stays, and wins.
		if (row.do === "allow" && rowReachesProtected(real, star, prot)) return [];
		return [{ row, covers: outsideCovers(row, real, process.platform === "win32") }];
	});
}

/**
 * The test of one outside row that resolves (through links) to `real`. On Windows `resolve("/x")` gives the root of Pi's folder (a drive
 * or a UNC share), so a block or ask row with no root covers its path under every root; an allow row keeps its one root (#123, #124).
 */
export function outsideCovers(row: OutsideRow, real: string, win: boolean): (p: string) => boolean {
	const star = row.path.endsWith("*");
	const anyRoot = win && row.do !== "allow" && /^[\\/](?![\\/])/.test(star ? row.path.slice(0, -1) : row.path);
	const drop = (x: string) => (anyRoot ? x.replace(WIN_ROOT, "") || "/" : x);
	const top = drop(flatPath(real));
	return (p) => (star ? drop(flatPath(p)).startsWith(top) : underPath(drop(flatPath(p)), top));
}

/** The ids of the outside rows that are dead at the gate (`liveOutsideRows`), for the gate marker's `rowsIgnored` (#101); when they cannot be resolved, every allow row. */
export function deadOutsideRows(rows: OutsideRow[], env: Readonly<Record<string, string | undefined>>, fsr = new RealPaths()): string[] {
	try {
		const live = new Set(liveOutsideRows(rows, env, fsr).map((l) => l.row));
		return rows.filter((r) => !live.has(r)).map((r) => r.id);
	} catch {
		return rows.filter((r) => r.do === "allow").map((r) => r.id);
	}
}

const outsideVerdict = (row: OutsideRow, outside: string[]): GateVerdict => {
	const rule = `outside:${row.id}`;
	const ask = row.do === "ask" ? { ask: { title: `Your setting asks first: ${row.id}${row.note ? ` (${row.note})` : ""}`, detail: outside.join(", ") } } : {};
	return { verdict: "refuse", rule, note: ruleNote(settingText(row), rule), ...ask };
};

/** `outsideRowsFor`, where a throw fails closed: the first block or ask row refuses, and with none the outside paths stay refused. */
function outsideRowsSafe(outside: string[], details: Map<string, string[]>, rows: OutsideRow[], env: Readonly<Record<string, string | undefined>>, fsr: RealPaths): { left: string[]; verdict?: GateVerdict } {
	try {
		return outsideRowsFor(outside, details, rows, env, fsr);
	} catch {
		const row = rows.find((r) => r.do === "block") ?? rows.find((r) => r.do === "ask");
		return { left: outside, verdict: row && outsideVerdict(row, outside) };
	}
}

/** RUNS_CODE (ADR 0008 decision 2), closed: interpreters and shells given anything to run, `source`, `.`, `eval`, and the class X programs (`subs`: only these subcommands). */
const RUNS_CODE_INTERPRETERS = new Set(["python", "node", "perl", "ruby", "php", "lua", "deno", "bun", "tsx", "awk", "gawk", "mawk", "expect", "bash", "sh", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "cmd"]);
const RUNS_CODE_ALWAYS = new Set(["source", ".", "eval"]);
const RUNS_CODE_CLASS_X: Record<string, readonly string[] | true> = {
	npm: ["test", "t", "tst", "run", "run-script"], pnpm: true, yarn: true, npx: true, make: true, pytest: true, go: ["test", "vet", "build"], cargo: ["test", "check", "clippy", "build", "fmt"],
	rustfmt: true, tsc: true, flutter: ["test", "analyze"], dart: ["test", "analyze"], eslint: true, prettier: true, mypy: true, ruff: true,
};

/** Whether a part of the command matches `RUNS_CODE`, matched as a block row is (wrappers walked, nested scripts read). */
export function runsCode(command: string): boolean {
	return commandWordLists(command).lists.some((words) => {
		const { index } = walkWrappers(words);
		const name = programKey(words[index] ?? "");
		const args = words.slice(index + 1);
		const sub = RUNS_CODE_CLASS_X[name];
		return RUNS_CODE_ALWAYS.has(name) || (RUNS_CODE_INTERPRETERS.has(name) && args.some((a) => !/^(--version|--help|-V|-h|-v)$/.test(a))) || sub === true || (Array.isArray(sub) && sub.includes(args.find((a) => !a.startsWith("-")) ?? ""));
	});
}


// ---- ADR 0008 phase 3a: a compound command judged part by part (behind `list: 1`) ----

/** The environment words a part may start with (decision 1), each with a plain unquoted value: they change no program that is read-only. */
const HARMLESS_ASSIGNMENTS = /^\s*(?:(?:CI|NODE_ENV|FORCE_COLOR|NO_COLOR|TZ|LANG|LC_ALL)=(?![/:])(?![^ \t]*\.\.)[A-Za-z0-9._:+,/-]*[ \t]+)+/;

/**
 * Why part-by-part allowing is off, or undefined: `PATH` has an empty, relative or project-internal entry (a bare name would run a worker's file), or `CDPATH` is set
 * (`cd x` may go elsewhere), or `BASH_ENV`, `SHELLOPTS`, `BASHOPTS` or an exported function is set (bash would run or read something else). Read from `env`, then the process. The gate marker reports it (`path`, decision 6 item 4).
 */
export function perPartBlocker(env: Readonly<Record<string, string | undefined>>, cwd: string, fsr: RealPaths): string | undefined {
	if (env.CDPATH || process.env.CDPATH) return "CDPATH";
	// bash runs BASH_ENV before a `-c` command, an exported function replaces a program name, and exported shell options change how the text is read
	const shell = Object.keys({ ...process.env, ...env }).find((n) => /^(BASH_ENV|SHELLOPTS|BASHOPTS)$|^BASH_FUNC_/.test(n) && (env[n] ?? process.env[n]));
	if (shell) return shell.slice(0, 80);
	const path = env.PATH ?? process.env.PATH;
	if (path === undefined) return undefined;
	const real = fsr.real(resolve(cwd));
	const projectInside = (dir: string) => isUnder(resolve(cwd, dir), resolve(cwd)) || isUnder(fsr.real(resolve(cwd, dir)), real);
	for (const entry of path.split(delimiter)) {
		if (!entry) return "PATH: empty entry";
		if (!isAbsolute(entry) && !(process.platform === "win32" && entry.startsWith("/"))) return `PATH: relative entry ${entry.slice(0, 80)}`;
		if (projectInside(entry)) return `PATH: project entry ${entry.slice(0, 80)}`;
	}
	return undefined;
}

/** The operators between the parts of `text` (`readOnlyParts` cuts it into contiguous pieces, so each operator follows its part): `;`, `&&`, `||` or `|`; `""` after the last. */
function partSeparators(text: string, parts: string[]): string[] {
	let at = 0;
	return parts.map((p) => {
		at += p.length;
		const op = /^(;|&&|\|\||\|)/.exec(text.slice(at))?.[0] ?? "";
		at += op.length;
		return op;
	});
}

/**
 * The folder a `cd` part leads to, or undefined when it cannot be followed: exactly one operand and no option; absolute or `./` or `../` (bash looks a bare name up in `CDPATH`);
 * an existing folder inside the project, reached through no link (a link a worker can write could be repointed). `dir`: where the part runs.
 */
function cdInside(words: string[], dir: string, cwd: string, fsr: RealPaths): string | undefined {
	const to = words[1];
	if (words.length !== 2 || !(isAbsolute(to) || /^\.{1,2}([\\/]|$)/.test(to)) || /[@$*?[\]{}~]|file:|[^\x20-\x7e]/.test(to)) return undefined;
	// bash makes `a/../b` canonical and falls back to a physical chdir that may fail: only leading `.` and `..` segments (and the operand `.` or `..` itself) are followed.
	const segments = to.split(/[\\/]+/).filter(Boolean);
	let lead = 0;
	while (!isAbsolute(to) && (segments[lead] === "." || segments[lead] === "..")) lead++;
	if (segments.slice(lead).some((x) => x === "." || x === "..")) return undefined;
	const next = resolve(dir, to);
	const rel = relative(resolve(cwd), next);
	if (rel.startsWith("..") || isAbsolute(rel) || !statSafe(next)?.isDirectory()) return undefined;
	return relative(join(fsr.real(resolve(cwd)), rel), fsr.real(next)) === "" ? next : undefined;
}
const statSafe = (p: string) => {
	try {
		return statSync(p);
	} catch {
		return undefined;
	}
};

/**
 * ADR 0008 step 9 for `list: 1` (phases 3a to 3c; `x`: whether class X applies): the rule of each part when EVERY part is a `cd` into the project (decision 1), a part that is plainly read-only by `isReadOnly` (run in the folder
 * the earlier `cd`s lead to, after a harmless `NAME=value` prefix), an owner's exact allow row, or an allow-list entry (`listedPart`); undefined for anything else, which stays `judge`. Steps 1 to 3 and 6 ran on the whole text.
 * A `#` outside quotes may hide the rest of the line from bash, so it is not read. A `cd` counts only where a failing `cd` stops everything after it: it follows `;`, `&&` or nothing, the joiner after it is `&&`, and every
 * later joiner is `&&` or `|`, so no part can run in the folder before the `cd`. A git part runs only in the project root itself (a folder the worker made can
 * pass for a git directory, and its config runs a program).
 */
export function allowedParts(command: string, cwd: string, rules: CommandRules, fsr: RealPaths, platform: NodeJS.Platform, tier2: Tier2Extra = [], env: Readonly<Record<string, string | undefined>> = {}, x: ClassX = { off: "run" }): string[] | undefined {
	const text = dropHarmless(command);
	if (/(^|[\s;&|])#/.test(blankQuoted(text))) return undefined;
	const parts = readOnlyParts(text);
	if (!parts) return undefined;
	const seps = partSeparators(text, parts);
	const used: string[] = [];
	let dir = cwd;
	for (const [k, part] of parts.entries()) {
		const words = shellWords(part);
		if (words[0] === "cd") {
			const placed = [";", "&&"].includes(seps[k - 1] ?? ";") && seps[k] === "&&" && seps.slice(k + 1).every((s) => s === "&&" || s === "|" || s === "");
			const next = placed ? cdInside(words, dir, cwd, fsr) : undefined;
			if (!next) return undefined;
			[dir, used[k]] = [next, "cd"];
			continue;
		}
		if (commandName(words[commandIndex(words)] ?? "") === "git" && fsr.real(dir) !== fsr.real(resolve(cwd))) return undefined;
		const owned = ownerAllowHit(part, rules);
		if (owned) {
			used[k] = `row:${owned.id}`;
			continue;
		}
		const bare = part.replace(HARMLESS_ASSIGNMENTS, "");
		const walked = walkWrappers(shellWords(bare));
		if (walked.index === 0 && !walked.unknown && !walked.wrappers.length && isReadOnly(bare, dir, true, platform, fsr, true)) {
			used[k] = "readonly";
			continue;
		}
		const entry = listedPart(bare, dir, cwd, rules, fsr, tier2, env, x);
		if (!entry) return undefined;
		used[k] = entry;
	}
	return used;
}

// ---- ADR 0008 phase 3b: how a part matches an allow-list entry ----

interface ListWord {
	text: string;
	/** A `*`, `?` or `[` outside quotes: bash expands the word. */
	glob: boolean;
}

/** A part's words with quotes dropped (`readOnlyParts` already refused `$`, backticks and a `\` outside single quotes), each with whether bash may expand it as a glob. */
function listWords(part: string): ListWord[] {
	const out: ListWord[] = [];
	let [cur, quote, glob, inWord] = ["", "", false, false];
	for (const c of `${part} `) {
		if (quote) {
			if (c === quote) quote = "";
			else cur += c;
		} else if (c === "'" || c === '"') [quote, inWord] = [c, true];
		else if (c === " " || c === "\t") {
			if (inWord) out.push({ text: cur, glob });
			[cur, glob, inWord] = ["", false, false];
		} else {
			if (GLOB_CHARS.test(c)) glob = true;
			cur += c;
			inWord = true;
		}
	}
	return out;
}

type ListArgs = { opts: Set<string>; operands: ListWord[] };

/**
 * The options and operands of an entry's words, or undefined when one is not named by the entry: an unknown option, a long option by a shorter spelling, an option after the first operand
 * (BSD tools read it as a file), an operand that starts with `-`, a glob in an option or its value, or a glob where the entry bounds its operands.
 */
function listArgs(e: ListEntry, words: ListWord[]): ListArgs | undefined {
	const opts = new Set<string>();
	const operands: ListWord[] = [];
	let ended = false;
	for (let i = 0; i < words.length; i++) {
		const { text, glob } = words[i];
		const value = () => (words[++i] && !words[i].glob ? true : undefined);
		if (ended || operands.length || !text.startsWith("-") || text === "-") {
			if ((text.startsWith("-") && text !== "-") || (glob && e.max !== undefined)) return undefined;
			operands.push(words[i]);
		} else if (glob) return undefined;
		else if (text === "--") ended = true;
		else if (e.flags.includes(text)) opts.add(text);
		else if (e.values.includes(text)) {
			if (!value()) return undefined;
			opts.add(text);
		} else if (text.startsWith("--") || e.exact) {
			if (!text.startsWith("--") || !text.includes("=") || !e.values.includes(text.split("=")[0])) return undefined;
			opts.add(text.split("=")[0]);
		} else {
			for (let c = 1; c < text.length; c++) {
				const o = `-${text[c]}`;
				if (e.flags.includes(o)) opts.add(o);
				else if (!e.values.includes(o) || (c === text.length - 1 && !value())) return undefined;
				else {
					opts.add(o);
					break;
				}
			}
		}
	}
	return { opts, operands };
}

/** find as an allow set of primaries (decision 1): the start paths, then only the entry's tests, each value one word that bash does not expand. `-newer`'s file is an operand too. */
function findArgs(e: ListEntry, words: ListWord[]): ListArgs | undefined {
	let i = 0;
	while (i < words.length && !words[i].text.startsWith("-")) i++;
	const operands = words.slice(0, i);
	if (operands.some((o) => /^[!(),]/.test(o.text))) return undefined; // find's operators, not start paths
	for (; i < words.length; i++) {
		const test = words[i].text;
		if (words[i].glob || !(e.flags.includes(test) || e.values.includes(test))) return undefined;
		if (!e.values.includes(test)) continue;
		if (!words[++i] || words[i].glob) return undefined;
		if (test === "-newer") operands.push(words[i]);
	}
	return { opts: new Set(), operands };
}

// ---- crew#335 and crew#389: nested repositories and deletes inside crew's job worktree (ADR 0010) ----

/** git's own options that take the next word as their value (`git -C dir`, `git -c k=v`). */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);

/**
 * What a command does that makes a git repository inside the project, or undefined (crew#335): `git clone`, `git init`, `git worktree add`
 * or `git submodule add` in any part. A step that makes one cannot remove it again (crew's stop list parks `git worktree remove`), and crew
 * then refuses to work in the repo, so a crew role is refused at the start instead (`nested-repo`).
 */
export function nestedRepoCommand(command: string): string | undefined {
	for (const words of shellSegments(command)) {
		if (commandName(words[0] ?? "") !== "git") continue;
		let i = 1;
		while (i < words.length && words[i].startsWith("-")) i += GIT_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
		const [sub, ...rest] = words.slice(i);
		const next = rest.find((w) => !w.startsWith("-"));
		if (rest.includes("--help") || rest.includes("-h")) continue; // prints the usage, makes nothing
		if (sub === "clone" || sub === "init") return `git ${sub}`;
		if ((sub === "worktree" || sub === "submodule") && next === "add") return `git ${sub} add`;
	}
	return undefined;
}

/** rm's options a worktree delete may have: recursive and force, nothing that changes what is removed (`--no-preserve-root`, `-d`, `-i`). */
const RM_OPTIONS = /^(-[rRf]+|--recursive|--force)$/;
/** An rm operand the check reads as it is: plain path characters, no glob, quote, `~`, `$` or `\`. */
const RM_OPERAND = /^[\w.@%+=,/-]+$/;
/** How many entries a deleted folder may hold before the check gives up (fails closed: the command stays dangerous). */
const DELETE_WALK_LIMIT = 2000;

/**
 * Whether `command` is a plain `rm` of paths inside crew's job worktree that git and crew's checkpoint can restore (crew#389, ADR 0010):
 * `cwd` is a linked worktree (its `.git` is a file) under `<crewHome>/worktrees/`; the command is one `rm` with only `-r`, `-R`, `-f`
 * (`--recursive`, `--force`) and at least one plain relative operand with no `.` or `..` segment, for the bash tool only; each operand,
 * through every link of its folders, lies inside `cwd` and is not `cwd` itself, with no trailing `/`; and neither it nor anything below it (walked without following links, at most
 * DELETE_WALK_LIMIT entries) is `.git`, a credential file or a Tier 2 path (`extraGlobs`, as for the step). Anything that cannot be
 * checked (a budget, an error) is false: the command stays a dangerous one.
 */
export function worktreeDelete(cwd: string, command: string, crewHome: string | undefined, extraGlobs: Tier2Extra, fsr: RealPaths, bash: boolean): boolean {
	try {
		// bash only: PowerShell's rm is Remove-Item, which reads `,` and `@` as lists and splats and follows junctions (review C2).
		if (!bash || NOT_PLAIN.test(command) || SHELL_SYNTAX.test(command) || /['"]/.test(command)) return false;
		const words = command.trim().split(/[ \t]+/);
		if (words[0] !== "rm") return false;
		const dash = words.indexOf("--");
		const opts = words.slice(1, dash < 0 ? undefined : dash).filter((w) => w.startsWith("-"));
		const operands = dash < 0 ? words.slice(1).filter((w) => !w.startsWith("-")) : [...words.slice(1, dash).filter((w) => !w.startsWith("-")), ...words.slice(dash + 1)];
		// No `.` or `..` segment: the kernel follows a link before `..`, so `link/../x` leaves the worktree although the text stays inside (review C1).
		const plainPath = (o: string) => RM_OPERAND.test(o) && !o.startsWith("-") && !o.startsWith("/") && !o.endsWith("/") && o.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
		if (!operands.length || !opts.every((o) => RM_OPTIONS.test(o)) || !operands.every(plainPath)) return false;
		const home = crewHome ? resolve(crewHome) : join(homedir(), ".crew");
		const root = fsr.real(resolve(cwd));
		const worktrees = fsr.real(join(home, "worktrees"));
		if (root === worktrees || !isUnder(root, worktrees) || !lstatSafe(join(root, ".git"))?.isFile()) return false;
		const tier2 = tier2Matcher(cwd, extraGlobs, fsr);
		const refused = (abs: string) => {
			const rel = relative(root, abs).split(sep).join("/");
			return !rel || rel.startsWith("..") || GIT_DIR.test(rel) || isCredentialName(rel) || tier2(rel) !== undefined;
		};
		let left = DELETE_WALK_LIMIT;
		const walk = (abs: string): boolean => {
			if (--left < 0 || refused(abs)) return false;
			const st = lstatSafe(abs);
			if (!st?.isDirectory()) return true; // a file, a link (rm removes the link, not its target) or nothing (rm -f)
			const entries = fsr.entries(abs);
			return entries !== undefined && entries.every((d) => walk(join(abs, d.name))); // a folder it cannot list is not checked: fails closed
		};
		return operands.every((o) => {
			const abs = resolve(root, o);
			// Its folders through every link: a link folder out of the worktree makes rm delete there.
			return isUnder(fsr.real(dirname(abs)), root) && abs !== root && walk(join(fsr.real(dirname(abs)), basename(abs)));
		});
	} catch {
		return false;
	}
}

/** Whether `sed`'s words (after the program) are exactly `-n`, a script `<N>p` or `<N>,<M>p`, and files that start with no `-`. */
function sedPrintsLines(args: string[]): boolean {
	const [n, script, ...files] = args;
	return n === "-n" && !!script && /^\d+(,\d+)?p$/.test(script) && !files.some((f) => f.startsWith("-"));
}

/**
 * The id of the allow-list entry (classes R and T) that `part` matches when it runs in `dir`, or undefined: the part is unlisted and the command stays `judge` (decision 1, "How an entry matches").
 * The program word is as typed; only the entry's options; a character outside printable ASCII or a glob that may expand to an option is unlisted; an entry in `off` is gone.
 * File operands pass the checks `cat`'s do (`listFilesOk`). What cannot be checked (a budget, an error) is unlisted. Steps 1 and 6 ran on the whole text first, so a `~` word, a path outside
 * the project, a Tier 2 path, a credential file in the home folder and a git config with a token never get here: those rules are not repeated.
 */
function listedPart(part: string, dir: string, cwd: string, rules: CommandRules, fsr: RealPaths, tier2: Tier2Extra, env: Readonly<Record<string, string | undefined>>, x: ClassX): string | undefined {
	if (NOT_PLAIN.test(part)) return undefined;
	const words = listWords(part);
	const e = ALLOW_LIST.find((x) => x.cmd.split(" ").every((w, i) => words[i]?.text === w));
	if (!e || rules.off.includes(e.id) || e.env?.some((n) => env[n] ?? process.env[n])) return undefined;
	if (e.class === "X" && x.off) {
		x.unscrubbed ||= x.off === "env-not-scrubbed";
		return undefined;
	}
	try {
		if (globMayExpandToOption(dir, part, fsr)) return undefined;
		const rest = words.slice(e.cmd.split(" ").length);
		if (e.class === "X") return listedX(e, rest, dir, cwd, rules, fsr, tier2) ? e.id : undefined;
		const args = e.id === "list:find" ? findArgs(e, rest) : listArgs(e, rest);
		if (!args || args.operands.length < (e.min ?? 0) || args.operands.length > (e.max ?? (e.operands ? Infinity : 0)) || args.operands.some((o) => e.operand && !e.operand.test(o.text))) return undefined;
		const files = e.operands === "text" ? [] : args.operands.map((o) => o.text);
		return listFilesOk(e, files, args.opts.has(e.writes ?? ""), dir, cwd, fsr, tier2) ? e.id : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether an entry's file words (typed in `dir`, a folder of the project reached through no link) pass the existing checks (decision 1, "Every file operand goes through the existing checks"):
 * no environment file or unresolved link (`environFileLink`), no credential name and no link out of the project or to a Tier 2 path (`readerLinkHits`), nothing outside the project (step 6
 * refuses a typed outside path first; kept so the walk never leaves the project), and no folder for an entry that prints content (`diff a b` reads every file of two folders). A formatter's
 * operand (`walk`) is reached through no link, holds no link below it (it may read through one), and when it writes (`writes`) it holds no Tier 2 path (`listWalkHit`; step 6 refuses an operand that is one).
 */
function listFilesOk(e: ListEntry, files: string[], writes: boolean, dir: string, cwd: string, fsr: RealPaths, tier2: Tier2Extra): boolean {
	const root = resolve(cwd);
	const realRoot = fsr.real(root);
	// Named from the project root, where the checks know what is outside.
	const named = files.map((f) => (isAbsolute(f) ? f : join(relative(root, resolve(dir)), f)));
	if (environFileLink(cwd, named, fsr) !== undefined || readerLinkHits(cwd, ["cat", ...named], fsr).length) return false;
	const globs = writes ? tier2Globs(cwd, tier2).map((g) => globMatcher(g)) : [];
	const left = { n: FOLDER_WALK_LIMIT };
	for (const p of named.flatMap((f) => wordPaths(cwd, f, fsr))) {
		const abs = resolve(root, p);
		const rel = relative(root, abs).split(sep).join("/");
		if (!isUnder(abs, root) || !isUnder(fsr.real(abs), realRoot)) return false;
		const folder = statSafe(abs)?.isDirectory() ?? false;
		if (e.operands === "read" && folder) return false;
		if (e.operands !== "walk") continue;
		if (relative(join(realRoot, rel), fsr.real(abs)) !== "") return false;
		if (folder && listWalkHit(abs, rel, globs, left)) return false;
	}
	return true;
}

/**
 * Whether folder `abs` (`rel` from the project) holds something a formatter must not meet: a symbolic link at any depth, and with `globs` (a part that writes) a Tier 2 path or `.git`.
 * A folder that cannot be listed, or more than `left` folders, counts (fails closed). `.git` is not entered. Unlike `walkForTier2`, `node_modules` is: a link there is read too.
 */
function listWalkHit(abs: string, rel: string, globs: { test(path: string): boolean }[], left: { n: number }): boolean {
	if (--left.n < 0) return true;
	let entries: Dirent[];
	try {
		entries = readdirSync(abs, { withFileTypes: true });
	} catch {
		return true;
	}
	return entries.some((d) => {
		const at = rel ? `${rel}/${d.name}` : d.name;
		const git = GIT_DIR.test(at);
		if (d.isSymbolicLink() || (globs.length > 0 && (git || globs.some((g) => g.test(at) || g.test(`${at}/`))))) return true;
		return d.isDirectory() && !git && listWalkHit(join(abs, d.name), at, globs, left);
	});
}

// ---- ADR 0008 phase 3c: class X (runs the repo's code), behind `list: 1` and `run: 1`, and the scrubbed-environment check of a host step ----

/** Crew's secret-name pattern, copied verbatim from crew `src/run.ts` (`SECRET_ENV`: what `scrubbedEnv` drops). A crew test keeps the two equal. */
export const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_KEY/i;
/** Crew's no-git-login variables, copied verbatim from crew `src/engine.ts` (`NO_GIT_LOGIN`: what `withoutGitLogin` and `stepEnv` set). A crew test keeps the two equal. */
export const NO_GIT_LOGIN = { GIT_CONFIG_PARAMETERS: "'credential.helper=' 'core.askPass=' 'http.extraHeader='", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
/** The one login-access name crew sets itself on a step that drops tokens, copied verbatim from crew `src/engine.ts` (`noGitHubLogin`: an ssh command with no key, no agent, no prompt). A crew test keeps it equal. */
export const NO_GITHUB_LOGIN = { GIT_SSH_COMMAND: "ssh -F none -o IdentitiesOnly=yes -o IdentityFile=none -o IdentityAgent=none -o BatchMode=yes" };
/** Names `SECRET_ENV` matches that crew itself sets for a step, which the step needs (crew `stepEnv`: the Jev broker's token). No other `CREW_*` name crew sets matches the pattern. */
const SCRUB_KEEPS = new Set(["CREW_JEV_TOKEN"]);
/** Crew's login-access names, copied verbatim from crew `src/engines/secrets.ts` (`LOGIN_ACCESS`: what `isLoginAccess` drops from every step). A crew test keeps the two equal. */
export const LOGIN_ACCESS = /^(SSH_AUTH_SOCK|GIT_SSH_COMMAND|VSCODE_GIT_IPC_HANDLE|VSCODE_IPC_HOOK_CLI|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS))$|ASKPASS|^GCM_/i;

/** The first name in `env` (the step's bash environment) that shows it is not scrubbed as crew's own test run is (decision 4.5), or undefined: a name `SECRET_ENV` matches, a `LOGIN_ACCESS` name whose value is not exactly what crew sets for it (`NO_GIT_LOGIN`, `NO_GITHUB_LOGIN`), or a `NO_GIT_LOGIN` variable that is missing or has another value. */
export function unscrubbedName(env: Readonly<Record<string, string | undefined>>): string | undefined {
	return Object.keys(env).find((k) => env[k] !== undefined && ((SECRET_ENV.test(k) && !SCRUB_KEEPS.has(k)) || (LOGIN_ACCESS.test(k) && env[k] !== ({ ...NO_GIT_LOGIN, ...NO_GITHUB_LOGIN } as Record<string, string>)[k]))) ?? Object.entries(NO_GIT_LOGIN).find(([k, v]) => env[k] !== v)?.[0];
}

/**
 * Why class X does not apply, or undefined when it does (decision 4.5): `run` (not `list: 1` with `run: 1`), `bash-not-sandbox` (CREW_SANDBOX is set and the caller did not
 * confirm that the active bash is sandbox-bash), `env-not-scrubbed` (a host step whose environment `unscrubbedName` names). `env` is the step's bash environment, never read from the process here.
 */
export function classXBlocker(rules: CommandRules, env: Readonly<Record<string, string | undefined>>, sandboxBash = false, piShellChanged = false): "run" | "bash-not-sandbox" | "env-not-scrubbed" | undefined {
	if (rules.list !== 1 || rules.run !== 1) return "run";
	if (piShellChanged) return "env-not-scrubbed";
	if (env.CREW_SANDBOX) return sandboxBash ? undefined : "bash-not-sandbox";
	return unscrubbedName(env) === undefined ? undefined : "env-not-scrubbed";
}

/** Class X for one command: `off` is `classXBlocker`'s answer; `unscrubbed` is set when a part named a class X entry that only `env-not-scrubbed` kept off the list (the gate log's rule). */
export interface ClassX {
	off?: "run" | "bash-not-sandbox" | "env-not-scrubbed";
	unscrubbed?: boolean;
}

/**
 * Whether `text` is an option of `refuse` (a class X entry's refused set), read wide so that a miss is never an allow: a one-letter option anywhere in a one-dash word (`-kf`, `-fx`);
 * a `--long` option by its name, any shorter spelling of it (npm and GNU getopt take `--pre`, `--f`), with `=value`, or as `--name.key`; a one-dash long option (go's `-exec`) with one dash or two.
 */
function refusedFlag(text: string, refuse: string[]): boolean {
	if (!text.startsWith("-") || text === "-" || text === "--") return false;
	const name = text.split("=")[0];
	return refuse.some((r) => (r.length === 2 ? !name.startsWith("--") && name.slice(1).includes(r[1]) : r.startsWith("--") ? name.startsWith("--") && (r.startsWith(name) || name.startsWith(`${r}.`)) : name.replace(/^--/, "-") === r));
}

/** The tools `npx --no-install` may run: each must be a file of `node_modules/.bin`, so npx can never download a package of that name (decision 1). */
const NPX_TOOLS = ["eslint", "prettier", "tsc", "vitest", "jest"];
/** yarn's own commands (classic and berry): `yarn <name>` runs these, never a script of that name, and several run or fetch code (`exec`, `dlx`, `node`, `add`). */
const YARN_COMMANDS = new Set("access add audit autoclean bin cache check config constraints create dedupe dlx exec explain generate-lock-entry generateLockEntry global help import info init install licenses link list lockfile login logout node npm outdated owner pack patch patch-commit plugin policies prune publish rebuild remove run search set stage tag team test unlink unplug up upgrade upgrade-interactive upgradeInteractive version versions why workspace workspaces".split(" "));
const MAKE_TARGET = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
/** Options that make any other class X tool write the files it is given (`cargo clippy --fix`, `tsc -w`), with or without `=value` (`--write=true`), and `-w` in a cluster (`-wc`): read wide, a false walk only unlists. */
const X_WRITES = /^(--(write|fix|fix-only|add-noqa)(=|$)|-[A-Za-z]*w)/;
/** Entries that can write files whatever their words are (config files, `--fix=true`, `--add-noqa`, `ruff.toml` `fix = true`, `cargo fmt` over the whole crate): they always walk their folder. */
const X_WRITERS = new Set(["list:prettier", "list:eslint", "list:ruff", "list:cargo-fmt", "list:rustfmt"]);
/** tsc options that write files or run another mode (read in lower case: tsc takes option names in any case): build mode, `--init`, emit and build-info files, traces. A `=value` spelling is read the same. */
const TSC_WRITES = /^--?(build|b|init|incremental|composite|tsbuildinfofile|outdir|outfile|declarationdir|declaration|declarationmap|emitdeclarationonly|sourcemap|generatetrace|generatecpuprofile)(=|$)/;
/** A key of a `tsconfig*.json` that makes `tsc --noEmit` write anyway (a `.tsbuildinfo`) or names an output folder, or `extends` (a base config the gate does not read may set them): plain text match, so a comment or a string that holds the word also counts (fail closed). */
const TSCONFIG_WRITES = /incremental|composite|tsBuildInfoFile|outDir|outFile|declarationDir|extends/i;

/** Whether `tsc` is only a type check: `--noEmit` as its own word (no `false` word, no emit or build option), `-p` naming `.` or a `tsconfig*.json` of `dir`, and no `tsconfig*.json` in `dir` or the project root `cwd` that holds a `TSCONFIG_WRITES` word. */
function tscChecksOnly(rest: ListWord[], dir: string, cwd: string): boolean {
	const t = rest.map((w) => w.text.toLowerCase());
	if (!rest.some((w) => w.text === "--noEmit") || t.includes("false") || t.some((w) => TSC_WRITES.test(w))) return false;
	const p = t.findIndex((w) => /^--?p(roject)?$/.test(w));
	if (p >= 0 && !(rest[p + 1] && !rest[p + 1].glob && (rest[p + 1].text === "." || /^tsconfig[^/\\]*\.json$/i.test(rest[p + 1].text)))) return false;
	if (t.some((w) => /^--?p(roject)?=/.test(w))) return false;
	try {
		return [...new Set([dir, cwd])].every((d) => readdirSync(d).filter((n) => /^tsconfig.*\.json$/i.test(n)).every((n) => !TSCONFIG_WRITES.test(readRegularFile(join(d, n)))));
	} catch {
		return false;
	}
}

/** The short flags of npm, pnpm and yarn that a one-dash word of several letters (`-dd`, `-sq`) may spell. Any other such word is read as a long option (npm's nopt takes `-prefix=x`) and is refused or unlisted. */
const PM_SHORT = /^-[sdqvhgwfyalnS]+$/;

/** Whether `name` is a script of the `package.json` in `dir` that `yarn <name>` runs: no yarn command, and a key of `scripts`. An unreadable file: no. */
function yarnScript(name: string | undefined, dir: string): boolean {
	if (!name || YARN_COMMANDS.has(name) || !/^[A-Za-z0-9_][\w:.-]*$/.test(name)) return false;
	try {
		const scripts = (JSON.parse(readRegularFile(join(dir, "package.json"))) as { scripts?: Record<string, unknown> }).scripts;
		return !!scripts && Object.hasOwn(scripts, name) && typeof scripts[name] === "string";
	} catch {
		return false;
	}
}

/**
 * Whether the words after a class X entry's command (`rest`, typed in `dir`) keep the part listed (decision 1, "Class X takes plain flags except a per-entry refused set"). Unlisted: an option of the
 * entry's refused set, an `@file` response file (typed, or a name an unquoted glob may expand to), a `make` word that is no plain target (`VAR=value`, a glob) or any `make` while a block or ask row exists,
 * `yarn <name>` that is no script, `npx` without one of its tools in `node_modules/.bin` of `dir` (a folder reached through no link, the tool's file inside the project). After `--` npm, pnpm and yarn pass
 * every word to the script, so those words are plain. Every word that is no option, and every `--name=value` value, passes the file checks of `listFilesOk` (links, credential names, the environment file,
 * inside the project). A tool's part that can write (`X_WRITERS`, whatever its words; or a word of `X_WRITES`) walks every file and folder word and the part's folder for Tier 2, as a class T formatter does.
 */
function listedX(e: ListEntry, rest: ListWord[], dir: string, cwd: string, rules: CommandRules, fsr: RealPaths, tier2: Tier2Extra): boolean {
	let refuse = e.refuse ?? [];
	let id = e.id;
	if (e.id === "list:npx") {
		const tool = rest[0]?.text ?? "";
		const bin = resolve(dir, "node_modules", ".bin");
		const realRoot = fsr.real(resolve(cwd));
		if (rest[0]?.glob || !NPX_TOOLS.includes(tool) || !statSafe(join(bin, tool))?.isFile()) return false;
		if (relative(join(realRoot, relative(resolve(cwd), bin)), fsr.real(bin)) !== "" || !isUnder(fsr.real(join(bin, tool)), realRoot)) return false;
		const entry = ALLOW_LIST.find((t) => t.cmd === tool);
		refuse = entry?.refuse ?? [];
		id = entry?.id ?? id;
		rest = rest.slice(1);
	}
	if (id === "list:tsc" && !tscChecksOnly(rest, dir, resolve(cwd))) return false;
	if (e.id === "list:yarn" && (rest[0]?.glob || !yarnScript(rest[0]?.text, dir))) return false;
	if (e.id === "list:make" && (rules.rows.some((r) => r.do !== "allow") || rest.some((w) => w.glob || (!w.text.startsWith("-") && !MAKE_TARGET.test(w.text))))) return false;
	const pm = /^list:(npm|pnpm|yarn)/.test(e.id);
	const end = pm ? rest.findIndex((w) => w.text === "--") : -1;
	const opts = end < 0 ? rest : rest.slice(0, end);
	if (opts.some((w) => w.text.startsWith("@") || refusedFlag(w.text, refuse))) return false;
	// npm's parser reads `-node-options=x` as `--node-options=x` (and any abbreviation of it): read a one-dash word of several letters as the long option it names
	// npm's parser splits `-q=--node-options=x` and `--force=--script-shell=x` into two options: no option word before `--` holds an `=`
	if (pm && opts.some((w) => w.text.startsWith("-") && w.text.includes("="))) return false;
	if (pm && opts.some((w) => /^-[^-].+/.test(w.text) && (refusedFlag(`-${w.text}`, refuse) || !PM_SHORT.test(w.text.split("=")[0])))) return false;
	// `tsc *` with a file named `@args`: bash gives the tool a response file
	if (rest.some((w) => w.glob && GLOB_CHARS.test(w.text[0])) && readdirSync(dir).some((n) => n.startsWith("@"))) return false;
	const files = rest.flatMap((w) => (!w.text.startsWith("-") ? [w.text] : w.text.includes("=") ? [w.text.slice(w.text.indexOf("=") + 1)] : [])).filter(Boolean);
	// A script or a Makefile writes what its own code says, whatever the words: no walk can bound it. A writer walks its folder always: no option can say it writes nothing.
	const writes = !pm && id !== "list:make" && (X_WRITERS.has(id) || rest.some((w) => X_WRITES.test(w.text)));
	if (writes) files.push(".");
	// cargo finds Cargo.toml upward and `--all`, `-p` or rustfmt's `mod` reach files outside the part's folder: these walk the whole project
	if (writes && (id.startsWith("list:cargo") || id === "list:rustfmt")) files.push(resolve(cwd));
	return listFilesOk({ ...e, operands: writes ? "walk" : "name" }, files, writes, dir, cwd, fsr, tier2);
}
