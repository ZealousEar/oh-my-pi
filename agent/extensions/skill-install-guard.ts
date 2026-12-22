import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// Asks the owner before a command installs or updates an agent skill or plugin (rules/skill-installs.md).
// One file, four hosts:
//   omp          loads the default export as an extension
//   Claude Code  runs `bun skill-install-guard.ts` as a PreToolUse hook on Bash (JSON on stdin)
//   Codex        runs it with `--deny`: Codex ignores an "ask" decision and lets the command through
//   OpenCode     ~/.config/opencode/plugins/skill-install-guard.ts imports `shellInstalls`
// It catches the known installers when an agent uses them plainly. It is not a sandbox: a script that
// runs an installer, or files copied into a skills folder, are left to the rule.

const TOK = String.raw`[^\s;&|()]`;
// Options, each with an optional operand (`-p skills`, `--scope user`).
const OPTS = String.raw`(?:-${TOK}*[ \t]+(?:[^-\s;&|()]${TOK}*[ \t]+)?)*`;
const START = String.raw`(?:^|[\n;&|({])[ \t]*(?:(?:then|do|else|time|command|exec|nohup|sudo|env|xargs|timeout[ \t]+\d+\w*|[A-Za-z_]\w*=${TOK}*|-${TOK}+)[ \t]+)*`;
const DIR = String.raw`(?:${TOK}*/)?`;
const VERSION = String.raw`(?:@${TOK}+)?`;
const RUNNER = String.raw`(?:(?:npx|bunx|pnpx)|(?:npm|pnpm|yarn|bun)[ \t]+(?:exec|dlx|x))[ \t]+${OPTS}(?:--[ \t]+)?`;
const CHANGE = String.raw`(?:add|a|install|i|update|upgrade)(?![\w-])`;

// A skills folder under a dot folder (~/.claude/skills, .agents/skills/x), not a repo that is named "skills".
const SKILLS_DIR = String.raw`(?:${TOK}*/)?\.[\w-]+/(?:${TOK}*/)?skills(?:/${TOK}*)?(?=[\s;&|)]|$)`;

const INSTALLERS = [
	// npx skills add, bunx skills@latest update, skills add
	String.raw`(?:${RUNNER})?${DIR}(?:skills|openskills)${VERSION}[ \t]+${OPTS}(?:add|a|install|i|update|upgrade|sync|use|experimental_\w+)(?![\w-])`,
	String.raw`${RUNNER}add-skill${VERSION}(?![\w-])`,
	// claude plugin install, codex plugin marketplace add, omp skill install, gemini extensions install
	String.raw`${DIR}(?:claude|codex|omp|ompd|ompdev|gemini|agy|droid|hermes|opencode|copilot|cursor-agent|gh)[ \t]+${OPTS}(?:plugins?|skills?|extensions?)[ \t]+${OPTS}(?:marketplace[ \t]+${OPTS})?${CHANGE}`,
	String.raw`${DIR}(?:omp|ompd|ompdev)[ \t]+install(?![\w-])`,
	String.raw`(?:${RUNNER})?${DIR}(?:jsm|clawhub)${VERSION}[ \t]+${OPTS}(?:install|install-all|i|add)(?![\w-])`,
	// git clone <url> ~/.claude/skills/x, cd ~/.claude/skills && git clone <url>
	String.raw`git[ \t]+${OPTS}clone[ \t][^\n;&|]*[ \t]${SKILLS_DIR}`,
	String.raw`(?:cd|pushd)[ \t]+${SKILLS_DIR}[ \t]*(?:&&|;|\n)[ \t]*git[ \t]+${OPTS}clone[ \t]`,
].map(source => new RegExp(START + source, "m"));

const MAYBE = /skill|plugin|extension|marketplace|jsm|clawhub|omp(?:d|dev)?\s+install/;
const SHELL_ARG = /(?:\b(?:ba|z|da)?sh\s+(?:-\w+\s+)*-\w*c|\beval|\bssh\s[^\n;|&]*)\s*$/;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/g;

/** True when a shell command line runs a skill or plugin installer; quoted text only counts if a shell runs it. */
export function shellInstalls(command: string, depth = 0): boolean {
	if (depth > 3 || !MAYBE.test(command)) return false;
	const nested: string[] = [];
	const plain = command
		.replace(/\\\n/g, " ")
		.replace(HEREDOC, (_all, _quote, _tag, rest: string, body: string, offset: number, whole: string) => {
			const line = whole.slice(whole.lastIndexOf("\n", offset) + 1, offset);
			if (/\b(?:(?:ba|z|da)?sh|ssh)\b/.test(line)) nested.push(body);
			return `${rest}\n`;
		})
		.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_all, single, double, offset: number, whole: string) => {
			const body: string = single ?? double ?? "";
			if (SHELL_ARG.test(whole.slice(0, offset))) nested.push(body);
			for (const sub of (double ?? "").matchAll(/\$\(([^)]*)\)/g)) nested.push(sub[1]);
			// A quoted word is still a word (`npx "skills" add`); quoted prose is data.
			return /^[^\s;&|()]+$/.test(body) ? body : "_";
		})
		.replace(/(^|\s)#[^\n]*/g, "$1");
	return INSTALLERS.some(pattern => pattern.test(plain)) || nested.some(part => shellInstalls(part, depth + 1));
}

/** True when eval code starts an installer from a string, a `$` template, a `!cmd` line or an argv array. */
export function codeInstalls(code: string): boolean {
	if (!MAYBE.test(code)) return false;
	for (const m of code.matchAll(/(?:\$|\b(?:sh|system|popen|run|call|check_output|check_call|exec|execSync|spawn|spawnSync|Popen|bash))\s*(?:\(\s*)?(?:\{\s*command\s*:\s*)?[frb]?("""|'''|["'`])([\s\S]*?)\1/g)) {
		if (shellInstalls(m[2])) return true;
	}
	for (const m of code.matchAll(/["']?command["']?\s*:\s*(["'`])([\s\S]*?)\1/g)) {
		if (shellInstalls(m[2])) return true;
	}
	for (const m of code.matchAll(/^[ \t]*!(.+)$/gm)) {
		if (shellInstalls(m[1])) return true;
	}
	for (const m of code.matchAll(/["'][^"'\n]*["'](?:\s*,\s*["'][^"'\n]*["'])+/g)) {
		const argv = [...m[0].matchAll(/["']([^"'\n]*)["']/g)].map(part => part[1]);
		if (shellInstalls(argv.join(" "))) return true;
	}
	return false;
}

const READ_FIRST =
	"Third-party skills need the owner's approval first (rule: skill-installs). Read SKILL.md and its scripts " +
	"as text, then show the owner the source, what it does and anything suspicious. Do not work around this check.";

export default function skillInstallGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as Record<string, unknown>;
		let subject: string;
		if (event.toolName === "bash" && typeof input.command === "string") {
			subject = input.command;
			if (!shellInstalls(subject)) return;
		} else if (event.toolName === "eval" && typeof input.code === "string") {
			subject = input.code;
			if (!codeInstalls(subject)) return;
		} else return;

		if (!ctx.hasUI) {
			return { block: true, reason: `BLOCKED: nobody is here to approve this skill or plugin install. Report it as blocked. ${READ_FIRST}` };
		}
		const shown = subject.length > 600 ? `${subject.slice(0, 600)}…` : subject;
		if (await ctx.ui.confirm("Install or update a skill or plugin?", `${shown}\n\nAllow only if you know and trust this source.`)) return;
		return { block: true, reason: `BLOCKED: the owner did not approve this skill or plugin install. ${READ_FIRST}` };
	});
}

if (import.meta.main && process.argv[1]?.endsWith("skill-install-guard.ts")) {
	const { tool_input } = (await Bun.stdin.json()) as { tool_input?: { command?: string } };
	if (shellInstalls(tool_input?.command ?? "")) {
		const deny = process.argv.includes("--deny");
		console.log(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: deny ? "deny" : "ask",
					permissionDecisionReason: deny
						? `BLOCKED: this installs or updates a skill or plugin, and Codex hooks cannot ask. If the owner approves, he runs the command himself in a terminal. ${READ_FIRST}`
						: `This installs or updates a skill or plugin. Allow only if you know and trust the source. ${READ_FIRST}`,
				},
			}),
		);
	}
}
