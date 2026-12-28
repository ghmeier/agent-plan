from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from functools import cached_property

FAILURE_LINES = 40
CHECK_TIMEOUT_SECONDS = 480
TITLE_PATTERN = re.compile(r"^(?![a-z]+(\([^)]*\))?: )[A-Z]\S.*[^.\s]$")
VERIFY_LINE_PATTERN = re.compile(r"^- verify: .*$", re.MULTILINE)


class ShipError(Exception):
    pass


def say(message: str) -> None:
    sys.stdout.write(f"{message}\n")


def run(
    *command: str, env: dict[str, str] | None = None, timeout: int | None = None
) -> subprocess.CompletedProcess[str]:
    process = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env={**os.environ, **(env or {})},
        start_new_session=True,
    )
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as error:
        os.killpg(process.pid, signal.SIGKILL)
        error.output, _ = process.communicate()
        raise
    return subprocess.CompletedProcess(command, process.returncode, output)


def git(*args: str, env: dict[str, str] | None = None) -> str:
    result = run("git", *args, env=env)
    if result.returncode != 0:
        raise ShipError(f"git {' '.join(args)} failed:\n{result.stdout.strip()}")
    return result.stdout.strip()


def git_succeeds(*args: str) -> bool:
    return run("git", *args).returncode == 0


@dataclass(frozen=True)
class VerifyRecord:
    @property
    def path(self) -> pathlib.Path:
        return pathlib.Path(git("rev-parse", "--git-path", "ship-verify.json"))

    def working_tree(self) -> str:
        with tempfile.TemporaryDirectory() as directory:
            env = {"GIT_INDEX_FILE": f"{directory}/index"}
            shutil.copy(git("rev-parse", "--git-path", "index"), env["GIT_INDEX_FILE"])
            git("add", "--all", env=env)
            return git("write-tree", env=env)

    def load(self) -> dict[str, str]:
        return json.loads(self.path.read_text()) if self.path.exists() else {}

    def save(self, outcome: str, merge_base: str) -> None:
        record = {
            "tree": self.working_tree(),
            "merge_base": merge_base,
            "outcome": outcome,
        }
        self.path.write_text(json.dumps(record))

    def already_passed(self, merge_base: str) -> bool:
        return self.load() == {
            "tree": self.working_tree(),
            "merge_base": merge_base,
            "outcome": "passed",
        }

    def outcome_for_head(self) -> str:
        record = self.load()
        if not record:
            return "not run"
        if record["tree"] != git("rev-parse", "HEAD^{tree}"):
            return "not run on the pushed code"
        return record["outcome"]


@dataclass
class Verification:
    requested_base: str | None = None
    ran: list[str] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)

    @cached_property
    def base(self) -> str:
        if self.requested_base:
            return self.requested_base
        try:
            pull_request = PullRequest.latest_for(git("branch", "--show-current"))
        except ShipError as error:
            say(f"{error}\nComparing with main.")
            return "main"
        if pull_request and pull_request.state == "OPEN":
            return pull_request.baseRefName
        return "main"

    @cached_property
    def merge_base(self) -> str:
        return git("merge-base", f"origin/{self.base}", "HEAD")

    @cached_property
    def changed(self) -> list[str]:
        tracked = git("diff", "--name-only", "--diff-filter=d", self.merge_base)
        untracked = git("ls-files", "--others", "--exclude-standard")
        return sorted({*tracked.splitlines(), *untracked.splitlines()})

    def changed_matching(self, pattern: str) -> list[str]:
        return [path for path in self.changed if re.search(pattern, path)]

    @cached_property
    def runs_full_suite(self) -> bool:
        return bool(
            self.changed_matching(
                r"^(src|plugins)/|^scripts/.*\.ts$|^test/(?!.*\.test\.ts$)"
                r"|^(package\.json|bun\.lock|bunfig\.toml|tsconfig\.json)$"
            )
        )

    def check(self, name: str, *command: str) -> None:
        self.ran.append(name)
        try:
            result = run(*command, timeout=CHECK_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired as error:
            self.fail(
                name,
                f"{error.output}\nStopped after {CHECK_TIMEOUT_SECONDS} seconds.",
            )
            return
        if result.returncode != 0:
            self.fail(name, result.stdout)

    def fail(self, name: str, output: str) -> None:
        self.failed.append(name)
        tail = "\n".join(output.strip().splitlines()[-FAILURE_LINES:])
        say(f"--- {name} failed\n{tail}\n")

    def check_formatting(self) -> None:
        if files := self.changed_matching(r"\.([jt]sx?|[cm]js|jsonc?|css)$"):
            self.check(
                "biome",
                *("bunx", "biome", "check", "--write", "--files-ignore-unknown=true"),
                *("--no-errors-on-unmatched", *files),
            )

    def check_types(self) -> None:
        if self.changed_matching(r"\.ts$|^(tsconfig\.json|package\.json|bun\.lock)$"):
            self.check("tsc", "bun", "run", "typecheck")

    def check_tests(self) -> None:
        if self.runs_full_suite:
            self.check("tests", "bun", "run", "test")
        elif files := self.changed_matching(r"^test/.*\.test\.ts$"):
            self.check(
                "tests",
                *("bun", "test", f"--max-concurrency={os.cpu_count()}", *files),
            )
        if self.changed_matching(r"^(package\.json|bun\.lock|scripts/build\.ts)$"):
            self.check("tests on node", "bun", "run", "test:dist")

    def check_plugin(self) -> None:
        if self.changed_matching(r"^(plugins|\.claude-plugin)/"):
            self.check("plugin", "claude", "plugin", "validate", ".")

    def check_workflows(self) -> None:
        if self.changed_matching(r"^\.github/workflows/"):
            self.check("actions lock", "gh", "actions-lock", "--verify-local")

    def execute(self) -> bool:
        if VerifyRecord().already_passed(self.merge_base):
            say("verify: already passed on this code")
            return True
        self.check_formatting()
        self.check_types()
        self.check_tests()
        self.check_plugin()
        self.check_workflows()
        if self.failed:
            VerifyRecord().save(f"failed ({', '.join(self.failed)})", self.merge_base)
            say(f"verify: failed ({', '.join(self.failed)})")
            return False
        VerifyRecord().save("passed", self.merge_base)
        say(f"verify: passed ({', '.join(self.ran) or 'nothing to check'})")
        if git("status", "--porcelain"):
            say("There are uncommitted changes, which may include fixes verify made.")
        return True


@dataclass(frozen=True)
class PullRequest:
    number: int
    state: str
    url: str
    body: str
    baseRefName: str

    @classmethod
    def latest_for(cls, branch: str) -> PullRequest | None:
        fields = "number,state,url,body,baseRefName"
        result = subprocess.run(
            ["gh", "pr", "list", "--head", branch, "--state", "all", "--json", fields],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            raise ShipError(f"Could not look up the PR: {result.stderr.strip()}")
        found = [cls(**pull_request) for pull_request in json.loads(result.stdout)]
        return max(found, key=lambda pull_request: pull_request.number, default=None)

    def record_verify_outcome(self, outcome: str) -> None:
        line = f"- verify: {outcome}"
        body = VERIFY_LINE_PATTERN.sub(line, self.body.replace("\r\n", "\n"), count=1)
        if line in body and body != self.body.replace("\r\n", "\n"):
            result = run(
                *("gh", "api", "-X", "PATCH", "--silent"),
                *(
                    f"repos/{{owner}}/{{repo}}/pulls/{self.number}",
                    "-f",
                    f"body={body}",
                ),
            )
            if result.returncode != 0:
                say(
                    f"Could not update the verify line on the PR: {result.stdout.strip()}"
                )


@dataclass(frozen=True)
class Push:
    @cached_property
    def branch(self) -> str:
        branch = git("branch", "--show-current")
        if branch in ("", "main"):
            raise ShipError("Refusing to push main or a detached HEAD.")
        return branch

    @cached_property
    def pull_request(self) -> PullRequest | None:
        return PullRequest.latest_for(self.branch)

    @cached_property
    def verify_outcome(self) -> str:
        return VerifyRecord().outcome_for_head()

    @property
    def remote(self) -> str:
        return f"refs/remotes/origin/{self.branch}"

    def replay_onto_remote(self) -> None:
        if not git("ls-remote", "--heads", "origin", f"refs/heads/{self.branch}"):
            return
        git("fetch", "--quiet", "origin", f"+refs/heads/{self.branch}:{self.remote}")
        if git_succeeds("merge-base", "--is-ancestor", self.remote, "HEAD"):
            return
        if git("status", "--porcelain", "--untracked-files=no"):
            raise ShipError(
                f"origin/{self.branch} has commits you lack. Commit your changes, then retry."
            )
        fork_point = run("git", "merge-base", "--fork-point", self.remote, "HEAD")
        if fork_point.returncode != 0:
            raise ShipError(
                f"origin/{self.branch} was rewritten and the last commit you shared with it is unknown."
            )
        if not git_succeeds("rebase", "--onto", self.remote, fork_point.stdout.strip()):
            conflicts = git("diff", "--name-only", "--diff-filter=U")
            git("rebase", "--abort")
            raise ShipError(
                f"Your commits conflict with origin/{self.branch} in:\n{conflicts}\nNothing was changed."
            )
        say(f"Replayed your commits onto the updated origin/{self.branch}.")

    def execute(self) -> None:
        if self.pull_request and self.pull_request.state == "MERGED":
            raise ShipError(
                f"{self.pull_request.url} already merged. Start a new branch from origin/main."
            )
        self.replay_onto_remote()
        git(
            "push",
            "--quiet",
            "--set-upstream",
            "origin",
            f"HEAD:refs/heads/{self.branch}",
        )
        warning = "" if self.verify_outcome == "passed" else "Warning: "
        say(f"Pushed {self.branch}. {warning}verify: {self.verify_outcome}")
        if self.pull_request and self.pull_request.state == "OPEN":
            self.pull_request.record_verify_outcome(self.verify_outcome)


@dataclass(frozen=True)
class OpenPullRequest:
    title: str
    notes: str
    base: str
    push: Push = field(default_factory=Push)

    def body(self) -> str:
        return f"{self.notes.strip()}\n\n- verify: {self.push.verify_outcome}\n"

    def execute(self) -> None:
        if not TITLE_PATTERN.match(self.title):
            raise ShipError(
                "Title must be a plain sentence that starts with a capital letter, "
                "has no type prefix and no final period."
            )
        self.push.execute()
        existing = self.push.pull_request
        if existing and existing.state == "OPEN":
            say(f"PR already open: {existing.url}")
            return
        with tempfile.NamedTemporaryFile("w", suffix=".md") as body_file:
            body_file.write(self.body())
            body_file.flush()
            result = run(
                *("gh", "pr", "create", "--draft", "--title", self.title),
                *("--base", self.base, "--head", self.push.branch),
                *("--body-file", body_file.name),
            )
        if result.returncode != 0:
            raise ShipError(f"gh pr create failed:\n{result.stdout.strip()}")
        say(result.stdout.strip().splitlines()[-1])


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Verify, push and open pull requests.")
    commands = parser.add_subparsers(dest="command", required=True)
    verify = commands.add_parser(
        "verify", help="fix and check what this branch changes"
    )
    verify.add_argument(
        "--base", help="parent branch; defaults to the open PR's base, then main"
    )
    commands.add_parser("push", help="push without overwriting anyone's commits")
    open_pr = commands.add_parser("open-pr", help="push, then open a draft PR")
    open_pr.add_argument("--title", required=True)
    open_pr.add_argument(
        "--notes", required=True, type=pathlib.Path, help="Markdown file"
    )
    open_pr.add_argument(
        "--base", default="main", help="parent branch, for a stacked PR"
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        os.chdir(git("rev-parse", "--show-toplevel"))
        if args.command == "verify":
            return 0 if Verification(args.base).execute() else 1
        if args.command == "push":
            Push().execute()
        else:
            OpenPullRequest(args.title, args.notes.read_text(), args.base).execute()
    except ShipError as error:
        say(f"ship: {error}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
