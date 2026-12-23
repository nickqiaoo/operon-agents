/**
 * Recognizes shell commands that cannot change anything, so the permission chain can approve
 * them without asking the user or paying for a model judge.
 *
 * `git status`, `ls`, `cat`, `grep` are most of what an agent runs while orienting itself, and
 * the answer about them never varies. A `true` here is a FINAL approval — nothing reviews the
 * command afterwards — so the whole module works by recognition: a command name, a subcommand
 * and every single flag must be listed, and the shell syntax must be the plain subset the lexer
 * below understands. Anything else answers false and goes to the judge or the user, which is
 * the only cost of an entry being missing.
 *
 * That is why there is no list of dangerous things anywhere in this file. Such a list is always
 * one entry short: `env rm -rf x`, `git branch -D x`, `sort -oFILE` and `rg --pre ./x` all got
 * through when flags were checked against known-bad ones instead of known-good ones.
 *
 * Before adding an entry, check the tool's manual for the flag: does any form of it write a
 * file, run a program, or change remote state? Tools that execute code the REPOSITORY supplies
 * (yarn's `yarnPath`, cargo's `build.rustc`) do not belong here under any subcommand. Git is the
 * accepted exception: settings that run programs live in `.git/config`, which a clone does not
 * carry and which writes to are asked about separately.
 */
import { SAFE_ENV_VARS } from "./bash-rule-match.ts";

/**
 * The flags a command may be given, as a space-separated list:
 *   `--all`     a long flag without a value        `-al`   short flags without a value
 *   `--sort:`   takes a value (`=v` or next word)  `-kt:`  short flags taking a value
 *   `--color?`  value only when attached with `=`  `-u?`   value only when attached
 *   `--merged*` takes the next word when there is one
 */
interface CommandSpec {
  readonly flags: string;
  /** Flags spelled as one dash and a word (`find -name`), whose values read as operands. */
  readonly words?: string;
  /** Accept `-5` as a count. */
  readonly count?: boolean;
  /** The most operands allowed; for commands where one more would be written to. */
  readonly operands?: number;
  /** What the flag list cannot express. */
  readonly accept?: (parsed: ParsedArgs) => boolean;
}

interface ParsedArgs {
  readonly operands: readonly string[];
  /** Flag spelling → its value (`""` when it has none). */
  readonly flags: ReadonlyMap<string, string>;
}

const HASHES = "-bcqstz -a: --algorithm: --binary --check --quiet --status --text";
const GREP =
  "-abcEFGHhIiLlnoPqRrsTUvwxZz -ABCdefm: --after-context: --before-context: --context: --max-count: --regexp: --file: --include: --exclude: --exclude-dir: --extended-regexp --fixed-strings --perl-regexp --basic-regexp --ignore-case --invert-match --word-regexp --line-regexp --count --files-with-matches --files-without-match --only-matching --quiet --silent --no-messages --with-filename --no-filename --line-number --null --text --recursive --color? --colour? --binary-files: --help --version";

const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  ls: { flags: "-1aAbBcCdFfgGhHiklLmnopqQrRsStuUvxXZ@ --all --almost-all --classify? --color? --directory --full-time --group-directories-first --human-readable --inode --recursive --reverse --size --sort: --time: --time-style: --help --version" },
  pwd: { flags: "-LP" },
  cat: { flags: "-AbeEnstTuv --number --number-nonblank --show-all --show-ends --show-tabs --squeeze-blank" },
  head: { flags: "-qvz -nc: --lines: --bytes: --quiet --verbose", count: true },
  // No -f/--follow: it never returns.
  tail: { flags: "-qrvz -nc: --lines: --bytes: --quiet --verbose", count: true },
  wc: { flags: "-clLmw --bytes --chars --lines --max-line-length --words" },
  stat: { flags: "-FLlnqrsx -cft: --dereference --file-system --format: --printf: --terse" },
  du: { flags: "-abcDhHkLmPsSx0 -BdIt: --all --apparent-size --bytes --exclude: --human-readable --max-depth: --summarize --total" },
  df: { flags: "-ahHiklmPT -Btx: --all --human-readable --inodes --local --print-type --total --type:" },
  file: { flags: "-bhikLNnrs0 -F: --brief --dereference --mime --mime-encoding --mime-type --no-dereference" },
  basename: { flags: "-az -s: --multiple --suffix:" },
  dirname: { flags: "-z" },
  realpath: { flags: "-eLmPqsz --canonicalize-existing --canonicalize-missing --no-symlinks --quiet --relative-base: --relative-to:" },
  readlink: { flags: "-efmnqsvz --canonicalize --canonicalize-existing --canonicalize-missing --no-newline" },
  which: { flags: "-as --all" },
  type: { flags: "-afpPt" },
  whoami: { flags: "" },
  id: { flags: "-agGnpruz --group --groups --name --real --user" },
  uname: { flags: "-aimnoprsv --all --machine --kernel-name --kernel-release --operating-system" },
  uptime: { flags: "-ps --pretty --since" },
  // An operand renames the machine.
  hostname: { flags: "-AdfiIs --fqdn --ip-address --long --short", operands: 0 },
  // An operand that is not a `+FORMAT` sets the clock.
  date: {
    flags: "-jRu -dr: --date: --iso-8601? --reference: --rfc-3339: --rfc-email --universal --utc",
    accept: ({ operands }) => operands.every((operand) => operand.startsWith("+")),
  },
  // An operand is a program for `env` to run.
  env: { flags: "-0 --null", operands: 0 },
  printenv: { flags: "-0 --null" },
  ps: { flags: "-AaCcEefHhjLlMmNrSTvwXxy -GgkOopqstUu: --cols: --forest --format: --headers --no-headers --pid: --ppid: --sort: --user:" },
  grep: { flags: GREP, count: true },
  egrep: { flags: GREP, count: true },
  fgrep: { flags: GREP, count: true },
  rg: {
    flags:
      "-0acFHhiILlNnoPpqSsUuvwx. -ABCdEefgjMmrTt: --after-context: --before-context: --case-sensitive --color: --column --context: --count --count-matches --crlf --encoding: --file: --files --files-with-matches --files-without-match --fixed-strings --follow --glob: --glob-case-insensitive --heading --hidden --iglob: --ignore-case --invert-match --json --line-number --line-regexp --max-columns: --max-count: --max-depth: --max-filesize: --multiline --multiline-dotall --no-config --no-filename --no-heading --no-ignore --no-ignore-vcs --no-line-number --no-messages --null --only-matching --passthru --pcre2 --pretty --quiet --regexp: --replace: --smart-case --sort: --sortr: --stats --text --threads: --trim --type: --type-list --type-not: --unrestricted --vimgrep --with-filename --word-regexp --help --version",
  },
  find: {
    flags: "",
    words:
      "-H -L -P -E -a -amin -and -anewer -atime -cmin -cnewer -ctime -d -daystart -depth -empty -executable -false -follow -group -gid -iname -inum -ipath -iregex -iwholename -links -ls -lname -maxdepth -mindepth -mmin -mount -mtime -name -newer -newermt -nogroup -not -nouser -o -or -path -perm -print -print0 -printf -prune -quit -readable -regex -regextype -samefile -size -true -type -uid -user -wholename -writable -xdev -xtype",
    count: true,
  },
  diff: { flags: "-abBcdeEiNnpqrsTtuwy -CIUWx: --brief --color? --context? --exclude: --ignore-all-space --ignore-blank-lines --ignore-case --ignore-space-change --minimal --new-file --recursive --report-identical-files --side-by-side --strip-trailing-cr --suppress-common-lines --text --unified? --width:" },
  cmp: { flags: "-bls -in: --bytes: --print-bytes --quiet --silent --verbose" },
  sort: { flags: "-bcCdfghiMmnRrsuVz -kt: --check? --dictionary-order --field-separator: --general-numeric-sort --human-numeric-sort --ignore-case --ignore-leading-blanks --key: --month-sort --numeric-sort --random-sort --reverse --sort: --stable --unique --version-sort --zero-terminated" },
  // The second operand is the output file.
  uniq: { flags: "-cdDiuz -fsw: --check-chars: --count --ignore-case --repeated --skip-chars: --skip-fields: --unique", operands: 1 },
  xxd: { flags: "-abeEipu -cglos:", operands: 1 },
  cut: { flags: "-nsz -bcdf: --bytes: --characters: --complement --delimiter: --fields: --only-delimited --output-delimiter:" },
  tr: { flags: "-cCdstu --complement --delete --squeeze-repeats --truncate-set1" },
  nl: { flags: "-p -bdfhilnsvw:" },
  od: { flags: "-abcdDefFhHiIlLoOsvxX -AjNStw: --address-radix: --format: --read-bytes: --skip-bytes:" },
  strings: { flags: "-af -ent: --all --bytes: --encoding: --radix:" },
  base64: { flags: "-dD -bw: --decode --wrap:" },
  md5sum: { flags: HASHES },
  sha1sum: { flags: HASHES },
  sha256sum: { flags: HASHES },
  shasum: { flags: HASHES },
  jq: { flags: "-0aCcejMnRrSs -f: --arg: --argjson: --ascii-output --color-output --compact-output --exit-status --from-file: --indent: --join-output --monochrome-output --null-input --raw-input --raw-output --raw-output0 --slurp --sort-keys --tab" },
  yq: { flags: "-CeMNnPr -Iop: --colors --indent: --input-format: --no-colors --no-doc --null-input --output-format: --prettyPrint --unwrapScalar?" },
  column: { flags: "-entx -cNos: --separator: --table --table-columns:" },
  // No -o, and no -R, which writes a 00Tree.html into every directory it stops at.
  tree: { flags: "-ACDFJNQSUXacdfghilnpqrstuvx -ILP: --charset: --dirsfirst --du --filelimit: --gitignore --inodes --noreport --prune --si --sort: --timefmt:" },
  seq: { flags: "-w -fs: --equal-width --format: --separator:" },
  sleep: { flags: "" },
  true: { flags: "" },
  false: { flags: "" },
};

const GIT_DIFF =
  "-abpRsuwWz -B? -C? -G: -M? -S: -U: --abbrev? --binary --cached --check --color? --color-words? --compact-summary --diff-algorithm: --diff-filter: --dirstat? --exit-code --find-copies? --find-renames? --full-index --function-context --histogram --ignore-all-space --ignore-blank-lines --ignore-space-at-eol --ignore-space-change --inter-hunk-context: --merge-base --minimal --name-only --name-status --no-color --no-ext-diff --no-patch --no-prefix --no-renames --no-textconv --numstat --patch --patch-with-stat --patience --pickaxe-all --pickaxe-regex --quiet --raw --relative? --shortstat --staged --stat? --submodule? --summary --text --unified: --word-diff? --word-diff-regex:";
const GIT_LOG =
  `${GIT_DIFF} -cEFgim -L: -n: --abbrev-commit --after: --all --all-match --ancestry-path --author: --author-date-order --before: --boundary --branches? --cherry --cherry-mark --cherry-pick --committer: --count --date: --date-order --decorate? --extended-regexp --first-parent --fixed-strings --follow --format: --full-history --graph --grep: --invert-grep --left-right --max-count: --merges --no-abbrev-commit --no-decorate --no-merges --no-notes --no-walk? --oneline --parents --pretty? --reflog --regexp-ignore-case --remotes? --reverse --simplify-by-decoration --since: --skip: --source --tags? --topo-order --until: --walk-reflogs`;
const GIT_REF_LIST =
  "-i --color? --column? --contains* --format: --ignore-case --list --merged* --no-color --no-column --no-contains* --no-merged* --points-at: --sort:";
/** `git branch NAME` and `git tag NAME` create one; with `--list` the name is a pattern. */
const listsRefs = ({ operands, flags }: ParsedArgs): boolean =>
  operands.length === 0 || flags.has("-l") || flags.has("--list");

const GH_LIST = "-R: --repo: --json: -q: --jq: -t: --template: -L: --limit:";
const DOCKER_FORMAT = "-f: --format:";
// No -w/--watch and no -f/--follow: they never return.
const KUBECTL =
  "-Ahp -clLno: --all-containers --all-namespaces --api-version: --client --container: --containers --context: --field-selector: --label-columns: --namespace: --no-headers --output: --previous --recursive --selector: --show-labels --since: --sort-by: --tail: --timestamps --use-protocol-buffers";
const NPM_LIST = "-agl --all --depth: --global --json --long --omit: --parseable";
const PNPM_LIST = "-DgPr --depth: --dev --filter: --global --json --long --only-projects --parseable --prod --recursive";

/** Tools whose read/write split is the subcommand. A two-word entry wins over a one-word one. */
const SUBCOMMANDS: Readonly<Record<string, Readonly<Record<string, CommandSpec>>>> = {
  git: {
    status: { flags: "-bsvz -u? -M? --ahead-behind --branch --column? --find-renames? --ignored? --long --no-ahead-behind --no-renames --porcelain? --short --show-stash --untracked-files? --verbose" },
    log: { flags: GIT_LOG, count: true },
    show: { flags: GIT_LOG, count: true },
    diff: { flags: GIT_DIFF },
    "rev-list": { flags: `${GIT_LOG} --objects`, count: true },
    shortlog: { flags: `${GIT_LOG} --email --group: --numbered --summary -e`, count: true },
    reflog: { flags: GIT_LOG, count: true, operands: 0 },
    "reflog show": { flags: GIT_LOG, count: true },
    "stash list": { flags: GIT_LOG, count: true },
    "stash show": { flags: `${GIT_DIFF} --include-untracked` },
    "worktree list": { flags: "-vz --porcelain --verbose" },
    branch: { flags: `-alrv -a --abbrev? --all --no-abbrev --remotes --show-current --verbose ${GIT_REF_LIST}`, accept: listsRefs },
    tag: { flags: `-l -n? ${GIT_REF_LIST}`, accept: listsRefs },
    remote: { flags: "-v --verbose", operands: 0 },
    "remote get-url": { flags: "--all --push" },
    config: {
      flags: "-lz --bool --get --get-all --get-regexp --global --includes --int --list --local --name-only --null --path --show-origin --show-scope --system --type: --worktree",
      // One name reads a setting and a second word writes it. A word without a dot is one of the
      // newer verbs (`git config edit`), of which only `list` is known to be a read.
      accept: ({ operands, flags }) =>
        operands.length === 0
          || flags.has("--get-regexp")
          || (operands.length === 1 && (operands[0]!.includes(".") || operands[0] === "list")),
    },
    blame: { flags: "-bcefhlMCnpstw -L: --abbrev: --color-by-age --color-lines --date: --first-parent --ignore-rev: --line-porcelain --porcelain --root --show-email --show-name --show-number" },
    describe: { flags: "--abbrev: --all --always --broken? --candidates: --contains --dirty? --exact-match --exclude: --first-parent --long --match: --tags" },
    "rev-parse": { flags: "-q --abbrev-ref? --absolute-git-dir --all --branches? --git-common-dir --git-dir --is-bare-repository --is-inside-git-dir --is-inside-work-tree --is-shallow-repository --not --quiet --remotes? --short? --show-cdup --show-prefix --show-superproject-working-tree --show-toplevel --symbolic --symbolic-full-name --tags? --verify" },
    "ls-files": { flags: "-cdfikmostuvz -x: --abbrev? --cached --deleted --directory --eol --error-unmatch --exclude: --exclude-standard --full-name --ignored --killed --modified --others --stage --unmerged" },
    "ls-tree": { flags: "-dlrtz --abbrev? --format: --full-name --full-tree --long --name-only --name-status" },
    "for-each-ref": { flags: "--contains* --count: --format: --merged* --no-contains* --no-merged* --points-at: --sort:" },
    "merge-base": { flags: "-a --all --fork-point --is-ancestor --octopus" },
    "cat-file": { flags: "-epst" },
    // A second operand repoints the ref.
    "symbolic-ref": { flags: "-q --quiet --short", operands: 1 },
    grep: { flags: "-abcEFGhHiIlLnoPpqrvwWz -ABCefm: --after-context: --all-match --and --before-context: --break --cached --color? --context: --count --extended-regexp --files-with-matches --files-without-match --fixed-strings --function-context --heading --ignore-case --invert-match --line-number --max-count: --max-depth: --name-only --no-color --not --only-matching --or --perl-regexp --quiet --show-function --text --untracked --word-regexp", count: true },
    "count-objects": { flags: "-Hv --human-readable --verbose" },
    "check-ignore": { flags: "-nqvz --no-index --non-matching --quiet --verbose" },
    version: { flags: "--build-options" },
  },
  gh: {
    "pr list": { flags: `${GH_LIST} -aABHlsS: --app: --assignee: --author: --base: --draft -d --head: --label: --search: --state:` },
    "pr view": { flags: `${GH_LIST} -c --comments` },
    "pr diff": { flags: "-R: --repo: --color: --name-only --patch" },
    "pr checks": { flags: `${GH_LIST} --required` },
    "pr status": { flags: `${GH_LIST} -c --conflict-status` },
    "issue list": { flags: `${GH_LIST} -aAlmsS: --app: --assignee: --author: --label: --mention: --milestone: --search: --state:` },
    "issue view": { flags: `${GH_LIST} -c --comments` },
    "issue status": { flags: GH_LIST },
    "repo view": { flags: `${GH_LIST} -b: --branch:` },
    "repo list": { flags: `${GH_LIST} -l: --archived --fork --language: --no-archived --source --topic: --visibility:` },
    "run list": { flags: `${GH_LIST} -abceuws: --all --branch: --commit: --created: --event: --status: --user: --workflow:` },
    "run view": { flags: `${GH_LIST} -v -aj: --attempt: --exit-status --job: --log --log-failed --verbose` },
    "workflow list": { flags: `${GH_LIST} -a --all` },
    "workflow view": { flags: "-R: --repo: -r: --ref: -y --yaml" },
    "release list": { flags: `${GH_LIST} -O: --exclude-drafts --exclude-pre-releases --order:` },
    "release view": { flags: GH_LIST },
    "label list": { flags: `${GH_LIST} -S: --order: --search: --sort:` },
    // Not -t/--show-token, which prints the credential.
    "auth status": { flags: "-a -h: --active --hostname:" },
    status: { flags: "-eo: --exclude: --org:" },
    // Fields (-f, -F, --input) turn the request into a POST, and a header can override the method.
    api: {
      flags: "-i -qtX: --cache: --hostname: --include --jq: --method: --paginate --slurp --template:",
      operands: 1,
      accept: ({ operands, flags }) =>
        operands.length === 1
          && !operands[0]!.includes("://")
          && [flags.get("-X"), flags.get("--method")].every((method) => method === undefined || method.toUpperCase() === "GET"),
    },
  },
  docker: {
    ps: { flags: `-alqs -n: --all --filter: --last: --latest --no-trunc --quiet --size ${DOCKER_FORMAT}` },
    images: { flags: `-aq --all --digests --filter: --no-trunc --quiet ${DOCKER_FORMAT}` },
    logs: { flags: "-t -n: --details --since: --tail: --timestamps --until:" },
    inspect: { flags: `-s --size --type: ${DOCKER_FORMAT}` },
    version: { flags: DOCKER_FORMAT },
    info: { flags: DOCKER_FORMAT },
    port: { flags: "" },
    diff: { flags: "" },
    history: { flags: `-Hq --human --no-trunc --quiet ${DOCKER_FORMAT}` },
    // Without --no-stream it never returns.
    stats: { flags: `-a --all --no-stream --no-trunc ${DOCKER_FORMAT}`, accept: ({ flags }) => flags.has("--no-stream") },
  },
  kubectl: {
    get: { flags: KUBECTL },
    describe: { flags: KUBECTL },
    logs: { flags: KUBECTL },
    explain: { flags: KUBECTL },
    top: { flags: KUBECTL },
    version: { flags: KUBECTL },
    "api-resources": { flags: `${KUBECTL} --api-group: --namespaced? --verbs:` },
    "config view": { flags: "-o: --context: --minify --output:" },
    "config current-context": { flags: "" },
    "config get-contexts": { flags: "-o: --no-headers --output:" },
  },
  npm: {
    ls: { flags: NPM_LIST }, list: { flags: NPM_LIST }, why: { flags: NPM_LIST }, outdated: { flags: NPM_LIST },
    view: { flags: "--json" }, info: { flags: "--json" },
    ping: { flags: "" }, whoami: { flags: "" }, root: { flags: "-g --global" }, prefix: { flags: "-g --global" },
  },
  pnpm: {
    ls: { flags: PNPM_LIST }, list: { flags: PNPM_LIST }, why: { flags: PNPM_LIST }, outdated: { flags: PNPM_LIST },
    root: { flags: "-g --global" }, bin: { flags: "-g --global" },
  },
  go: {
    version: { flags: "", words: "-m -v" },
    env: { flags: "", words: "-json -changed" },
    list: { flags: "", words: "-deps -e -f -find -json -m -test -u -versions" },
    doc: { flags: "", words: "-all -c -short -src -u" },
  },
};

/** The spellings that print a version and exit. Any other argument to these may be a script. */
const VERSION_PROBES: Readonly<Record<string, readonly string[]>> = {
  node: ["--version", "-v"], deno: ["--version", "-V"], bun: ["--version", "-v"],
  python: ["--version", "-V"], python3: ["--version", "-V"],
  ruby: ["--version", "-v"], perl: ["--version", "-v"], php: ["--version", "-v"], java: ["--version", "-version"],
  git: ["--version"], gh: ["--version"], docker: ["--version", "-v"], npm: ["--version", "-v"],
  pnpm: ["--version", "-v"], go: [], cargo: ["--version", "-V"], rustc: ["--version", "-V"],
};

/** Where a path-qualified command is still the system's own; `./ls` is a script named `ls`. */
const SYSTEM_BIN = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/(?=[^/]+$)/;

type FlagKind = "none" | "value" | "attached" | "next";
const FLAG_KINDS: Readonly<Record<string, FlagKind>> = { ":": "value", "?": "attached", "*": "next" };

const compiled = new Map<string, ReadonlyMap<string, FlagKind>>();
function flagTable(flags: string): ReadonlyMap<string, FlagKind> {
  let table = compiled.get(flags);
  if (table === undefined) {
    const entries = new Map<string, FlagKind>();
    for (const token of flags.split(" ")) {
      if (token === "") continue;
      const kind = FLAG_KINDS[token.at(-1)!];
      const spelling = kind === undefined ? token : token.slice(0, -1);
      if (spelling.startsWith("--")) entries.set(spelling, kind ?? "none");
      else for (const letter of spelling.slice(1)) entries.set(`-${letter}`, kind ?? "none");
    }
    compiled.set(flags, (table = entries));
  }
  return table;
}

/** Read arguments against a spec. Undefined as soon as one is not in it. */
function parseArgs(args: readonly string[], spec: CommandSpec): ParsedArgs | undefined {
  const table = flagTable(spec.flags);
  const operands: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // The word after a flag, unless it is itself a flag: if the tool did not take it as a value
    // after all, it would be acted on without having been looked up.
    const takeNext = (): string | undefined => {
      const next = args[i + 1];
      if (next === undefined || (next.startsWith("-") && !/^-\d*$/.test(next))) return undefined;
      i++;
      return next;
    };
    if (arg === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      operands.push(arg);
      continue;
    }
    if (spec.count === true && /^-\d+[A-Za-z]?$/.test(arg)) continue;
    if (spec.words !== undefined) {
      if (!spec.words.split(" ").includes(arg)) return undefined;
      flags.set(arg, "");
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq < 0 ? arg : arg.slice(0, eq);
      const kind = table.get(name);
      if (kind === undefined || (kind === "none" && eq >= 0)) return undefined;
      const value = eq >= 0 ? arg.slice(eq + 1) : kind === "value" || kind === "next" ? takeNext() : undefined;
      if (value === undefined && kind === "value") return undefined;
      flags.set(name, value ?? "");
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const name = `-${arg[at]!}`;
      const kind = table.get(name);
      if (kind === undefined) return undefined;
      if (kind === "none") {
        flags.set(name, "");
        continue;
      }
      const attached = arg.slice(at + 1);
      const value = attached !== "" ? attached : kind === "attached" ? "" : takeNext();
      if (value === undefined) return undefined;
      flags.set(name, value);
      break;
    }
  }
  return { operands, flags };
}

function argsAreReadOnly(args: readonly Word[], spec: CommandSpec): boolean {
  const parsed = parseArgs(args.map((word) => word.text), spec);
  if (parsed === undefined) return false;
  if (spec.operands !== undefined) {
    // An unquoted pattern is as many operands as it matches.
    if (parsed.operands.length > spec.operands || args.some((word) => word.pattern)) return false;
  }
  return spec.accept === undefined || spec.accept(parsed);
}

interface Word {
  readonly text: string;
  /** Holds an unquoted glob or brace list, so the shell may turn it into several words. */
  readonly pattern: boolean;
}

/**
 * Split a command line into its simple commands, each a list of literal words — or undefined if
 * it uses any syntax beyond quoting, `&&` `||` `;` `|` and newlines, patterns, and sending
 * output to /dev/null or another descriptor.
 *
 * What the shell will run has to be knowable from the text, so variables, substitutions,
 * subshells, here-documents, comments and background jobs are all refused.
 */
function lexPlainCommands(source: string): Word[][] | undefined {
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(source)) return undefined;
  const commands: Word[][] = [];
  let command: Word[] = [];
  let word: { text: string; pattern: boolean } | undefined;
  const endWord = (): void => {
    if (word !== undefined) command.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (command.length > 0) commands.push(command);
    command = [];
  };
  const append = (text: string): void => {
    word ??= { text: "", pattern: false };
    word.text += text;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const rest = source.slice(i);
    if (ch === " " || ch === "\t") {
      endWord();
    } else if (ch === "\n" || ch === ";") {
      endCommand();
    } else if (rest.startsWith("&&") || rest.startsWith("||")) {
      endCommand();
      i++;
    } else if (ch === "|" && source[i + 1] !== "&") {
      endCommand();
    } else if (word === undefined && /^[012]?>/.test(rest)) {
      const redirect = /^[012]?>(?:&[012]|>?[ \t]*\/dev\/null)(?=[\s;|&]|$)/.exec(rest);
      if (redirect === null) return undefined;
      i += redirect[0].length - 1;
    } else if (ch === "'") {
      const end = source.indexOf("'", i + 1);
      if (end < 0) return undefined;
      append(source.slice(i + 1, end));
      i = end;
    } else if (ch === '"') {
      append("");
      for (i++; source[i] !== '"'; i++) {
        const inner = source[i];
        const next = source[i + 1];
        if (inner === undefined || inner === "`") return undefined;
        if (inner === "$" && next !== undefined && !/["\s|)/]/.test(next)) return undefined;
        if (inner === "\\" && next !== undefined && '"\\$`\n'.includes(next)) {
          if (next === "\n") return undefined;
          append(next);
          i++;
        } else {
          append(inner);
        }
      }
    } else if (ch === "\\") {
      const next = source[++i];
      if (next === undefined || next === "\n") return undefined;
      append(next);
    } else if (ch === "*" || ch === "?" || ch === "[" || ch === "{") {
      // Whatever a pattern matches keeps the text in front of it. With nothing in front, or only
      // part of a flag's name, a file called `-delete` would become a flag.
      if (word === undefined || word.text === "" || (word.text.startsWith("-") && !word.text.includes("="))) return undefined;
      append(ch);
      word.pattern = true;
    } else if (ch === "~") {
      if (word === undefined && source[i + 1] !== undefined && !/[\s/;|]/.test(source[i + 1]!)) return undefined;
      append(ch);
    } else if (/[$`<>()&!#]/.test(ch) && !(word !== undefined && (ch === "#" || ch === "!"))) {
      if (ch === "!" && /^!\s/.test(rest)) append(ch);
      else return undefined;
    } else {
      append(ch);
    }
  }
  endCommand();
  return commands;
}

function commandIsReadOnly(words: readonly Word[]): boolean {
  let index = 0;
  // Only variables known to be inert: `PATH=`, `LD_PRELOAD=` or `GIT_EXTERNAL_DIFF=` decide what
  // actually runs.
  for (; index < words.length; index++) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words[index]!.text);
    if (assignment === null) break;
    if (!SAFE_ENV_VARS.has(assignment[1]!)) return false;
  }
  const verb = words[index];
  if (verb === undefined || verb.pattern) return false;
  const name = verb.text.replace(SYSTEM_BIN, "");
  let args = words.slice(index + 1);

  if (args.length === 1 && Object.hasOwn(VERSION_PROBES, name) && VERSION_PROBES[name]!.includes(args[0]!.text)) return true;
  // Prints its arguments, whatever they look like.
  if (name === "echo") return true;
  if (Object.hasOwn(COMMANDS, name)) return argsAreReadOnly(args, COMMANDS[name]!);
  if (!Object.hasOwn(SUBCOMMANDS, name)) return false;

  if (name === "git" && args[0]?.text === "--no-pager") args = args.slice(1);
  const specs = SUBCOMMANDS[name]!;
  const first = args[0]?.text;
  if (first === undefined) return false;
  const pair = `${first} ${args[1]?.text ?? ""}`;
  const key = Object.hasOwn(specs, pair) ? pair : first;
  if (!Object.hasOwn(specs, key)) return false;
  // `%G…` and `%(signature…)` make git run the configured signature checker.
  if (name === "git" && args.some((word) => /%[-+ ]?G|signature/.test(word.text))) return false;
  return argsAreReadOnly(args.slice(key === pair ? 2 : 1), specs[key]!);
}

/** True only when every command on the line is recognized, with every flag it was given. */
export function isReadOnlyBashCommand(command: string): boolean {
  const commands = lexPlainCommands(command);
  return commands !== undefined && commands.length > 0 && commands.every(commandIsReadOnly);
}
