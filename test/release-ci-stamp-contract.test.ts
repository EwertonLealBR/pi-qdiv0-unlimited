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
 * 2. (2026-12-25, 1.11.4 cycle — runs 51817991776/51819305729) The stamp lands
 *    on `main` through a `release/stamp-*` pull request the bot opens AND
 *    merges itself via the REST API: the ruleset only admits PR landings and
 *    grants no bypass to `GITHUB_TOKEN`, but the `pull_request` rule needs 0
 *    approving reviews — so a same-run PR merge is the one mechanism that
 *    satisfies both "main contains the version" and "CI stays green" in a
 *    single dispatch. A rejected push to `main` (or a failed PR open/merge)
 *    still fails the run — npm never ships a version `main` lacks.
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

	test("the stamp lands through a release/stamp-* PR the bot opens and merges itself", () => {
		const step = stampStep();
		// The stamp branch is derived from the head sha so parallel runs never
		// collide, and the push targets it — never main directly.
		expect(step).toContain('STAMP_BRANCH="release/stamp-v${STAMPED_VERSION}-${GITHUB_SHA}"');
		expect(step).toContain('git push origin "HEAD:refs/heads/${STAMP_BRANCH}"');
		expect(step).not.toContain('git push origin HEAD:"${GITHUB_REF_NAME}"');
		// The PR is opened with the REST API and merged by the bot in the same
		// run; a failed open/merge is terminal because publishing from a working
		// tree `main` lacks would desync the release invariant.
		expect(step).toContain('gh pr create --head "${STAMP_BRANCH}" --base "${GITHUB_REF_NAME}"');
		expect(step).toContain('gh pr merge "${STAMP_BRANCH}" --merge');
		expect(step).toContain("set -e");
		// A directly-pushed main under the ruleset can only come from an admin
		// bypass, never from CI: no step pushes to the default branch.
		expect(step).not.toContain("git push origin main");
	});

	test("the stamp PR merge failure is terminal — npm never ships a version main lacks", () => {
		const step = stampStep();
		// bash -e (run: | implies -e via the default shell attributes) turns the
		// first failing gh call into a non-zero step: assert the merge call is
		// not softened with `|| true`, `|| :` or guarded if-continues.
		const mergeLine = step.split("\n").find((line) => line.includes('gh pr merge "${STAMP_BRANCH}" --merge'));
		expect(mergeLine).toBeDefined();
		expect(mergeLine).not.toMatch(/\|\| (true|:)/);
		expect(step).not.toContain("::warning::");
		// The error annotations name both failure modes (open, merge); operands
		// kept close to the workflow text so drift between them fails the pin.
		expect(step).toContain("::error::no se pudo abrir el PR de sello");
		expect(step).toContain("::error::no se pudo mergear el PR de sello");
		expect(step).toContain("::error::el PR de sello");
	});
});
