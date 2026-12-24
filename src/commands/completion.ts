import { appendFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { AgentPlanError } from "../lib/errors";
import { success } from "../lib/output";

type SupportedShell = "bash" | "zsh" | "fish";
const SUPPORTED_SHELLS: SupportedShell[] = ["bash", "zsh", "fish"];

function bashScript(): string {
  return `
# apl shell completion for bash
_apl_completions() {
  local cur prev words cword
  if type _init_completion &>/dev/null; then
    _init_completion 2>/dev/null
  else
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
  fi

  local subcommands="setup init new add commit sync pull share status log show ls search diff types link unlink links set completion"

  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=($(compgen -W "$subcommands" -- "$cur"))
    return
  fi

  local subcmd="\${COMP_WORDS[1]}"
  case "$subcmd" in
    show)
      case "$prev" in
        --at) COMPREPLY=($(compgen -W "$(apl __complete versions 2>/dev/null)" -- "$cur")) ;;
        --branch) COMPREPLY=($(compgen -W "$(apl __complete branches 2>/dev/null)" -- "$cur")) ;;
        --section) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--at --branch --raw --json --outline --section" -- "$cur"))
          else
            COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    log)
      case "$prev" in
        -m|--message|-n|--limit|--since) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "-m --message -n --limit --since --json" -- "$cur"))
          else
            COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    diff)
      if [[ "$cur" == -* ]]; then
        COMPREPLY=($(compgen -W "--json" -- "$cur"))
      else
        COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
      fi
      ;;
    ls)
      case "$prev" in
        --status) COMPREPLY=($(compgen -W "$(apl __complete statuses 2>/dev/null)" -- "$cur")) ;;
        --tag)    COMPREPLY=($(compgen -W "$(apl __complete tags 2>/dev/null)" -- "$cur")) ;;
        --type)   COMPREPLY=($(compgen -W "$(apl __complete types 2>/dev/null)" -- "$cur")) ;;
        --branch) COMPREPLY=($(compgen -W "$(apl __complete branches 2>/dev/null)" -- "$cur")) ;;
        --limit)  ;;
        *)        COMPREPLY=($(compgen -W "--json --short --type --status --tag --branch --limit" -- "$cur")) ;;
      esac
      ;;
    link|unlink)
      case "$prev" in
        --branch) COMPREPLY=($(compgen -W "$(apl __complete branches 2>/dev/null)" -- "$cur")) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--branch" -- "$cur"))
          else
            COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    links)
      case "$prev" in
        --branch) COMPREPLY=($(compgen -W "$(apl __complete branches 2>/dev/null)" -- "$cur")) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--branch --edits --json" -- "$cur"))
          else
            COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    set)
      case "$prev" in
        --status) COMPREPLY=($(compgen -W "$(apl __complete statuses 2>/dev/null)" -- "$cur")) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--status" -- "$cur"))
          else
            COMPREPLY=($(compgen -W "$(apl __complete files "$cur" 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    search)
      case "$prev" in
        --status) COMPREPLY=($(compgen -W "$(apl __complete statuses 2>/dev/null)" -- "$cur")) ;;
        --tag)    COMPREPLY=($(compgen -W "$(apl __complete tags 2>/dev/null)" -- "$cur")) ;;
        --type)   COMPREPLY=($(compgen -W "$(apl __complete types 2>/dev/null)" -- "$cur")) ;;
        --path|--limit|--matches) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--json --type --status --tag --path --limit --matches" -- "$cur"))
          fi
          ;;
      esac
      ;;
    new)
      case "$prev" in
        --tag) COMPREPLY=($(compgen -W "$(apl __complete tags 2>/dev/null)" -- "$cur")) ;;
        --title) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "--title --tag --json" -- "$cur"))
          elif [[ $COMP_CWORD -eq 2 ]]; then
            COMPREPLY=($(compgen -W "$(apl __complete types 2>/dev/null)" -- "$cur"))
          fi
          ;;
      esac
      ;;
    types|status)
      COMPREPLY=($(compgen -W "--json" -- "$cur"))
      ;;
    sync)
      COMPREPLY=($(compgen -W "--if-changed" -- "$cur"))
      ;;
    pull)
      COMPREPLY=($(compgen -W "--quiet" -- "$cur"))
      ;;
    share)
      COMPREPLY=($(compgen -W "--remote" -- "$cur"))
      ;;
    setup)
      COMPREPLY=($(compgen -W "--yes --check" -- "$cur"))
      ;;
    init)
      COMPREPLY=($(compgen -W "--branch --auto-commit --no-auto-commit" -- "$cur"))
      ;;
    completion)
      if [[ $COMP_CWORD -eq 2 ]]; then
        COMPREPLY=($(compgen -W "bash zsh fish --install" -- "$cur"))
      fi
      ;;
    add)
      case "$prev" in
        --type) COMPREPLY=($(compgen -W "$(apl __complete types 2>/dev/null)" -- "$cur")) ;;
        *)
          if [[ "$cur" == -* ]]; then
            COMPREPLY=($(compgen -W "-m --type" -- "$cur"))
          else
            COMPREPLY=($(compgen -f -- "$cur"))
          fi
          ;;
      esac
      ;;
    commit)
      COMPREPLY=($(compgen -W "-m" -- "$cur"))
      ;;
  esac
}
complete -F _apl_completions apl
`.trim();
}

function zshScript(): string {
  return `
# apl shell completion for zsh
_apl() {
  local state line
  typeset -A opt_args

  _arguments -C \\
    '1: :->subcmd' \\
    '*:: :->args'

  case $state in
    subcmd)
      local -a subcommands
      subcommands=(
        'setup:Set up Claude Code and Codex on this machine'
        'init:Initialize doc storage'
        'new:Create a doc from a template'
        'add:Add files to doc storage'
        'commit:Commit pending changes'
        'sync:Sync with remote'
        'pull:Pull doc changes without pushing'
        'share:Start syncing docs with a remote'
        'status:Show uncommitted docs and remote status'
        'log:Record or show notes about docs'
        'show:Show a doc'
        'ls:List docs'
        'search:Find docs by keyword'
        'diff:Show uncommitted changes'
        'types:List doc types'
        'link:Link a doc to a code branch'
        'unlink:Remove a link between a doc and a code branch'
        'links:List the code branches linked to docs'
        'set:Set fields in a doc'\\''s front matter'
        'completion:Print shell completion script'
      )
      _describe 'subcommand' subcommands
      ;;
    args)
      case $words[1] in
        show)
          _arguments \\
            '--at[Show the file as of a commit ref]:ref:($(apl __complete versions 2>/dev/null))' \\
            '--branch[Show the docs linked to a branch]:branch:($(apl __complete branches 2>/dev/null))' \\
            '--raw[Print file as-is without metadata header]' \\
            '--json[Output in JSON format]' \\
            '--outline[List headings with line numbers]' \\
            '--section[Print only matching sections]:heading:()' \\
            ':doc:($(apl __complete files 2>/dev/null))'
          ;;
        log)
          _arguments \\
            {-m,--message}'[Record this note about the doc]:text:()' \\
            {-n,--limit}'[Show at most this many notes]:number:()' \\
            '--since[Only notes written on or after this date]:date:()' \\
            '--json[Output in JSON format]' \\
            '::doc:($(apl __complete files 2>/dev/null))'
          ;;
        diff)
          _arguments \\
            '--json[Output in JSON format]' \\
            '::doc:($(apl __complete files 2>/dev/null))'
          ;;
        ls)
          _arguments \\
            '--json[Output in JSON format]' \\
            '--short[Filename-only output]' \\
            '--type[Filter by doc type]:type:($(apl __complete types 2>/dev/null))' \\
            '--status[Filter by status]:status:($(apl __complete statuses 2>/dev/null))' \\
            '--tag[Filter by tag]:tag:($(apl __complete tags 2>/dev/null))' \\
            '--branch[Only docs linked to this branch]:branch:($(apl __complete branches 2>/dev/null))' \\
            '--limit[Show at most this many docs]:number:()'
          ;;
        link|unlink)
          _arguments \\
            '--branch[Use this branch instead of the current one]:branch:($(apl __complete branches 2>/dev/null))' \\
            ':doc:($(apl __complete files 2>/dev/null))'
          ;;
        links)
          _arguments \\
            '--branch[Only links for this branch]:branch:($(apl __complete branches 2>/dev/null))' \\
            '--edits[Show edits made to the doc since it was linked to the branch]' \\
            '--json[Output in JSON format]' \\
            '::doc:($(apl __complete files 2>/dev/null))'
          ;;
        set)
          _arguments \\
            '--status[Status to set]:status:($(apl __complete statuses 2>/dev/null))' \\
            ':doc:($(apl __complete files 2>/dev/null))'
          ;;
        search)
          _arguments \\
            '--json[Output in JSON format]' \\
            '--type[Filter by doc type]:type:($(apl __complete types 2>/dev/null))' \\
            '--status[Filter by status]:status:($(apl __complete statuses 2>/dev/null))' \\
            '--tag[Filter by tag]:tag:($(apl __complete tags 2>/dev/null))' \\
            '--path[Only search under this directory]:dir:()' \\
            '--limit[Show at most this many docs]:number:()' \\
            '--matches[Show at most this many matching lines from each doc]:number:()' \\
            '*:term:()'
          ;;
        new)
          _arguments \\
            '--title[Title for the doc]:title:()' \\
            '*--tag[Tag to add]:tag:($(apl __complete tags 2>/dev/null))' \\
            '--json[Output in JSON format]' \\
            ':type:($(apl __complete types 2>/dev/null))' \\
            ':name:()'
          ;;
        types|status)
          _arguments '--json[Output in JSON format]'
          ;;
        sync)
          _arguments '--if-changed[Only sync when there are local changes]'
          ;;
        pull)
          _arguments '--quiet[Print nothing unless something goes wrong]'
          ;;
        share)
          _arguments '--remote[Git remote to share docs with]:remote:()'
          ;;
        setup)
          _arguments \\
            '--yes[Let the agents run apl without asking you]' \\
            '--check[Change nothing and show what is missing]'
          ;;
        init)
          _arguments \\
            '--branch[Branch name for doc storage]:branch:()' \\
            '--auto-commit[Install auto-commit hook]' \\
            '--no-auto-commit[Remove auto-commit hook]'
          ;;
        completion)
          _arguments \\
            '--install[Install completion to shell rc file]' \\
            ':shell:(bash zsh fish)'
          ;;
        add)
          _arguments \\
            '-m[Commit message]:message:()' \\
            '--type[Store under this doc type]:type:($(apl __complete types 2>/dev/null))' \\
            '*:file:_files'
          ;;
        commit)
          _arguments '-m[Commit message]:message:()'
          ;;
      esac
      ;;
  esac
}
compdef _apl apl
`.trim();
}

function fishScript(): string {
  return `
# apl shell completion for fish

# Disable default file completion
complete -c apl -f

# Subcommands
complete -c apl -n '__fish_use_subcommand' -a setup      -d 'Set up Claude Code and Codex on this machine'
complete -c apl -n '__fish_use_subcommand' -a init       -d 'Initialize doc storage'
complete -c apl -n '__fish_use_subcommand' -a new        -d 'Create a doc from a template'
complete -c apl -n '__fish_use_subcommand' -a add        -d 'Add files to doc storage'
complete -c apl -n '__fish_use_subcommand' -a commit     -d 'Commit pending changes'
complete -c apl -n '__fish_use_subcommand' -a sync       -d 'Sync with remote'
complete -c apl -n '__fish_use_subcommand' -a pull       -d 'Pull doc changes without pushing'
complete -c apl -n '__fish_use_subcommand' -a share      -d 'Start syncing docs with a remote'
complete -c apl -n '__fish_use_subcommand' -a status     -d 'Show uncommitted docs and remote status'
complete -c apl -n '__fish_use_subcommand' -a log        -d 'Record or show notes about docs'
complete -c apl -n '__fish_use_subcommand' -a show       -d 'Show a doc'
complete -c apl -n '__fish_use_subcommand' -a ls         -d 'List docs'
complete -c apl -n '__fish_use_subcommand' -a search     -d 'Find docs by keyword'
complete -c apl -n '__fish_use_subcommand' -a diff       -d 'Show uncommitted changes'
complete -c apl -n '__fish_use_subcommand' -a types      -d 'List doc types'
complete -c apl -n '__fish_use_subcommand' -a link       -d 'Link a doc to a code branch'
complete -c apl -n '__fish_use_subcommand' -a unlink     -d 'Remove a link between a doc and a code branch'
complete -c apl -n '__fish_use_subcommand' -a links      -d 'List the code branches linked to docs'
complete -c apl -n '__fish_use_subcommand' -a set        -d "Set fields in a doc's front matter"
complete -c apl -n '__fish_use_subcommand' -a completion -d 'Print shell completion script'

# show
complete -c apl -n '__fish_seen_subcommand_from show' -l at -r -d 'Show the file as of a commit ref'
complete -c apl -n '__fish_seen_subcommand_from show' -l raw     -d 'Print as-is without metadata header'
complete -c apl -n '__fish_seen_subcommand_from show' -l json    -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from show' -l outline -d 'List headings with line numbers'
complete -c apl -n '__fish_seen_subcommand_from show' -l section -r -d 'Print only matching sections'
complete -c apl -n '__fish_seen_subcommand_from show' -l branch -r -d 'Show the docs linked to a branch'
complete -c apl -n '__fish_seen_subcommand_from show' -a '(apl __complete files 2>/dev/null)'

# log
complete -c apl -n '__fish_seen_subcommand_from log' -s m -l message -r -d 'Record this note about the doc'
complete -c apl -n '__fish_seen_subcommand_from log' -s n -l limit -r -d 'Show at most this many notes'
complete -c apl -n '__fish_seen_subcommand_from log' -l since -r -d 'Only notes written on or after this date'
complete -c apl -n '__fish_seen_subcommand_from log' -l json -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from log' -a '(apl __complete files 2>/dev/null)'

# diff
complete -c apl -n '__fish_seen_subcommand_from diff' -l json -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from diff' -a '(apl __complete files 2>/dev/null)'

# ls / search
complete -c apl -n '__fish_seen_subcommand_from ls' -l short  -d 'Filename-only output'
complete -c apl -n '__fish_seen_subcommand_from ls' -l branch -r -d 'Only docs linked to this branch'
complete -c apl -n '__fish_seen_subcommand_from search' -l path -r -d 'Only search under this directory'
complete -c apl -n '__fish_seen_subcommand_from search' -l matches -r -d 'Show at most this many matching lines from each doc'
complete -c apl -n '__fish_seen_subcommand_from ls search' -l json   -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from ls search' -l status -d 'Filter by status'
complete -c apl -n '__fish_seen_subcommand_from ls search' -l tag    -d 'Filter by tag'
complete -c apl -n '__fish_seen_subcommand_from ls search' -l type   -d 'Filter by doc type'
complete -c apl -n '__fish_seen_subcommand_from ls search' -l limit -r -d 'Show at most this many docs'
complete -c apl -n '__fish_seen_subcommand_from ls search' -n '__fish_prev_arg_in --type' \\
  -a '(apl __complete types 2>/dev/null)'
complete -c apl -n '__fish_seen_subcommand_from ls search' -n '__fish_prev_arg_in --status' \\
  -a '(apl __complete statuses 2>/dev/null)'
complete -c apl -n '__fish_seen_subcommand_from ls search' -n '__fish_prev_arg_in --tag' \\
  -a '(apl __complete tags 2>/dev/null)'

# link / unlink / links
complete -c apl -n '__fish_seen_subcommand_from link unlink links' -l branch -r -d 'Branch to use'
complete -c apl -n '__fish_seen_subcommand_from links' -l edits -d 'Show edits made to the doc since it was linked to the branch'
complete -c apl -n '__fish_seen_subcommand_from links' -l json  -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from link unlink links' -a '(apl __complete files 2>/dev/null)'
complete -c apl -n '__fish_seen_subcommand_from show ls link unlink links' -n '__fish_prev_arg_in --branch' \\
  -a '(apl __complete branches 2>/dev/null)'

# set
complete -c apl -n '__fish_seen_subcommand_from set' -l status -r -d 'Status to set'
complete -c apl -n '__fish_seen_subcommand_from set' -n '__fish_prev_arg_in --status' \\
  -a '(apl __complete statuses 2>/dev/null)'
complete -c apl -n '__fish_seen_subcommand_from set' -a '(apl __complete files 2>/dev/null)'

# new
complete -c apl -n '__fish_seen_subcommand_from new' -l title -r -d 'Title for the doc'
complete -c apl -n '__fish_seen_subcommand_from new' -l tag   -r -d 'Tag to add'
complete -c apl -n '__fish_seen_subcommand_from new' -l json     -d 'Output in JSON format'
complete -c apl -n '__fish_seen_subcommand_from new; and test (count (commandline -opc)) -eq 2' \\
  -a '(apl __complete types 2>/dev/null)'

# types / status
complete -c apl -n '__fish_seen_subcommand_from types status' -l json -d 'Output in JSON format'

# sync / pull
complete -c apl -n '__fish_seen_subcommand_from sync' -l if-changed -d 'Only sync when there are local changes'
complete -c apl -n '__fish_seen_subcommand_from pull' -s q -l quiet -d 'Print nothing unless something goes wrong'

# share
complete -c apl -n '__fish_seen_subcommand_from share' -l remote -r -d 'Git remote to share docs with'

# setup
complete -c apl -n '__fish_seen_subcommand_from setup' -l yes   -d 'Let the agents run apl without asking you'
complete -c apl -n '__fish_seen_subcommand_from setup' -l check -d 'Change nothing and show what is missing'

# init
complete -c apl -n '__fish_seen_subcommand_from init' -l branch        -d 'Branch name'
complete -c apl -n '__fish_seen_subcommand_from init' -l auto-commit    -d 'Install auto-commit hook'
complete -c apl -n '__fish_seen_subcommand_from init' -l no-auto-commit -d 'Remove auto-commit hook'

# add / commit
complete -c apl -n '__fish_seen_subcommand_from add commit' -s m -r -d 'Commit message'
complete -c apl -n '__fish_seen_subcommand_from add' -l type -r -d 'Store under this doc type' \\
  -a '(apl __complete types 2>/dev/null)'

# completion
complete -c apl -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish' -d 'Shell'
complete -c apl -n '__fish_seen_subcommand_from completion' -l install          -d 'Install to rc file'
`.trim();
}

function getScript(shell: SupportedShell): string {
  switch (shell) {
    case "bash":
      return bashScript();
    case "zsh":
      return zshScript();
    case "fish":
      return fishScript();
  }
}

function detectShell(): SupportedShell | null {
  const shellPath = process.env.SHELL ?? "";
  const name = shellPath.split("/").pop() ?? "";
  if (name === "bash") return "bash";
  if (name === "zsh") return "zsh";
  if (name === "fish") return "fish";
  return null;
}

function rcFilePath(shell: SupportedShell, home: string): string {
  switch (shell) {
    case "bash":
      return join(home, ".bashrc");
    case "zsh":
      return join(home, ".zshrc");
    case "fish":
      return join(home, ".config", "fish", "config.fish");
  }
}

function evalLine(shell: SupportedShell): string {
  switch (shell) {
    case "bash":
      return 'eval "$(apl completion bash)"';
    case "zsh":
      return 'eval "$(apl completion zsh)"';
    case "fish":
      return "apl completion fish | source";
  }
}

export async function installCompletion(shell: SupportedShell, home = homedir()): Promise<void> {
  const rcFile = rcFilePath(shell, home);
  const line = evalLine(shell);

  let existing = "";
  try {
    existing = await readFile(rcFile, "utf8");
  } catch {
    // rc file doesn't exist yet — we'll create it
  }

  if (existing.split("\n").some((l) => l.trim() === line)) {
    success(`Completion already installed in ${rcFile}`);
    return;
  }

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await appendFile(rcFile, `${prefix}${line}\n`);
  success(`Added to ${rcFile}:\n  ${line}`);
}

export async function printCompletion(shell: SupportedShell): Promise<void> {
  console.log(getScript(shell));
}

export function registerCompletion(program: Command): void {
  program
    .command("completion [shell]")
    .description("Print shell completion script (bash, zsh, or fish)")
    .option("--install", "Install completion into the shell rc file")
    .action(async (shellArg: string | undefined, opts: { install?: boolean }) => {
      if (opts.install) {
        const shell = (shellArg as SupportedShell | undefined) ?? detectShell();
        if (!shell) {
          throw new AgentPlanError(
            `Could not detect shell from $SHELL. Specify one explicitly: ${SUPPORTED_SHELLS.join(", ")}`,
          );
        }
        if (!SUPPORTED_SHELLS.includes(shell)) {
          throw new AgentPlanError(
            `Unsupported shell "${shell}". Supported shells: ${SUPPORTED_SHELLS.join(", ")}`,
          );
        }
        await installCompletion(shell, homedir());
        return;
      }

      const shell = shellArg as SupportedShell | undefined;
      if (!shell) {
        throw new AgentPlanError(
          `Specify a shell: ${SUPPORTED_SHELLS.join(", ")}\nOr use --install to auto-detect and install.`,
        );
      }
      if (!SUPPORTED_SHELLS.includes(shell)) {
        throw new AgentPlanError(
          `Unsupported shell "${shell}". Supported shells: ${SUPPORTED_SHELLS.join(", ")}`,
        );
      }

      await printCompletion(shell);
    });
}
