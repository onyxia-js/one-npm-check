# one-npm-check

Scan an npm package’s declared entry points and its installed production dependencies for One native compatibility.

```sh
bunx one-npm-check <npm-package> [version-or-tag] [--debug]
```

The scan prefers ESM entries and falls back to default entries. It skips `react` and `react-dom`. Dependencies install in a temporary directory with lifecycle scripts disabled.

The scanner also flags likely DOM member access on refs, aliases, and callback parameters. It matches known unsupported member names, so check whether a flagged receiver is a DOM object.

For CSS diagnostics, the scanner uses the installed One CLI. Set `ONE_CLI_PREFIX` if One is installed outside `$HOME/.local`.

Exit codes are `0` for no findings, `1` for compatibility findings, and `2` for an incomplete install or scan.
