/**
 * CI stamp contract — the `publish.yml` stamp step.
 *
 * Regression for the 1.11.3 release (run 51649111485, 2026-12-24): the stamp
 * commit built in CI could not be pushed to `main` (the branch ruleset requires
 * a pull request and `GITHUB_TOKEN` has no bypass), the workflow only warned
 * and went on to publish from the working tree — npm shipped 1.11.3 while
 * `main` stayed on 1.11.2 with the changelog unstamped and the fragments
 * unconsumed. Two contract changes are pinned here:
 *
 * 1. The stamp commit stages the consumed fragments. `bun run release` deletes
 *    them from disk, so a `find … git rm` of surviving files never fires and
 *    the fragments survived inside the orphaned stamp commit; `git add -A`
 *    stages the disk deletions instead.
 * 2. A rejected stamp push fails the run. Publishing a version `main` does not
 *    contain breaks the "main == published" invariant and desynchronizes every
 *    later release; the run must stop so the maintainer reconciles the stamp
 *    through a pull request.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** The body of the `Stamp release (fragments + version)` step. */
function stampStep(): string {
	const workflow = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
	const start = workflow.indexOf("Stamp release (fragments + version)");
	expect(start).toBeGreaterThan(0);
	const next = workflow.indexOf("- name:", start);
	return next === -1 ? workflow.slice(start) : workflow.slice(start, next);
}

describe("publish.yml stamp step", () => {
	test("the stamp commit stages the fragments the CLI deleted from disk", () => {
		const step = stampStep();
		expect(step).toContain("git add -A -- package.json CHANGELOG.md .changesets");
		// Dead code: the CLI already removes the consumed fragments, so a find
		// of surviving ones never matched anything and the deletion was never
		// staged.
		expect(step).not.toContain("git rm");
	});

	test("a rejected stamp push fails the run — npm never ships a version main lacks", () => {
		const step = stampStep();
		const guard = /^(\s*)if ! git push origin HEAD:"\$\{GITHUB_REF_NAME\}"; then\n([\s\S]*?)\n\1fi$/m.exec(step);
		expect(guard).not.toBeNull();
		expect(guard![2]).toContain("exit 1");
		// The old warning-and-continue behavior is the bug: it published from a
		// working tree `main` rejected.
		expect(guard![2]).not.toContain("::warning::");
		expect(guard![2]).toContain("::error::");
	});
});
