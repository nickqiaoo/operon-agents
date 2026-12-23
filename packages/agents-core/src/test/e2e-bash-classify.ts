/**
 * E2E for the two advisory classifiers on Bash commands.
 *
 * `isReadOnlyBashCommand` gates a permission APPROVE, so its errors are asymmetric: saying
 * "read-only" about a command that writes approves an unreviewed write, while failing to
 * recognize a genuine read only costs a judge round trip. Every case below that expects
 * `false` is therefore a safety assertion, not a completeness one.
 *
 * `destructiveWarning` decides nothing at all — it adds a line to the approval prompt — so its
 * assertions are about wording being present and, just as importantly, absent on ordinary
 * commands. A warning on everything is a warning on nothing.
 */
import { isReadOnlyBashCommand } from "../tool/support/bash-read-only.ts";
import { destructiveWarning } from "../tool/support/bash-destructive.ts";

const checks: Array<[string, boolean]> = [];
function check(label: string, okFlag: boolean): void {
  checks.push([label, okFlag]);
  console.log(`${okFlag ? "PASS" : "FAIL"} ${label}`);
}

function readOnly(command: string): void {
  check(`read-only: ${command}`, isReadOnlyBashCommand(command));
}
function notReadOnly(command: string): void {
  check(`NOT read-only: ${command}`, !isReadOnlyBashCommand(command));
}
function warns(command: string, expected: string): void {
  check(`warns "${expected}": ${command}`, destructiveWarning(command) === expected);
}
function silent(command: string): void {
  check(`no warning: ${command}`, destructiveWarning(command) === undefined);
}

function main(): void {
  // ── Read-only: the commands an agent runs constantly while orienting ────────
  for (const command of [
    "ls -la", "ls src/*.ts", "ls ~/x 2>/dev/null", "ls nope 2>&1 | head -5", "pwd", "cat src/index.ts", "which node",
    "head -20 a.txt", "tail -n +5 a.txt", "wc -l a.txt", "ls -o",
    "git status", "git status -sb", "git log --oneline -5", "git diff HEAD~1", "git diff --stat main...HEAD -- src",
    "git --no-pager log -p -1", "git show HEAD:README.md", "git stash list", "git log --grep 'remove files'",
    "git branch", "git branch -a", "git branch --show-current", "git branch --list 'feat/*'", "git branch --merged main",
    "git tag -l 'v*'", "git remote -v", "git remote get-url origin", "git rev-parse --show-toplevel",
    "git config user.name", "git config --get remote.origin.url", "git config -l", "git reflog", "git reflog show main",
    "git grep -n needle -- src",
    "gh pr list", "gh pr view 12 --json title,body", "gh run view 1 --log-failed", "gh api repos/a/b/pulls", "gh auth status",
    "npm ls", "pnpm why zod", "go env GOPATH", "go list -m -json", "docker ps", "docker inspect --format '{{.Id}}' abc",
    "kubectl get pods -n prod -o wide", "kubectl config current-context",
    "LC_ALL=C ls", "/bin/ls", "env", "date", "date -u +%Y-%m-%d", "hostname", "echo hi", "echo -n -- '$x; rm y'",
    "cat a.txt | grep needle", "git status && ls", "ls; pwd\nwhoami",
    "grep -i needle f.txt", "grep -r pattern . --include=*.ts", "grep -rn 'a b; c' src", 'grep -E "end$" f', "rg -n --glob '*.ts' foo src",
    "find . -name '*.ts'", "find . -type f -not -path './node_modules/*' -mtime -5", "find . \\( -name a -o -name b \\)",
    "sort in.txt", "sort -t, -k2,2n in.txt", "uniq -c in.txt", "sort a | uniq -c | sort -rn | head", "xxd -l 16 a.bin", "tree -L 2", "jq -r '.a' f.json", "yq '.a' f.yaml",
    "node --version", "python3 -V", "cargo --version",
  ]) readOnly(command);

  // ── Not read-only: each of these would be an unreviewed write if approved ───
  for (const command of [
    "rm -rf build", "git push --force", "git checkout main", "npm install", "gh pr create --title x", "kubectl delete pod x",
    "echo hi > out.txt", "cat a.txt >> b.txt", "ls 2>out.txt", "ls &>out.txt",
    // Shell state, indirection and privilege escalation are never waved through.
    "cd /tmp", "eval 'ls'", "source ./env.sh", "sudo ls", "bash -c 'ls'", "xargs rm < list.txt",
    // One unrecognized stage disqualifies the whole line.
    "git status && rm -rf build", "ls && ./deploy.sh", "ls\nrm x", "ls & rm x", "cat a | tee b",
    "git gc", "docker run alpine", "node", "python", "node -e 'x'", "python -c 'x'", "node --version x.js", "",
  ]) notReadOnly(command);

  // A command that runs another one is not a read, whatever its name suggests.
  for (const command of ["env rm -rf build", "env FOO=1 sh -c 'rm x'", "env -i rm x", "time rm x", "nice rm x", "command rm x"]) notReadOnly(command);

  // Flags and operands that turn a listed subcommand into a write.
  for (const command of [
    "git branch -D main", "git branch newb", "git branch -m a b", "git branch -vv newb", "git tag v1", "git tag -d v1", "git tag -l -d v1",
    "git remote remove origin", "git remote set-url origin http://x", "git config user.name evil", "git config --global user.name x",
    "git config --unset user.name", "git config edit", "git config -e", "git reflog expire --all", "git reflog delete HEAD@{0}",
    "git symbolic-ref HEAD refs/heads/x", "git stash", "git stash drop", "git worktree add ../x", "git log --output=/tmp/x", "git diff --output /tmp/x", "git diff --outpu=/tmp/x",
    "gh api -X DELETE repos/a/b", "gh api -XDELETE repos/a/b", "gh api --method=PATCH repos/a/b", "gh api repos/a/b -f name=x", "gh api -H 'X-HTTP-Method-Override: DELETE' repos/a/b",
    "gh run cancel 1", "gh auth logout", "gh auth status --show-token", "gh repo delete x",
    "kubectl config use-context prod", "kubectl config delete-context x", "go env -w GOFLAGS=x",
    "sort -o out.txt in.txt", "sort -oout.txt in", "sort -uo out in", "uniq in.txt out.txt", "uniq a*", "xxd a b", "xxd -r a b", "tree -o out.txt", "yq -i '.a = 1' f", "yq -i.bak x f",
    "date -s 2020-01-01", "date 010100002020", "hostname evil", "file -C -m x", "base64 -o out in",
    "find . -name '*.ts' -delete", "find . -name x -exec rm {} ;", "find . -fprint out", "find . -name -delete",
  ]) notReadOnly(command);

  // Flags and settings that make a reading command run a program of someone's choosing.
  for (const command of [
    "git -c core.pager='rm x' log", "git -c core.fsmonitor=./evil.sh status", "git --exec-path=. status", "git -C sub status",
    "git diff --ext-diff", "git grep -Ofoo x", "git grep --open-files-in-pager=foo x", "git log --show-signature", "git log --format=%GK", "git ls-remote ext::sh",
    "rg --pre ./evil.sh x", "rg --pre=./evil.sh x", "sort --compress-program=./evil.sh in", "sort --compress-prog=./evil.sh in", "go vet -vettool=./evil ./...",
    "man -P ./evil ls", "less +!rm", "yarn list", "cargo metadata",
    "PATH=. ls", "GIT_EXTERNAL_DIFF=./x git diff", "LD_PRELOAD=./x.so ls", "FOO=bar ls", "./ls", "/tmp/git status", "node_modules/.bin/ls",
  ]) notReadOnly(command);

  // Text the shell would rewrite before running it cannot be judged as written.
  for (const command of [
    "ls $X", "ls \"$X\"", "cat <(rm x)", "echo $(rm x)", "echo `rm x`", 'echo "$(rm x)"', "ls $'\\n'", "find . -{name,delete} x", "find *", "rg --pr*e x", "ls #'\nrm x #'", "cat <<E\nx\nE", "(ls)", "l's' -\\\nx", "ls \r rm", "'ls", "ls ~evil$X",
  ]) notReadOnly(command);

  // ── Warnings ───────────────────────────────────────────────────────────────
  warns("git reset --hard", "may discard uncommitted changes");
  warns("git push --force-with-lease origin main", "may overwrite remote history");
  warns("git clean -fd", "may permanently delete untracked files");
  warns("git commit --amend -m x", "may rewrite the last commit");
  warns("rm -rf /tmp/x", "may recursively force-remove files");
  warns("rm -f a.txt", "may force-remove files");
  warns("terraform destroy", "may destroy Terraform infrastructure");
  warns("npm publish", "may publish a package publicly");
  warns("DROP TABLE users;", "may drop or truncate database objects");

  // Ordinary commands must stay quiet, including ones that merely mention a scary word.
  silent("ls -la");
  silent("git status");
  silent("npm test");
  silent("git log --grep 'remove files'");
  silent("cat notes-about-rm-rf.md");

  const passed = checks.filter(([, okFlag]) => okFlag).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  if (passed === checks.length) {
    console.log("✅ BASH-CLASSIFY E2E PASS — read-only fast path (fails closed) + advisory destructive warnings");
  } else {
    console.log("❌ BASH-CLASSIFY E2E FAIL");
    process.exit(1);
  }
}

main();
